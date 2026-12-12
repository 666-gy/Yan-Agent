'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const staging = require('../lib/provider-staging');
const { SideChat } = require('../lib/side-chat');

async function fixture(t, respond, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-parallel-steer-'));
  const appRoot = path.resolve(__dirname, '..');
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish = null) => res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const finish = content => { send({ role: 'assistant', content }); send({}, 'stop'); res.end('data: [DONE]\n\n'); };
    respond(body, { send, finish, end: () => res.end('data: [DONE]\n\n') });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const options = { providerId: 'fixture', modelId: 'fixture', apiKey: 'local', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    deepSeekProviderModule: staging.stageDeepSeekProviderModule({ appRoot, dataDir: root }), dsml: false,
    accessMode: 'full', enableSubagents: true, subagentMaxChildren: 10, ...overrides };
  return { adapter, request: { ...options, runId: 'probe', workspace: root, hasUserWorkspace: true,
    prompt: 'Dispatch independent children and summarize.', openCodeConfig: buildOpenCodeConfig(options) } };
}

test('optional Code-Mode combines visible native and connected MCP tools, returns one image and keeps local receipts', { timeout: 45000 }, async t => {
  const steps = [], requests = [], actions = [];
  const desktop = require('node:net').createServer(socket => {
    require('node:readline').createInterface({ input: socket }).once('line', line => {
      const { action, params } = JSON.parse(line);
      actions.push({ action, params });
      if (params.ref === 'busy') {
        socket.end(JSON.stringify({ ok: true, result: { ok: false, error: 'BROWSER_USER_ACTIVE', code: 'BROWSER_USER_ACTIVE' } }) + '\n');
        return;
      }
      const receipt = action === 'screenshot' ? { image: { mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=' } }
        : { clicked: true, diagnostic: 'LOCAL_ONLY_CLICK_RECEIPT' };
      socket.end(JSON.stringify({ ok: true, result: { ok: true, ...receipt } }) + '\n');
    });
  });
  await new Promise(resolve => desktop.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => desktop.close(resolve)));
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    const step = steps.shift();
    if (!step) return stream.finish('DONE');
    stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'tool_' + requests.length,
      type: 'function', function: { name: step.name, arguments: JSON.stringify(step.args) } }] });
    stream.send({}, 'tool_calls'); stream.end();
  }, { capabilities: { imageInput: true }, yanBrowserAvailable: true });
  request.openCodeConfig.mcp = { yan_browser: { type: 'local', enabled: true,
    command: [process.execPath, path.resolve(__dirname, '../lib/yan-browser-mcp.js')],
    environment: { YAN_BROWSER_BRIDGE_PORT: String(desktop.address().port), YAN_BROWSER_BRIDGE_TOKEN: 'fixture' } } };
  const run = (id, enabled, extra = {}) => adapter.run({ ...request, ...extra, runId: id, codeModeEnabled: enabled }, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: id, requestId: event.properties.id, reply: 'once' });
  });
  await run('off', false);
  const names = body => (body.tools || []).map(t => t.function.name).sort();
  const direct = names(requests[0]);
  assert.ok(!direct.includes('yan_code_mode'));
  requests.length = 0;
  const code = [
    'const click = await tools.yan_browser_browser_click({ref:"e2"});',
    'if (!click.clicked) throw Error("click failed");',
    'await tools.yan_browser_browser_screenshot({});',
    'const files = await Promise.all([tools.glob({pattern:"*.txt"}), tools.glob({pattern:"*.css"})]);',
    'return { checked: true, groups: files.length };'
  ].join('\n');
  steps.push({ name: 'yan_browser_connect', args: {} }, { name: 'yan_code_mode', args: { code } });
  const result = await run('on', true);
  assert.deepEqual(names(requests[0]), [...direct, 'yan_code_mode'].sort());
  assert.match(JSON.stringify(requests[0].messages), /主动用 yan_code_mode/);
  assert.equal(requests.length, 3);
  const batch = result.toolCalls.find(call => call.name === 'yan_code_mode');
  assert.ok(batch?.ok, JSON.stringify(batch));
  assert.equal(batch.input.code, code);
  assert.deepEqual(actions.map(event => event.action), ['click', 'screenshot']);
  assert.ok(actions.every(event => event.params.yan_run_id === 'on'));
  const trace = batch.metadata.yanCodeMode.calls;
  assert.deepEqual(trace.map(call => call.name), ['yan_browser_browser_click', 'yan_browser_browser_screenshot', 'glob', 'glob']);
  assert.deepEqual(trace.map(call => call.status), Array(4).fill('completed'));
  assert.equal(trace[0].output.diagnostic, 'LOCAL_ONLY_CLICK_RECEIPT');
  assert.equal(trace[1].files[0].mime, 'image/png');
  assert.equal(new Set(trace.map(call => call.id)).size, 4);
  const received = JSON.stringify(requests[2].messages);
  assert.match(received, /data:image\/png;base64,/);
  assert.match(received, /checked/);
  assert.doesNotMatch(received, /LOCAL_ONLY_CLICK_RECEIPT/);
  assert.doesNotMatch(received, /yanCodeModeSteps|yanCodeModeGuidance/);
  // A sibling session shares the connected Location, but has not activated this MCP.
  requests.length = 0;
  steps.push({ name: 'yan_code_mode', args: { code: 'return await tools.yan_browser_browser_click({ref:"e2"});' } });
  const hidden = await run('sibling', true);
  assert.equal(hidden.toolCalls[0].ok, false);
  assert.equal(actions.length, 2);
  requests.length = 0;
  await run('no-tools', true, { customAgent: { id: 'plain', name: 'Plain', tools: [], systemPrompt: 'Answer directly.' } });
  assert.deepEqual(names(requests[0]), []);
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /主动用 yan_code_mode|\[Yan Code-Mode 工作流\]/);
  requests.length = 0;
  await run('resumed', false, { openCodeSessionId: result.openCodeSessionId });
  assert.ok(!names(requests[0]).includes('yan_code_mode'));
  assert.doesNotMatch(JSON.stringify(requests[0].messages), /主动用 yan_code_mode|\[Yan Code-Mode 工作流\]/);
  requests.length = 0;
  steps.push({ name: 'yan_code_mode', args: { code:
    'await tools.yan_browser_browser_click({ref:"busy"}); await tools.yan_browser_browser_screenshot({});' } });
  const interrupted = await run('browser-active', true, { openCodeSessionId: result.openCodeSessionId });
  assert.equal(interrupted.toolCalls[0].ok, false);
  assert.deepEqual(actions.map(event => event.action), ['click', 'screenshot', 'click']);
  assert.match(JSON.stringify(requests[1].messages), /用户正在操作浏览器.*重新观察页面/);
});

