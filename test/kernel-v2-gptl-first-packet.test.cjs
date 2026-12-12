'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig, combineSystem, turnContextSystem } = require('../lib/kernel-policy');
const { stageGptlProviderModule } = require('../lib/provider-staging');
const os = require('node:os');

test('GPTL Chat keeps tools and old messages identical across real MCP connections and executes only permitted native calls', { timeout: 60000 }, async t => {
  const appRoot = path.resolve(__dirname, '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-chat-catalog-'));
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
  const requests = [];
  const dispatch = 'yan_call_connected_tool';
  const steps = [
    ['yan_plugin_connect', {}], ['yan_web_connect', { select: ['yan_web_fetch'] }],
    ['yan_skills_connect', {}], ['yan_skills_connect', { select: ['yan_skills_read_skill'] }],
    [dispatch, { name: 'yan_plugin_list_plugins', arguments: {} }],
    [dispatch, { name: 'yan_plugin_install_plugin', arguments: {} }]
  ];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw), index = requests.length;
    requests.push({ url: req.url, body });
    const step = steps[index];
    const delta = step ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + index, type: 'function',
      function: { name: step[0], arguments: JSON.stringify(step[1]) } }] } : { role: 'assistant', content: 'done' };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ id: 'fixture', model: body.model, choices: [{ index: 0, delta,
      finish_reason: step ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const options = { providerId: 'fixture', modelId: 'gpt-6.2-astra', apiKey: 'test', adapter: 'gptl', gptl: true,
    apiFormat: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    gptlProviderModule: stageGptlProviderModule({ appRoot, dataDir: root }), accessMode: 'full' };
  const config = buildOpenCodeConfig(options);
  config.mcp = Object.fromEntries(['yan_plugin', 'yan_web', 'yan_skills'].map(name => [name, { type: 'local', enabled: true,
    command: [process.execPath, path.join(appRoot, 'lib', name.replace('_', '-') + '-mcp.js')],
    environment: { YAN_PLUGIN_DATA_DIR: root } }]));
  const run = await adapter.run({ ...options, openCodeConfig: config, runId: 'chat-connection', workspace: root,
    hasUserWorkspace: true, prompt: 'List plugins.', customAgent: { id: 'reader', name: 'Reader',
      tools: ['opencode.yan_plugin.list_plugins', 'opencode.yan_web.fetch', ...require('../lib/kernel-v2/mcp-capabilities').toolNames('yan_skills')],
      systemPrompt: 'Use the selected tools.' } },
    event => { if (event.type === 'permission.asked') void adapter.replyPermission({
      runId: 'chat-connection', requestID: event.properties.id, reply: 'once' }); });
  assert.equal(run.status, 'done', run.error);
  assert.equal(requests.length, steps.length + 1);
  const first = requests[0].body;
  assert.ok(first.prompt_cache_key);
  assert.deepEqual(first.tools.map(tool => tool.function.name).sort(), [dispatch, 'yan_plugin_connect', 'yan_skills_connect', 'yan_web_connect']);
  for (const [index, { url, body }] of requests.entries()) {
    assert.equal(url, '/v1/chat/completions');
    for (const key of ['apiFormat', 'yanChatToolDiscovery']) assert.equal(key in body, false, key);
    assert.deepEqual(body.tools, first.tools);
    assert.equal(body.prompt_cache_key, first.prompt_cache_key);
    if (index) {
      const previous = requests[index - 1].body.messages;
      assert.deepEqual(body.messages.slice(0, previous.length), previous);
    }
  }
  const messages = requests.at(-1).body.messages;
  const result = id => messages.find(message => message.role === 'tool' && message.tool_call_id === id)?.content;
  const plugin = JSON.parse(result('call_0'));
  assert.deepEqual(plugin.tools.map(tool => tool.name), ['yan_plugin_list_plugins']);
  assert.equal(plugin.tools[0].parameters.type, 'object');
  assert.equal(JSON.parse(result('call_1')).tools[0].name, 'yan_web_fetch');
  const index = JSON.parse(result('call_2'));
  assert.ok(index.tools.length > 1 && index.tools.every(tool => tool.description && typeof tool.parameters === 'object'));
  const selected = JSON.parse(result('call_3')).tools;
  assert.deepEqual(selected.map(tool => tool.name), ['yan_skills_read_skill']);
  assert.equal(selected[0].parameters.type, 'object');
  assert.ok(!Object.hasOwn(selected[0].parameters.properties, 'task_id'));
  assert.ok(run.toolCalls.some(call => call.name === 'yan_plugin_list_plugins' && call.ok));
  assert.ok(!run.toolCalls.some(call => call.name === 'yan_plugin_install_plugin'));
  assert.match(result('call_5'), /yan_plugin_install_plugin.*unavailable/i);
  assert.doesNotMatch(result('call_5'), /yan_plugin_remove_plugin/);
  const replay = messages.flatMap(message => message.tool_calls || []).find(call => call.id === 'call_4');
  assert.equal(replay.function.name, dispatch);
  assert.deepEqual(JSON.parse(replay.function.arguments), { name: 'yan_plugin_list_plugins', arguments: {} });
});

