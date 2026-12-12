'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { createPluginStore } = require('../lib/plugins/store');
const staging = require('../lib/provider-staging');

test('the first resumed request can batch its activated plugin after cancellation and still respects session permissions',
  { timeout: 45000, skip: process.platform !== 'win32' || process.arch !== 'x64' }, async t => {
    const appRoot = path.resolve(__dirname, '..');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-code-mode-resume-'));
    const workspace = path.join(dataDir, 'project');
    fs.mkdirSync(workspace);
    const store = createPluginStore(dataDir);
    const source = path.join(__dirname, 'fixtures', 'plugin-package');
    const pluginId = store.install(source, store.preview(source).digest).id;
    store.update(pluginId, { enabled: true });
    const adapter = new OpenCodeV2Adapter({ appRoot, dataDir });
    let notifyHolding, phase = 'first', step = 0, toolName;
    const holding = new Promise(resolve => { notifyHolding = resolve; });
    const catalogs = new Map();
    const server = http.createServer(async (req, res) => {
      let raw = ''; for await (const chunk of req) raw += chunk;
      const names = JSON.parse(raw).tools.map(tool => tool.function.name);
      const index = step++;
      if (index === 0) catalogs.set(phase, names);
      let call;
      if (phase === 'first' && index === 0) call = ['plugins_activate', { id: pluginId }];
      if (phase === 'first' && index === 1) toolName = names.find(name => name.startsWith('yanp_'));
      if ((phase === 'first' && index === 1) || (['resume', 'peer', 'revoked'].includes(phase) && index === 0)) {
        call = ['yan_code_mode', { code: 'return await tools.' + toolName + '({text:"scope probe"});' }];
      }
      if (phase === 'first' && index === 2) { notifyHolding(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
        id: 'fixture', model: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }]
      }) + '\n\n');
      if (call) {
        send({ role: 'assistant', tool_calls: [{ index: 0, id: phase + index, type: 'function',
          function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
        send({}, 'tool_calls');
      } else { send({ role: 'assistant', content: 'Done.' }); send({}, 'stop'); }
      res.end('data: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
      await fs.promises.rm(dataDir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    });
    const options = { providerId: 'fixture', modelId: 'fixture', apiKey: 'local', accessMode: 'full',
      codeModeEnabled: true, dsml: false, enableSubagents: false, baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
      deepSeekProviderModule: staging.stageDeepSeekProviderModule({ appRoot, dataDir }) };
    const request = { ...options, openCodeConfig: buildOpenCodeConfig(options), workspace, hasUserWorkspace: true, prompt: 'Check the local text fixture.' };
    const run = (next, extra = {}) => {
      phase = next; step = 0;
      return adapter.run({ ...request, ...extra, runId: next }, event => {
        if (event.type === 'permission.asked') void adapter.replyPermission({ runId: next, requestID: event.properties.id, reply: 'once' });
      });
    };
    const firstRun = run('first');
    await Promise.race([holding, firstRun.then(result => { throw new Error(result.error || 'Expected a pending tool-backed run'); })]);
    await adapter.cancel('first');
    const first = await firstRun;
    assert.equal(first.status, 'interrupted');
    assert.ok(first.toolCalls.some(call => call.name === 'yan_code_mode' && call.ok));
    const continuation = { openCodeSessionId: first.openCodeSessionId, prompt: 'Continue using the same plugin.' };
    const resumed = await run('resume', continuation);
    assert.equal(resumed.status, 'done', resumed.error);
    assert.ok(catalogs.get('resume').includes(toolName), 'the first resumed provider packet lost the activated plugin');
    const batch = resumed.toolCalls.find(call => call.name === 'yan_code_mode');
    assert.equal(batch?.ok, true, batch?.output);
    assert.deepEqual(JSON.parse(batch.output), { characters: 11, words: 2, lines: 1 });
    assert.deepEqual(batch.metadata.yanCodeMode.calls.map(call => [call.tool, call.status]), [[toolName, 'completed']]);
    const restricted = await run('restricted', { ...continuation, permissions: { allowFileWrite: false } });
    assert.equal(restricted.status, 'done', restricted.error);
    assert.equal(catalogs.get('restricted').includes(toolName), false);
    const peer = await run('peer');
    assert.equal(catalogs.get('peer').includes(toolName), false);
    assert.match(peer.toolCalls.find(call => call.name === 'yan_code_mode')?.output || '', /Unknown tool/);
    store.update(pluginId, { enabled: false });
    const revoked = await run('revoked', continuation);
    const rejected = revoked.toolCalls.find(call => call.name === 'yan_code_mode');
    assert.equal(rejected?.ok, false);
    assert.equal(rejected.metadata?.yanCodeMode?.calls?.some(call => call.status === 'completed'), false);
  });