test('a browser mismatch and a real batched repair guide the next request without adding a model turn', { timeout: 45000 }, async t => {
  const packets = [], observations = [];
  const contract = '<yan-delivery-contract>\nartifact: frontend\nacceptance: 候补接替后仍有两个席位。\n</yan-delivery-contract>';
  const check = [
    'const view = await tools.yan_browser_browser_observe({mode:"text"});',
    'const reading = {checkpoint:"候补接替", expected:2, actual:Number(view.output)};'
  ];
  const route = [['yan_browser_connect', {}, contract], ['yan_code_mode', { code: [
    ...check, 'if (reading.actual !== reading.expected) return reading;',
    'await tools.glob({pattern:"*.txt"}); return reading;'
  ].join('\n') }], ['yan_code_mode', { code: [
    'await tools.read({path:"available.txt"});',
    'await tools.edit({path:"available.txt",oldString:"3",newString:"2"});',
    ...check, 'return reading;'
  ].join('\n') }]];
  const { adapter, request } = await fixture(t, (body, stream) => {
    packets.push(body);
    const step = route.shift();
    if (!step) return stream.finish('verified');
    stream.send({ role: 'assistant', ...(step[2] ? { content: step[2] } : {}), tool_calls: [{ index: 0,
      id: 'step_' + packets.length, type: 'function', function: { name: step[0], arguments: JSON.stringify(step[1]) } }] });
    stream.send({}, 'tool_calls'); stream.end();
  }, { yanBrowserAvailable: true });
  const seats = path.join(request.workspace, 'available.txt');
  fs.writeFileSync(seats, '3');
  const desktop = require('node:net').createServer(socket => {
    require('node:readline').createInterface({ input: socket }).once('line', line => {
      const output = fs.readFileSync(seats, 'utf8').trim();
      observations.push([JSON.parse(line).action, output]);
      socket.end(JSON.stringify({ ok: true, result: { ok: true, output } }) + '\n');
    });
  });
  await new Promise(resolve => desktop.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => desktop.close(resolve)));
  request.openCodeConfig.mcp = { yan_browser: { type: 'local', enabled: true,
    command: [process.execPath, path.resolve(__dirname, '../lib/yan-browser-mcp.js')],
    environment: { YAN_BROWSER_BRIDGE_PORT: String(desktop.address().port), YAN_BROWSER_BRIDGE_TOKEN: 'fixture' } } };
  const result = await adapter.run({ ...request, runId: 'workflow', codeModeEnabled: true, prompt: '验收页面候补接替。' }, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: 'workflow', requestId: event.properties.id, reply: 'once' });
  });
  assert.equal(result.status, 'done', result.error);
  assert.ok(result.toolCalls.every(call => call.ok), JSON.stringify(result.toolCalls.map(call => [call.name, call.output])));
  assert.deepEqual(result.toolCalls.map(call => call.name), ['yan_browser_connect', 'yan_code_mode', 'yan_code_mode']);
  const executed = call => call.metadata.yanCodeMode.calls.map(step => step.name);
  assert.deepEqual(executed(result.toolCalls[1]), ['yan_browser_browser_observe']);
  assert.deepEqual(executed(result.toolCalls[2]), ['read', 'edit', 'yan_browser_browser_observe']);
  assert.deepEqual(observations, [['read_page', '3'], ['read_page', '2']]);
  assert.equal(packets.length, 4);
  const hints = packet => packet.messages.flatMap(m => typeof m.content === 'string' ? [m.content] :
    Array.isArray(m.content) ? m.content.filter(p => p.type === 'text').map(p => p.text) : [])
    .filter(s => s.includes('[Yan Code-Mode 工作流]'));
  assert.deepEqual(hints(packets[0]), []);
  assert.match(hints(packets[1]).at(-1), /浏览器工具已就绪.*候补接替后仍有两个席位/);
  assert.match(hints(packets[2]).at(-1), /检查点偏差/);
  assert.equal(JSON.parse(result.toolCalls[1].output).actual, 3);
  assert.equal(JSON.parse(result.toolCalls[2].output).actual, 2);
  assert.deepEqual(hints(packets[3]), hints(packets[2]), 'the repair already rechecked the same condition');
  const nextTask = await adapter.run({ ...request, codeModeEnabled: true, runId: 'simple-read',
    openCodeSessionId: result.openCodeSessionId, prompt: '只告诉我刚才的数值。' });
  assert.equal(nextTask.status, 'done', nextTask.error);
  assert.equal(packets.length, 5);
  assert.deepEqual(hints(packets[4]), [], 'a new task retains the results without the previous task guidance');
});

