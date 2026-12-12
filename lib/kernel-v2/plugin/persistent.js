// The SDK drops hosted clock, deadline and other opaque items. Intercept the
// actual Responses exchange after SDK/adapter shaping, before SSE decoding.
import { sseReader, encodeSse, streamResponse } from '../../provider-sse.mjs';
import native from '../../native-media.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const marker = 'x-yan-per-turn';
const size = value => Buffer.byteLength(JSON.stringify(value));
const expired = 'PER 已到达服务端截止时间，任务未完成；不会自动续期。';
const interrupted = 'PER 响应中断或缺少完整终态，已停止；请先核对工具回执，不会自动重放。';
const denied = (message, status = 400) => Response.json({ error: { type: 'invalid_request_error', message } }, { status });
const clockRejected = '当前线路（中转或上游）拒绝了 Persistent 所需的托管时钟（Unsupported tool type: clock）。请换用支持 Persistent 的 Responses 线路，或将滑杆左移一档至「最高」再发送。';
// Inspect only the error message, not echoes of the request's tools or other fields.
function rejectsClock(payload) {
  const error = payload?.error ?? payload;
  const message = typeof error === 'string' ? error : error?.message;
  return typeof message === 'string' && /\bunsupported\s+tool\s+type\s*:\s*["'`]?clock(?![\w-]|\.\w)/i.test(message);
}
async function rejectsClockHttp(response) {
  let payload;
  try { payload = await response.clone().text(); } catch { return false; }
  try { payload = JSON.parse(payload); } catch { /* Some relays return plain text. */ }
  return rejectsClock(payload);
}
const utcTime = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/i.test(value) ? Date.parse(value) : NaN;
const deadlineTime = item => utcTime(item?.deadline);
const instruction = item => ['user', 'developer', 'system'].includes(item.role);
const signature = item => {
  const content = typeof item.content === 'string' ? [{ type: 'input_text', text: item.content }] : item.content;
  return createHash('sha256').update(JSON.stringify([item.role, content])).digest('hex');
};
// The kernel rebuilds the full transcript for each step. Remember only the
// multiplicity of instructions, including repeated identical user messages.
function instructionsSince(input, previous) {
  const counts = new Map(), added = [];
  for (const item of input) {
    if (!instruction(item)) continue;
    const key = signature(item), count = (counts.get(key) || 0) + 1;
    counts.set(key, count);
    if (count > (previous?.get(key) || 0)) added.push(item);
  }
  return { counts, added };
}

// No persistent copy of provider input or opaque outputs. A sidecar restart
// loses that state, so an exclusive, content-free marker prevents reactivation.
async function claim(turn) {
  const dir = path.join(process.env.XDG_DATA_HOME || process.env.YAN_PLUGIN_DATA_DIR, 'opencode', 'tool-output');
  await fs.mkdir(dir, { recursive: true });
  const key = createHash('sha256').update('per:' + turn).digest('hex');
  await fs.writeFile(path.join(dir, `tool_${key}.txt`), '', { flag: 'wx', mode: 0o600 });
}

export class PersistentTurn {
  constructor({ threshold, report = () => {}, now = Date.now, onExpire }) {
    this.onExpire = onExpire;
    this.threshold = Number(threshold) || Infinity;
    this.report = report;
    this.now = now;
    this.seen = new Set();
    this.pending = [];
  }
  // Request timeouts cannot wake an approval, a form or an in-flight local tool.
  // Arm once at activation, never once per tool or per continuation.
  watchDeadline() {
    if (!this.onExpire || this.stopped) return;
    const remaining = deadlineTime(this.deadline) - this.now();
    if (remaining > 0) {
      this.timer = setTimeout(() => this.watchDeadline(), remaining);
      this.timer.unref();
      return;
    }
    this.stop(expired);
    void this.onExpire().catch(() => {}); // The session may already be closed.
  }
  dispose() {
    clearTimeout(this.timer);
    this.history = null;
    this.stopped ||= 'PER 当前轮已结束。';
  }
  stop(message, status = 400) {
    if (!this.stopped) {
      this.stopped = message;
      this.dispose();
      // A failed continuation may already have committed local tools.
      const notStarted = message === clockRejected && !this.deadline;
      this.report({ state: notStarted ? 'clock_rejected' : message === expired ? 'expired' : 'stopped' });
    }
    return denied(this.stopped, status);
  }
  prepare(body) {
    if (!body.stream || !Array.isArray(body.input) || body.previous_response_id || body.conversation) throw new Error('PER 仅支持无状态 Responses 流。');
    if (this.deadline && deadlineTime(this.deadline) <= this.now()) throw new Error(expired);
    body.store = false;
    body.include = [...new Set([...(body.include || []), 'reasoning.encrypted_content'])];
    body.reasoning = { ...body.reasoning, experimental: { ...body.reasoning?.experimental, persistent: { deadline: '24h' } } };
    delete body.reasoning.effort;
    delete body.reasoning_effort;
    body.tools = [...(body.tools || []).filter(t => t.type !== 'clock'), { type: 'clock' }];
    const { counts, added } = instructionsSince(body.input, this.anchors);
    this.nextAnchors = counts;
    if (!this.history) return;
    // Publish only complete batches. The kernel may place mid-turn steering
    // before any of the parallel receipts; carry it after the paired results.
    const results = [], pending = new Set(this.pending);
    for (const item of body.input) {
      if (item.type !== 'function_call_output' || !pending.has(item.call_id)) continue;
      results.push(item);
    }
    if (!pending.size || results.length !== pending.size || new Set(results.map(i => i.call_id)).size !== pending.size) {
      throw new Error('PER 工具回执缺失或重复；已停止以避免重复执行。');
    }
    // Estimate only new textual receipts; the preceding usage already includes
    // the history. Never charge a media data URL as ordinary text tokens.
    const bytes = results.reduce((sum, item) => sum + (typeof item.output === 'string' ? Buffer.byteLength(item.output) : 0), 0);
    this.pressure = this.used + Math.ceil(bytes / 3) >= this.threshold;
    body.input = [...this.history, ...results, ...added];
  }
  async compact(body, fetchImpl, url, init, depth) {
    const endpoint = new URL(url);
    endpoint.pathname = endpoint.pathname.replace(/\/$/, '') + '/compact';
    // Keep explicit rest checkpoints and their parallel siblings intact. An
    // automatic pressure cut can include the latest *paired* observations,
    // even a large first read. Never compact newly arrived steering.
    const original = body.input;
    const cut = depth === 'auto' ? this.history.length + this.pending.length : this.stepAt;
    const prefix = original.slice(0, cut), tail = original.slice(cut);
    try {
      const response = await fetchImpl(endpoint.href, { ...init, body: JSON.stringify({ model: body.model, input: prefix, instructions: body.instructions }) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const replacement = (await response.json()).output;
      if (!Array.isArray(replacement)) throw new Error();
      const checkpoint = replacement.at(-1), users = prefix.filter(i => i.role === 'user');
      if (checkpoint?.type !== 'compaction' || !checkpoint.id || typeof checkpoint.encrypted_content !== 'string' ||
          !checkpoint.encrypted_content.trim() || replacement.length !== users.length + 1 ||
          users.some((u, i) => signature(u) !== signature(replacement[i]) || ![undefined, 'message'].includes(replacement[i].type))) throw new Error();
      // The endpoint returns user messages and one opaque item. Preserve the
      // exact policy/user interleaving and the original UTC anchor locally.
      const next = [...prefix.filter(instruction), checkpoint];
      if (!tail.some(i => i.type === 'reasoning_deadline')) next.push(this.deadline);
      next.push(...tail);
      const before = size(original), after = size(next);
      if (after >= before) throw new Error();
      body.input = next;
      this.report({ state: 'compacted', depth, before, after });
    } catch {
      init.signal?.throwIfAborted();
      // /compact cannot execute local tools. Fall back only to the unmodified
      // continuation, never resend a model request or fabricate a checkpoint.
      this.report({ state: 'kept', depth });
    }
  }
  commit(body, response) {
    const output = response?.output;
    if (!Array.isArray(output) || response.status !== 'completed') throw new Error(interrupted);
    const activating = !this.deadline;
    // Hosted calls do not go through the local tool loop. Both halves must
    // already be in the completed output before we can safely replay it.
    const clocks = new Set();
    const badClock = 'PER 托管时钟回执缺失、重复或无效，已阻止工具执行。';
    for (const item of output) {
      if (item.type === 'clock_call') {
        if (!item.id || !item.call_id || this.seen.has(item.call_id)) throw new Error(badClock);
        clocks.add(item.call_id);
        this.seen.add(item.call_id);
      }
      if (item.type === 'clock_call_output' && (!item.id || !clocks.delete(item.call_id) || !Number.isFinite(utcTime(item.output)))) {
        throw new Error(badClock);
      }
      if (item.type === 'reasoning_deadline') {
        if (!item.id || !['activated','turn_start','updated'].includes(item.reason) || !Number.isFinite(deadlineTime(item)) ||
            deadlineTime(item) > this.now() + 86400000 + 60000 || this.deadline && deadlineTime(item) !== deadlineTime(this.deadline)) {
          throw new Error('PER 截止时间无效或已漂移，拒绝自动续期。');
        }
        this.deadline = item;
      }
      if (item.type === 'reasoning' && (typeof item.encrypted_content !== 'string' || !item.encrypted_content.trim())) throw new Error('PER 缺少加密推理项，无法无状态续接。');
    }
    if (clocks.size) throw new Error(badClock);
    if (!this.deadline) throw new Error('服务端未返回 reasoning_deadline；未确认 PER 支持，已停止。');
    const calls = output.filter(item => item.type === 'function_call');
    for (const call of calls) {
      if (!call.id || (call.status && call.status !== 'completed') || !call.call_id || this.seen.has(call.call_id) || !call.name || typeof call.arguments !== 'string') throw new Error('PER 工具调用重复或不完整，已阻止执行。');
      let args;
      try { args = JSON.parse(call.arguments); } catch { throw new Error(interrupted); }
      if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error(interrupted);
      this.seen.add(call.call_id);
    }
    if (calls.length && deadlineTime(this.deadline) <= this.now()) throw new Error(expired);
    if (!calls.length && !output.some(i => i.type === 'message' && i.role === 'assistant' && i.phase !== 'commentary' &&
        (!i.status || i.status === 'completed') && i.content?.some(c => c.type === 'output_text' && c.text?.trim() || c.type === 'refusal' && c.refusal?.trim()))) throw new Error(interrupted);
    if (activating) this.report({ state: 'active', deadline: deadlineTime(this.deadline) });
    this.pending = calls.map(i => i.call_id);
    this.anchors = this.nextAnchors;
    this.stepAt = body.input.length;
    this.history = calls.length ? [...body.input, ...output] : null;
    this.used = Number(response.usage?.input_tokens || 0) + Number(response.usage?.output_tokens || 0);
    if (!calls.length) this.dispose();
    else if (activating) this.watchDeadline();
    this.busy = false;
    return calls;
  }
  async send(fetchImpl, url, init, depth) {
    if (this.stopped) return denied(this.stopped);
    if (this.busy) return denied('PER 上一步仍在处理中，拒绝并发重放。');
    this.busy = true;
    let body, response;
    try {
      body = JSON.parse(init.body);
      this.prepare(body);
      if (this.deadline) {
        const timer = AbortSignal.timeout(Math.min(86400000, Math.max(1, deadlineTime(this.deadline) - this.now())));
        init = { ...init, signal: init.signal ? AbortSignal.any([init.signal, timer]) : timer };
      }
      if (this.deadline && (depth || this.pressure && !this.cooldown)) {
        await this.compact(body, fetchImpl, url, init, depth || 'auto');
        this.cooldown = 3;
      } else if (this.cooldown) this.cooldown--;
      if (this.deadline && deadlineTime(this.deadline) <= this.now()) return this.stop(expired);
      init.signal?.throwIfAborted();
      response = await fetchImpl(url, { ...init, body: JSON.stringify(body) });
    } catch (error) {
      if (this.deadline && deadlineTime(this.deadline) <= this.now()) return this.stop(expired);
      return this.stop(error.message?.startsWith('PER') ? error.message : interrupted);
    }
    if (!response.ok) {
      if ([400,422].includes(response.status) && await rejectsClockHttp(response)) {
        await response.body?.cancel();
        return this.stop(clockRejected, response.status);
      }
      // Let the existing media/cache compatibility path handle explicit 4xx
      // rejections before a stream. Never retry an ambiguous transport error.
      if ([400,404,413,415,422].includes(response.status)) { this.busy = false; return response; }
      await response.body?.cancel();
      return this.stop(`PER 请求失败（HTTP ${response.status}），已停止自动重试。`);
    }
    if (!response.body || !/text\/event-stream/i.test(response.headers.get('content-type'))) {
      await response.body?.cancel(); return this.stop(interrupted);
    }
    return this.stream(body, response, init.signal);
  }
  stream(body, response, signal) {
    const source = sseReader(response), turn = this;
    // SDKs can start a tool as soon as its arguments finish streaming. Only
    // publish calls from the authoritative terminal output, after validation.
    return streamResponse(response, new ReadableStream({
      async pull(controller) {
        try {
          for (;;) {
            const event = await source.next();
            if (!event || signal?.aborted || turn.stopped) throw new Error(interrupted);
            let frame;
            try { frame = JSON.parse(event.data); } catch { throw new Error(interrupted); }
            frame.type ||= event.event;
            if (frame.type === 'response.completed') {
              const calls = turn.commit(body, frame.response);
              for (const item of calls) {
                const output_index = frame.response.output.indexOf(item);
                controller.enqueue(encodeSse({ type: 'response.output_item.added', output_index, item: { ...item, arguments: '', status: 'in_progress' } }));
                controller.enqueue(encodeSse({ type: 'response.function_call_arguments.delta', output_index, item_id: item.id, delta: item.arguments }));
                controller.enqueue(encodeSse({ type: 'response.output_item.done', output_index, item }));
              }
              // The SDK must not save opaque state into subsequent ordinary turns.
              frame.response.output = frame.response.output.map(({ encrypted_content, ...item }) => item);
              controller.enqueue(encodeSse(frame)); controller.close(); source.cancel(); return;
            }
            if (['response.incomplete','response.failed','error'].includes(frame.type)) {
              if (rejectsClock(frame.response ?? frame)) throw new Error(clockRejected);
              throw new Error(frame.response?.incomplete_details?.reason === 'reasoning_deadline_exceeded' ? expired : 'PER 服务端返回未完成状态，已停止。');
            }
            if (frame.item?.type === 'function_call' || frame.type?.startsWith('response.function_call_arguments.')) continue;
            if (frame.item?.encrypted_content) delete frame.item.encrypted_content;
            controller.enqueue(encodeSse(frame)); return;
          }
        } catch (error) {
          source.cancel();
          if (turn.deadline && deadlineTime(turn.deadline) <= turn.now()) turn.stop(expired);
          turn.stop(error.message === clockRejected || error.message?.startsWith('PER') || error.message?.startsWith('服务端') ? error.message : interrupted);
          // A reader error during SDK preflight becomes an unhelpful generic
          // parse failure. A typed terminal instead preserves the actual reason.
          controller.enqueue(encodeSse({ type: 'response.failed', sequence_number: 0,
            response: { status: 'failed', error: { code: '400', message: turn.stopped } } }));
          controller.close();
        }
      },
      cancel(reason) { source.cancel(reason); if (turn.busy) turn.stop(interrupted); }
    }, { highWaterMark: 0 }));
  }
}

export async function installPersistent(ctx, work) {
  const turns = new Map(), lifetime = new AbortController();
  // User cancellation while a tool is waiting never reaches the next fetch.
  // Drop the retained context and timer when the execution itself settles.
  const types = ['session.execution.interrupted', 'session.execution.failed', 'session.execution.succeeded'];
  void (async () => {
    for await (const event of ctx.event.subscribe({ types, signal: lifetime.signal })) {
      turns.get(event.data.sessionID)?.state.dispose();
    }
  })().catch(error => { if (!lifetime.signal.aborted) console.warn('PER lifecycle subscription closed:', error.message); });
  await ctx.tool.hook('execute.before', event => {
    const state = turns.get(event.sessionID)?.state;
    if (state?.deadline && (state.stopped === expired || deadlineTime(state.deadline) <= state.now())) throw new Error(expired);
  });
  await ctx.session.hook('retry', event => {
    if (turns.has(event.sessionID)) event.decision = { retry: false };
  });
  await ctx.session.hook('model.request', async event => {
    if (event.kind !== 'primary') return;
    const session = await ctx.session.get({ sessionID: event.sessionID });
    const config = session.metadata?.yanPersistent;
    let current = turns.get(event.sessionID);
    if (current && current.turn !== config?.turn) { current.state.dispose(); turns.delete(event.sessionID); current = null; }
    if (!config) return;
    if (session.parentID) throw new Error('PER 只能由主会话启动。');
    if (!current) {
      if (turns.size >= 16) {
        for (const [key, entry] of turns) if (entry.state.stopped) turns.delete(key);
      }
      if (turns.size >= 16) throw new Error('PER 活跃任务已达上限。');
      const settings = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).providers[config.providerID].settings;
      const { sessionID } = event;
      const state = new PersistentTurn({
        threshold: config.threshold, report: data => work.report(sessionID, data),
        onExpire: async () => {
          // A reused session can already belong to a new, non-PER prompt.
          const live = await ctx.session.get({ sessionID });
          if (live.metadata?.yanPersistent?.turn === config.turn && turns.get(sessionID)?.state === state) {
            await ctx.session.interrupt({ sessionID });
          }
        }
      });
      current = { ...config, state, token: randomUUID(), url: native.siblingURL(settings.baseURL, 'responses') };
      turns.set(event.sessionID, current);
      try { await claim(config.turn); } catch { state.stop('PER 续接状态不可用，禁止重新激活或重复工具操作。'); }
    }
    event.headers[marker] = current.token;
  });
  const perFetch = event => {
    const fetchImpl = event.options.fetch || globalThis.fetch;
    return async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has(marker)) return fetchImpl(input, init);
      const sessionID = headers.get('x-opencode-session-id');
      const current = turns.get(sessionID);
      const url = new URL(input instanceof Request ? input.url : input);
      let model;
      try { model = JSON.parse(init.body)?.model; } catch { return denied('PER 请求体不是有效的 Responses JSON。'); }
      if (!current || current.token !== headers.get(marker) || current.providerID !== event.model.providerID ||
          current.url.origin !== url.origin || current.url.pathname !== url.pathname || model !== current.id) {
        return denied('PER 会话或连接不匹配，未发送请求。');
      }
      headers.delete(marker); headers.delete('content-length');
      return current.state.send(fetchImpl, url.href, { ...init, headers, redirect: 'error' }, work.depth(sessionID));
    };
  };
  perFetch.dispose = () => {
    lifetime.abort();
    for (const { state } of turns.values()) state.dispose();
    turns.clear();
  };
  return perFetch;
}
