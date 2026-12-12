'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const staging = require('../lib/provider-staging');

test('saved Code-Mode values survive cancellation and restart without changing the cached request prefix', {
  timeout: 60000, skip: process.platform !== 'win32' || process.arch !== 'x64'
}, async t => {
  const appRoot = path.resolve(__dirname, '..');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-js-results-'));
  const workspace = path.join(dataDir, 'project');
  fs.mkdirSync(workspace);
  const fixture = path.join(workspace, 'report.txt');
  const marker = 'END-OF-LOCAL-REPORT';
  fs.writeFileSync(fixture, ('observation ' + 'x'.repeat(68) + '\n').repeat(320) + marker);

  const packets = [];
  let scripts = [], pause, held;
  let adapter = new OpenCodeV2Adapter({ appRoot, dataDir });
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    packets.push(JSON.parse(raw));
    const code = scripts.shift();
    if (code === undefined && pause) { pause(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'fixture', model: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }]
    }) + '\n\n');
    if (code) {
      send({ role: 'assistant', tool_calls: [{ index: 0, id: 'tc' + packets.length, type: 'function',
        function: { name: 'yan_code_mode', arguments: JSON.stringify({ code }) } }] });
      send({}, 'tool_calls');
    } else { send({ role: 'assistant', content: 'Done.' }); send({}, 'stop'); }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const options = { providerId: 'fixture', modelId: 'fixture', apiKey: 'local', dsml: false,
    accessMode: 'full', enableSubagents: false, codeModeEnabled: true,
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    deepSeekProviderModule: staging.stageDeepSeekProviderModule({ appRoot, dataDir }) };
  const run = (runId, extra = {}) => adapter.run({ ...options, runId, workspace, hasUserWorkspace: true,
    openCodeConfig: buildOpenCodeConfig(options), prompt: 'Inspect the local report.', ...extra }, event => {
    if (event.type === 'permission.asked') void adapter.replyPermission({ runId, requestID: event.properties.id, reply: 'once' });
  });
  held = new Promise(resolve => { pause = resolve; });
  scripts = [
    `const raw = await tools.read({path:${JSON.stringify(fixture)}}); return await saveResult("audit", {raw, revision:1});`,
    'const audit = await loadResult("audit"); audit.revision = 2; await saveResult("audit", audit); return audit.revision;'
  ];
  const pending = run('initial');
  await Promise.race([held, pending.then(r => { throw new Error(r.error || 'Expected a running session'); })]);
  await adapter.cancel('initial');
  const initial = await pending;
  assert.equal(initial.status, 'interrupted');
  for (const call of initial.toolCalls) assert.ok(call.ok, call.output);
  assert.equal(packets.length, 3);
  for (let i = 1; i < packets.length; i++) {
    assert.ok(JSON.stringify(packets[i].tools) === JSON.stringify(packets[0].tools), 'serialized tool definitions changed');
    const prior = packets[i - 1].messages;
    assert.ok(JSON.stringify(packets[i].messages.slice(0, prior.length)) === JSON.stringify(prior), 'serialized history prefix changed');
  }
  pause = undefined;
  await adapter.close();
  adapter = new OpenCodeV2Adapter({ appRoot, dataDir });
  scripts = ['const a = await loadResult("audit"); const raw = JSON.stringify(a.raw); return {revision:a.revision, tail:raw.includes("END-" + "OF-LOCAL-REPORT"), size:raw.length};'];
  const resumed = await run('resumed', { openCodeSessionId: initial.openCodeSessionId, prompt: 'Continue the review.' });
  assert.equal(resumed.status, 'done', resumed.error);
  const restored = resumed.toolCalls.at(-1);
  assert.ok(restored.ok, restored.output);
  const value = JSON.parse(restored.output);
  assert.equal(value.revision, 2);
  assert.equal(value.tail, true);
  assert.ok(value.size > 25000);
  assert.equal(JSON.stringify(packets).includes(marker), false, 'provider saw stored contents');
  assert.ok(JSON.stringify(packets[3].tools) === JSON.stringify(packets[2].tools), 'tool definitions changed after restart');

  scripts = ['return await loadResult("audit");'];
  const peer = await run('peer');
  assert.equal(peer.toolCalls.at(-1).ok, false);
  assert.match(peer.toolCalls.at(-1).output, /No saved result with that key/);
  scripts = [
    'await saveResult("audit", null); return (await loadResult("audit")) === null;',
    'return await saveResult("audit", undefined);',
    'return (await loadResult("audit")) === null;'
  ];
  const overwritten = await run('peer-write', { openCodeSessionId: peer.openCodeSessionId });
  assert.deepEqual(overwritten.toolCalls.map(call => call.ok), [true, false, true]);
  assert.equal(overwritten.toolCalls.at(-1).output, 'true');
  await adapter.client.session.remove({ sessionID: initial.openCodeSessionId });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dataDir, 'opencode-runtime-v2', 'data', 'opencode', 'opencode.db'), { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT session_id FROM yan_code_result').all().map(row => row.session_id), [peer.openCodeSessionId]);
  } finally { db.close(); }
});