test('local profiles retain the selection rule and simple answers use one model request', { timeout: 45000 }, async t => {
  const packets = [];
  const { adapter, request } = await fixture(t, (body, stream) => { packets.push(body); stream.finish('好'); });
  for (const agentPreset of ['daily', 'minimal', 'creative']) {
    packets.length = 0;
    const result = await adapter.run({ ...request, codeModeEnabled: true, runId: 'simple-' + agentPreset,
      agentPreset, prompt: '只回复一个“好”字。' });
    assert.equal(result.status, 'done', result.error);
    assert.equal(packets.length, 1, agentPreset);
    assert.equal(result.toolCalls.length, 0, agentPreset);
    assert.match(JSON.stringify(packets[0].messages), /主动用 yan_code_mode/);
    assert.doesNotMatch(JSON.stringify(packets[0].messages), /\[Yan Code-Mode 工作流\]/);
  }
});

test('Code-Mode keeps first and changed MCP schemas, and replaces an identical repeated catalog', async t => {
  const scripts = [
    'return await tools.yan_browser_connect({select:["yan_browser_browser_screenshot"]});',
    'return await tools.yan_browser_connect({select:["yan_browser_browser_screenshot"]});',
    'return await tools.yan_browser_connect({select:["yan_browser_open_builtin_browser"]});'
  ];
  const model = { modelId: 'gpt-6.2-astra', apiFormat: 'openai', gptl: true, codeModeEnabled: true };
  const { adapter, request } = await fixture(t, (_body, stream) => {
    const code = scripts.shift();
    if (!code) return stream.finish('DONE');
    stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'cm' + scripts.length, type: 'function',
      function: { name: 'yan_code_mode', arguments: JSON.stringify({ code }) } }] });
    stream.send({}, 'tool_calls'); stream.end();
  });
  Object.assign(request, model);
  request.gptlProviderModule = staging.stageGptlProviderModule({ appRoot: path.resolve(__dirname, '..'), dataDir: request.workspace });
  request.openCodeConfig = buildOpenCodeConfig(request);
  request.openCodeConfig.mcp = { yan_browser: { type: 'local', enabled: true,
    command: [process.execPath, path.resolve(__dirname, '../lib/yan-browser-mcp.js')] } };
  const r = await adapter.run(request, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: request.runId, requestId: event.properties.id, reply: 'once' });
  });
  assert.deepEqual(r.toolCalls.map(c => c.ok), [true, true, true], JSON.stringify(r.toolCalls.map(c => c.output)).slice(0, 250));
  assert.match(r.toolCalls[0].output, /compare_to_previous/);
  assert.match(JSON.parse(r.toolCalls[1].output).receipt, /^receipt:/);
  assert.match(r.toolCalls[2].output, /url_or_path/);
});