test('GPTL wire keeps a single turn context and does not replay unchanged policy on preference updates', { timeout: 90000 }, async t => {
  const appRoot = path.resolve(__dirname, '..');
  const scratch = path.join(appRoot, '.yanagent'); fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, 'ttft-'));
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
  const bodies = [];
  const provider = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw); if (body.tools?.length) bodies.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'fixture', model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(r => provider.listen(0, '127.0.0.1', r));
  t.after(async () => { await adapter.close(); provider.closeAllConnections(); await new Promise(r => provider.close(r)); fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const options = { providerId: 'fixture', modelId: 'gpt-6.2-astra', apiKey: 'local', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, adapter: 'gptl', gptl: true, apiFormat: 'openai', gptlProviderModule: stageGptlProviderModule({ appRoot, dataDir: root }), enableSubagents: false };
  let sessionId;
  for (const n of [1, 2, 3]) {
    const request = { ...options, openCodeConfig: buildOpenCodeConfig(options), runId: `turn-marker-${n}`, yanSessionId: 'fixture-thread', openCodeSessionId: sessionId, workspace: root, prompt: `USER_${n}`,
      customInstructions: 'STABLE_POLICY_MARKER', memoryEnabled: true, behaviorPolicies: n === 3 ? [] : [{ id: 'p', kind: 'prompt', content: `CURRENT_PREF_${n}` }] };
    const result = await adapter.run(request);
    assert.equal(result.status, 'done', result.error); sessionId = result.openCodeSessionId;
    assert.equal(bodies.length, n);
    const messages = bodies.at(-1).messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content));
    assert.equal(messages.join('\n').split(`task_id="turn-marker-${n}"`).length - 1, 1, 'current turn has one context block');
    assert.ok(messages.some(m => m.includes(`USER_${n}`)));
    assert.equal(messages.join('\n').split('STABLE_POLICY_MARKER').length - 1, 1);
    const updates = messages.filter(m => m.startsWith('<system-update>\n'));
    assert.ok(updates.every(m => !m.includes('STABLE_POLICY_MARKER')), 'stable entry not repeated in updates');
    if (n === 2) {
      assert.ok(updates.some(m => m.includes('CURRENT_PREF_2')));
      t.diagnostic(`fixture text bytes no longer repeated: turn=${Buffer.byteLength(turnContextSystem(request))}; unchanged policy on rotation=${Buffer.byteLength(combineSystem(request, { separateCurrentPolicy() {} }))}`);
    }
    if (n === 3) assert.ok(updates.at(-1)?.includes('yan.policy-current') && !updates.at(-1).includes('CURRENT_PREF_2'), 'stale rule superseded');
  }
});

test('context statistics never delay first or subsequent model steps with a pending desktop bridge', async t => {
  const { installContextUsage, estimateContextUsage } = await import('../lib/kernel-v2/plugin/context-usage.js');
  const old = [process.env.YAN_BASH_BRIDGE_URL, process.env.YAN_BASH_BRIDGE_TOKEN];
  process.env.YAN_BASH_BRIDGE_URL = 'http://localhost'; process.env.YAN_BASH_BRIDGE_TOKEN = 'fixture';
  t.after(() => ['YAN_BASH_BRIDGE_URL', 'YAN_BASH_BRIDGE_TOKEN'].forEach((key, i) => { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i]; }));
  let release, hook; const received = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => { received.push(JSON.parse(init.body)); if (received.length === 1) await new Promise(r => { release = r; }); return Response.json({ ok: true }); });
  await installContextUsage({ session: { hook: (_, callback) => { hook = callback; } } });
  for (const size of [10, 20, 50]) {
    const event = { sessionID: 's', system: [], tools: {}, messages: ['x'.repeat(size)] };
    assert.equal(hook(event), undefined, 'model hook returns before bridge acknowledges');
    if (size === 50) { release(); await new Promise(r => setImmediate(r)); assert.deepEqual(received[1], { sessionID: 's', ...estimateContextUsage(event) }); }
  }
  assert.equal(received.length, 2);
});
