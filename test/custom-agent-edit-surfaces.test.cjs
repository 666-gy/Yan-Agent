'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { stageDeepSeekProviderModule } = require('../lib/provider-staging');
const { captureCatalog } = require('../scripts/build-native-tool-catalog.cjs');
const { resolveAgentToolCatalog } = require('../lib/custom-agent-exposure');

test('editor catalog matches current provider-facing native tools across both model families', async () => {
  const actual = await captureCatalog();
  assert.deepEqual(resolveAgentToolCatalog({ tools: [] }).tools.map(row => row.name).sort(), actual);
  for (const id of ['patch', 'plugins_activate', 'yan_media_generate_image', 'yan_media_generate_video']) assert.ok(actual.includes(id), id);
  assert.ok(!resolveAgentToolCatalog({ tools: [] }, { mediaTools: new Set() }).tools.some(row => row.id.startsWith('yan_media_')));
});

test('saved edit grants survive model switching without granting patch deletion or writes to readers', { timeout: 60000 }, async t => {
  const appRoot = path.resolve(__dirname, '..'), root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-edit-surfaces-'));
  const file = path.join(root, 'sample.txt'), created = path.join(root, 'new.txt');
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: path.join(root, 'data') });
  let calls, bodies;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw); bodies.push(body);
    const call = calls.shift();
    const delta = call ? { role: 'assistant', tool_calls: [{ id: `call-${bodies.length}`, index: 0, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content: 'Done' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'fixture', model: body.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); });
  const patch = body => ['patch', { patchText: `*** Begin Patch\n${body}\n*** End Patch` }];
  const read = ['read', { path: file }];
  async function run(modelId, tools, steps, expected) {
    bodies = []; calls = [...steps];
    const opts = { providerId: 'fixture', modelId, apiKey: 'fixture', dsml: false, accessMode: 'full', mcpServers: [],
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, deepSeekProviderModule: stageDeepSeekProviderModule({ appRoot, dataDir: root }) };
    const customAgent = { id: 'custom-edit-test', name: 'Edit', description: 'File editing', tools, systemPrompt: 'Follow the task.' };
    const result = await adapter.run({ ...opts, agentPreset: customAgent.id, customAgent, openCodeConfig: buildOpenCodeConfig(opts), workspace: root, hasUserWorkspace: true, prompt: 'Use the permitted tools.' });
    assert.equal(result.status, 'done', result.error);
    assert.equal(bodies.length, steps.length + 1);
    for (const body of bodies) assert.deepEqual(body.tools.map(tool => tool.function.name).sort(), [...expected].sort());
    return result.toolCalls;
  }
  fs.writeFileSync(file, 'before\n');
  await run('gpt-6.2-astra', ['read', 'write'], [patch('*** Add File: new.txt\n+created')], ['read', 'patch']);
  assert.equal(fs.readFileSync(created, 'utf8').trim(), 'created');
  await run('gpt-6.2-astra', ['read', 'edit'], [read, patch('*** Update File: sample.txt\n@@\n-before\n+after')], ['read', 'patch']);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'after');
  const denied = await run('gpt-6.2-astra', ['read', 'edit'], [read, patch('*** Update File: sample.txt\n@@\n-after\n+wrong\n*** Delete File: new.txt')], ['read', 'patch']);
  assert.ok(denied.some(call => /patch/.test(call.name) && !call.ok));
  assert.equal(fs.readFileSync(created, 'utf8').trim(), 'created');
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'after');
  await run('catalog-other', ['read', 'patch'], [read, ['edit', { path: file, oldString: 'after', newString: 'edited' }]], ['read', 'write', 'edit']);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'edited');
  await run('gpt-6.2-astra', ['read'], [], ['read']);
  await run('catalog-other', ['read'], [], ['read']);
});