test('Code-Mode projects a large nested patch result before truncation and keeps its raw output retrievable', async t => {
  let step = 0;
  const packets = [];
  const { adapter, request } = await fixture(t, (body, stream) => {
    packets.push(body);
    let code;
    if (step === 0) {
      const spec = body.tools.find(tool => tool.function.name === 'patch').function;
      const field = Object.keys(spec.parameters.properties)[0];
      code = 'const patch = "*** Begin Patch\\n*** Add File: output.txt\\n+" + "z".repeat(45000) + "\\n*** End Patch";' +
        'const value = await tools.patch({' + field + ':patch}); return {check:value.files.length, change:value};';
    } else if (step === 1) {
      const receipt = JSON.parse(body.messages.findLast(m => m.role === 'tool').content).change.receipt;
      code = 'const v = await loadReceipt(' + JSON.stringify(receipt) + '); return {files:v.files.length, size:JSON.stringify(v).length};';
    } else return stream.finish('DONE');
    step++;
    stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'batch' + step, type: 'function',
      function: { name: 'yan_code_mode', arguments: JSON.stringify({ code }) } }] });
    stream.send({}, 'tool_calls'); stream.end();
  }, { modelId: 'gpt-5', codeModeEnabled: true });
  const r = await adapter.run(request, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: request.runId, requestId: event.properties.id, reply: 'once' });
  });
  assert.equal(r.status, 'done', r.error);
  assert.ok(r.toolCalls.every(call => call.ok), JSON.stringify(r.toolCalls.map(call => call.output)).slice(0, 400));
  assert.equal(JSON.parse(r.toolCalls[0].output).check, 1);
  assert.ok(r.toolCalls[0].output.length < 1500);
  assert.ok(JSON.parse(r.toolCalls[1].output).size > 32768);
  assert.equal(fs.readFileSync(path.join(request.workspace, 'output.txt'), 'utf8').trim().length, 45000);
  assert.deepEqual(packets[2].messages.slice(0, packets[1].messages.length), packets[1].messages);
});

test('Code-Mode keeps errors, binary receipts and rejected leaf permissions inside their normal boundaries', { timeout: 45000 }, async t => {
  const requests = [], progress = [], approvals = [];
  let script;
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (!script) return stream.finish('DONE');
    stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'batch', type: 'function',
      function: { name: 'yan_code_mode', arguments: JSON.stringify({ code: script }) } }] });
    script = null;
    stream.send({}, 'tool_calls'); stream.end();
  }, { capabilities: { imageInput: true } });
  const run = (id, code, extra = {}) => {
    script = code;
    requests.length = 0;
    return adapter.run({ ...request, ...extra, runId: id, codeModeEnabled: true }, event => {
      const data = event.properties || event.data;
      if (data?.part?.state?.status === 'running' && data.part.state.metadata?.yanCodeMode) progress.push(data.part.state);
      if (event.type === 'permission.asked') {
        approvals.push(data.action);
        void adapter.replyPermission({ runId: id, requestId: data.id, reply: 'reject' });
      }
    });
  };
  const globals = await run('globals', 'return [typeof fetch, typeof process, typeof require, typeof search];');
  assert.deepEqual(JSON.parse(globals.toolCalls[0].output), ['undefined', 'undefined', 'function', 'function']);
  const moduleAccess = await run('modules', 'return require("node:fs").readFileSync("secret.txt");');
  assert.equal(moduleAccess.toolCalls[0].ok, false, 'the confined module loader cannot access the Node filesystem');
  const catalog = await run('catalog', 'return (await search({query: "read"})).items.map(item => item.path);');
  assert.ok(catalog.toolCalls[0].ok, catalog.toolCalls[0].output);
  assert.ok(JSON.parse(catalog.toolCalls[0].output).includes('tools.read'));
  const capped = await run('capped', 'for (let i = 0; i < 17; i++) await tools.glob({pattern: "file-" + i + ".txt"});');
  assert.equal(capped.toolCalls[0].ok, false);
  assert.match(capped.toolCalls[0].output, /limit of 16/);
  assert.equal(capped.toolCalls[0].metadata.yanCodeMode.calls.length, 16);
  const absent = path.join(request.workspace, 'does-not-exist');
  const fail = await run('failure', 'await tools.read({path:' + JSON.stringify(absent) + '}); await tools.glob({pattern:"*"});');
  const failedCalls = fail.toolCalls[0].metadata.yanCodeMode.calls;
  assert.equal(fail.toolCalls[0].ok, false);
  assert.equal(failedCalls.length, 1);
  assert.equal(failedCalls[0].status, 'error');
  assert.match(failedCalls[0].error, /not found|does.not.exist/i);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=';
  const screen = path.join(request.workspace, 'image.png');
  fs.writeFileSync(screen, Buffer.from(png, 'base64'));
  const image = await run('read-image', 'await tools.read({path:' + JSON.stringify(screen) + '}); return "read";');
  const receipt = image.toolCalls[0].metadata.yanCodeMode.calls[0];
  assert.equal(receipt.files[0].mime, 'image/png');
  assert.doesNotMatch(JSON.stringify(receipt), /iVBORw0/);
  assert.match(JSON.stringify(requests.at(-1).messages), /data:image\/png;base64,/);
  const secondScreen = path.join(request.workspace, 'second.png');
  fs.writeFileSync(secondScreen, 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAI0lEQVR4nGNkYPjPQApgIkk1w6gG4gATkergYFQDMYDkUAIAPjABH26QQDYAAAAASUVORK5CYII=', 'base64');
  const deferred = await run('defer-image', 'for (const path of ' + JSON.stringify([screen, secondScreen]) + ') await tools.read({path}); const refs = await imageRefs(); await selectImages([]); return refs;');
  assert.ok(deferred.toolCalls[0].ok, deferred.toolCalls[0].output);
  const [frame, other] = JSON.parse(deferred.toolCalls[0].output);
  assert.notEqual(frame.ref, other.ref);
  assert.match(frame.ref, /^image:[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /data:image\/png;base64,/);
  const selected = await run('select-image', 'await selectImages([' + JSON.stringify(frame.ref) + ']); return "inspect";', { openCodeSessionId: deferred.openCodeSessionId });
  assert.ok(selected.toolCalls.at(-1).ok, selected.toolCalls.at(-1).output);
  const imageParts = JSON.stringify(requests.at(-1).messages).match(/data:image\/png;base64,/g);
  assert.equal(imageParts?.length, 1);
  const foreign = await run('foreign-image', 'await selectImages([' + JSON.stringify(frame.ref) + ']);');
  assert.equal(foreign.toolCalls.at(-1).ok, false);
  // question opens a form, not a permission prompt. Use an actual gated edit.
  const declined = await run('declined', [
    'try { await tools.write({path:"denied.txt", content:"unexpected"}); } catch {}',
    'return await tools.glob({pattern:"*.png"});'
  ].join('\n'), { accessMode: 'request' });
  assert.deepEqual(approvals, ['edit']);
  assert.equal(fs.existsSync(path.join(request.workspace, 'denied.txt')), false);
  assert.equal(declined.status, 'error');
  assert.equal(requests.length, 1, 'a declined leaf stops the model step');
  assert.deepEqual(declined.toolCalls[0].metadata.yanCodeMode.calls.map(call => call.name), ['write']);
  assert.ok(progress.some(state => state.metadata.yanCodeMode.calls.some(call => call.status === 'running')));
});

test('native read image survives the desktop after hook and reaches the provider', { timeout: 30000 }, async t => {
  const requests = [];
  let screen;
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (requests.length === 1) {
      stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'read_image', type: 'function', function: {
        name: 'read', arguments: JSON.stringify({ path: screen })
      } }] });
      stream.send({}, 'tool_calls'); stream.end();
    } else stream.finish('IMAGE_RECEIVED');
  }, { capabilities: { imageInput: true } });
  screen = path.join(request.workspace, 'screen.png');
  fs.writeFileSync(screen, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=', 'base64'));
  const result = await adapter.run(request, event => {
    const data = event.properties || event.data;
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: 'probe', requestId: data.id, reply: 'once' });
  });
  assert.equal(result.status, 'done');
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /Image read successfully/);
  assert.ok(requests[1].messages.some(message => Array.isArray(message.content) && message.content.some(part =>
    part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/png;base64,'))),
  'the provider must receive image bytes, not just the successful read text');
});

test('stopping Code Mode during a nested approval prevents the next file write across restart', { timeout: 45000 }, async t => {
  let packets = 0;
  const code = [
    'try { await tools.write({path:"pending.txt", content:"not approved"}); } catch {}',
    'await tools.write({path:"after-stop.txt", content:"unexpected"});'
  ].join('\n');
  const { adapter, request } = await fixture(t, (body, stream) => {
    if (++packets !== 1) return stream.finish('Resumed');
    stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'cancel_batch', type: 'function',
      function: { name: 'yan_code_mode', arguments: JSON.stringify({ code }) } }] });
    stream.send({}, 'tool_calls'); stream.end();
  });
  let cancellation;
  const interrupted = await adapter.run({ ...request, codeModeEnabled: true, accessMode: 'request' }, event => {
    if (event.type === 'permission.asked' && !cancellation) cancellation = adapter.cancel(request.runId);
  });
  assert.ok(cancellation, 'cancellation occurs while the leaf tool is awaiting approval');
  assert.equal((await cancellation).ok, true);
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(packets, 1);
  assert.equal(fs.existsSync(path.join(request.workspace, 'pending.txt')), false);
  const sentinel = path.join(request.workspace, 'after-stop.txt');
  assert.equal(fs.existsSync(sentinel), false);
  await adapter.transport.stop();
  const resumed = await adapter.run({ ...request, runId: 'resume-stopped', openCodeSessionId: interrupted.openCodeSessionId });
  assert.equal(resumed.status, 'done', resumed.error);
  assert.equal(packets, 2);
  assert.equal(fs.existsSync(sentinel), false);
});

test('Code Mode tools remain directly callable with no execute or catalog prompt', { timeout: 30000 }, async t => {
  const requests = [];
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (requests.length === 1) {
      stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'resources', type: 'function', function: {
        name: 'opencode_list_mcp_resources', arguments: '{}'
      } }] });
      stream.send({}, 'tool_calls'); stream.end();
    } else stream.finish('DIRECT_RESOURCE_CALL_DONE');
  });
  const result = await adapter.run(request, event => {
    const data = event.properties || event.data;
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: 'probe', requestId: data.id, reply: 'once' });
  });
  assert.equal(result.status, 'done');
  assert.equal(requests.length, 2);
  const names = requests[0].tools.map(tool => tool.function.name);
  for (const name of ['opencode_list_mcp_resources', 'opencode_read_mcp_resource', 'opencode_models', 'glob']) assert.ok(names.includes(name), name);
  assert.ok(!names.includes('execute'));
  assert.ok(!names.includes('subagent'));
  for (const body of requests) assert.doesNotMatch(JSON.stringify(body.messages), /# Code Mode|Use the `execute` tool/);
  const returned = requests[1].messages.find(message => message.role === 'tool' && message.tool_call_id === 'resources');
  assert.ok(returned, 'direct tool result reaches the provider');
  assert.match(JSON.stringify(returned.content), /resources/);
  assert.doesNotMatch(JSON.stringify(returned.content), /Unknown tool|Tool not found/);
});

test('retired native subagent calls cannot create children even with legacy flags enabled', { timeout: 30000 }, async t => {
  const requests = [];
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (requests.length === 1) {
      stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'retired', type: 'function', function: {
        name: 'subagent', arguments: JSON.stringify({ agent: 'builder', prompt: 'Create a child' })
      } }] });
      stream.send({}, 'tool_calls'); stream.end();
    } else stream.finish('CONTINUE_WITHOUT_CHILDREN');
  });
  const result = await adapter.run(request);
  assert.equal(result.status, 'done');
  assert.equal(requests.length, 2);
  for (const body of requests) assert.ok(!body.tools.some(tool => /^(?:opencode[._])?(subagent|task)$/.test(tool.function.name)));
  assert.match(JSON.stringify(requests[1].messages), /not found|unknown tool|not available/i);
  assert.deepEqual((await adapter.client.session.list({ parentID: result.openCodeSessionId })).data, []);
});

test('side chat guidance reaches the next real V2 provider request during an active response', { timeout: 30000 }, async t => {
  let first;
  const ready = new Promise(resolve => { first = resolve; });
  const requests = [];
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (requests.length === 1) { stream.send({ role: 'assistant', content: 'WORKING' }); first(stream); }
    else stream.finish('GUIDANCE_RECEIVED');
  });
  const running = adapter.run(request);
  const stream = await ready;
  const chat = new SideChat({ loadModel: async () => ({ options: {}, model: { doStream: async () => ({ stream: new ReadableStream({ start(controller) {
    controller.enqueue({ type: 'text-delta', delta: '{"mode":"steer"}' }); controller.close();
  } }) }) } }) });
  const delivered = await chat.send({ mode: 'auto', runId: 'probe', requestId: 'side', text: 'GUIDANCE_SENTINEL_8472' }, {
    owner: {}, runtime: {}, selection: { providerId: 'fixture', modelId: 'fixture', modelType: 'text' }, onEvent() {},
    steer: guidance => adapter.deliverInterjection('probe', { guidance })
  });
  stream.finish('FIRST_DONE');
  const result = await running;
  assert.equal(delivered.delivered, true);
  assert.equal(result.status, 'done');
  assert.ok(requests.slice(1).some(body => JSON.stringify(body.messages).includes('GUIDANCE_SENTINEL_8472')), `guidance absent from ${requests.length} provider requests`);
});

test('native media tools are exposed and execute without a Media MCP process', { timeout: 30000 }, async t => {
  const requests = [];
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (requests.length === 1) {
      stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'media_read', type: 'function', function: {
        name: 'yan_media_read_image', arguments: JSON.stringify({ path: 'missing.png', prompt: 'Inspect' })
      } }] });
      stream.send({}, 'tool_calls'); stream.end();
    } else stream.finish('MEDIA_RUNTIME_REACHED');
  });
  request.openCodeConfig.yanMediaEnvironment = { YAN_MEDIA_DATA_DIR: request.workspace,
    YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify({access:{workspace:request.workspace,allowNetwork:true,allowFileRead:true},vision:{enabled:true,models:[]},video:{modelId:'fixture'}})).toString('base64') };
  const result = await adapter.run(request, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: 'probe', requestId: (event.properties || event.data).id, reply: 'once' });
  });
  assert.equal(result.status, 'done');
  const names = requests[0].tools.map(tool => tool.function.name);
  assert.ok(names.includes('yan_media_read_image'));
  assert.ok(names.includes('yan_media_generate_video'));
  assert.match(JSON.stringify(requests[1].messages), /missing|不存在|中继|视觉|ENOENT/);
  assert.ok(!Object.keys(request.openCodeConfig.mcp || {}).includes('yan_media'));
});

test('native image generation persists an asset and returns it to the model', { timeout: 30000 }, async t => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq1kAAAAASUVORK5CYII=', 'base64');
  let generations = 0;
  const imageServer = http.createServer(async (req, res) => {
    for await (const chunk of req) {}
    generations++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  });
  await new Promise(resolve => imageServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => imageServer.close(resolve)));
  const requests = [];
  const { adapter, request } = await fixture(t, (body, stream) => {
    requests.push(body);
    if (requests.length === 1) {
      stream.send({ role: 'assistant', tool_calls: [{ index: 0, id: 'image_generation', type: 'function', function: {
        name: 'yan_media_generate_image', arguments: JSON.stringify({ prompt: 'A blue square', aspect_ratio: '1:1' })
      } }] });
      stream.send({}, 'tool_calls'); stream.end();
    } else stream.finish('IMAGE_GENERATED');
  });
  request.openCodeConfig.yanMediaEnvironment = { YAN_MEDIA_DATA_DIR: request.workspace,
    YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify({access:{workspace:request.workspace,allowNetwork:true,allowFileRead:true},vision:{enabled:false},
      image:{providerId:'openai',baseUrl:`http://127.0.0.1:${imageServer.address().port}/v1`,apiKey:'fixture',modelId:'gpt-image-test',strategy:'openai-images'}})).toString('base64') };
  const result = await adapter.run(request, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId: 'probe', requestId: (event.properties || event.data).id, reply: 'once' });
  });
  assert.equal(result.status,'done');assert.equal(generations,1);
  assert.match(JSON.stringify(requests[1].messages),/generatedImageId/);
  assert.equal(fs.readdirSync(path.join(request.workspace,'generated-images')).length,1);
});
