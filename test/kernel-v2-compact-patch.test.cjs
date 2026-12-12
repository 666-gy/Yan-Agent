'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { stageGptlProviderModule } = require('../lib/provider-staging');
const appRoot = path.resolve(__dirname, '..');
function temp(t) {
  const base = path.join(appRoot, '.yanagent'); fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'compact-patch-'));
  return root;
}
const patch = hunk => `*** Begin Patch\n*** Update File: sample.txt\n${hunk}\n*** End Patch`;

test('line refs are session-local, exact, bounded to observed lines and unambiguous', async t => {
  const root = temp(t); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { createPatchLineRefs } = await import('../lib/kernel-v2/plugin/patch-lines.js');
  const refs = createPatchLineRefs(root), file = path.join(root, 'sample.txt');
  const compact = patch('@@ Yan replace lines 2-2\n+new');
  fs.writeFileSync(file, 'first\r\nold\r\nlast\r\n');
  refs.observe('a', { path: file }, 'Read file sample.txt, lines 2-2\n2: old');
  assert.equal(refs.expand('a', compact), patch('@@\n-old\n+new'));
  assert.throws(() => refs.expand('a', patch('@@ Yan replace lines 2-2\n-extra deletion')));
  assert.throws(() => refs.expand('b', compact));
  assert.throws(() => refs.expand('a', patch('@@ Yan replace lines 1-2')));
  fs.writeFileSync(file, 'old\nold\n'); assert.throws(() => refs.expand('a', compact));
  fs.writeFileSync(file, 'first\nuser edit\n'); assert.throws(() => refs.expand('a', compact));
  assert.equal(refs.expand('a', patch('@@\n-user edit\n+new')), patch('@@\n-user edit\n+new'));
});

test('real kernel read -> compact GPTL patch -> native disk update', { timeout: 60000 }, async t => {
  const root = temp(t), file = path.join(root, 'sample.txt');
  const old = Array.from({ length: 32 }, (_, i) => `line ${i}: ${'old text '.repeat(8)}`);
  fs.writeFileSync(file, ['keep first', ...old, 'keep last', ''].join('\n'));
  const short = patch('@@ Yan replace lines 2-33\n+replacement');
  const full = patch(['@@', ...old.map(s => '-' + s), '+replacement'].join('\n'));
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: path.join(root, 'data') });
  let step = 0, catalog = '', field, wirePatch;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const body = JSON.parse(raw); let call;
    if (body.tools?.length) {
      const spec = body.tools.find(x => x.function?.name === 'patch')?.function;
      catalog = spec?.description || ''; field = Object.keys(spec?.parameters.properties || {})[0];
      step++;
      if (step === 1) call = { name: 'read', arguments: JSON.stringify({ path: file }) };
      if (step === 2) call = { name: 'patch', arguments: JSON.stringify({ [field]: wirePatch }) };
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: 'fixture', model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send(call ? { role: 'assistant', tool_calls: [{ id: `call_${step}`, index: 0, type: 'function', function: call }] } : { role: 'assistant', content: 'Done' });
    send({}, call ? 'tool_calls' : 'stop'); res.end('data: [DONE]\n\n');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(async () => { await adapter.close(); server.closeAllConnections(); await new Promise(r => server.close(r)); fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const options = { modelId: 'gpt-6.2-astra', providerId: 'fixture', apiFormat: 'openai', gptl: true, apiKey: 'fixture', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, gptlProviderModule: stageGptlProviderModule({ appRoot, dataDir: root }), accessMode: 'full', enableSubagents: false };
  for (const [runId, text] of [['standard', full], ['compact', short]]) {
    fs.writeFileSync(file, ['keep first', ...old, 'keep last', ''].join('\n')); step = 0; wirePatch = text;
    const result = await adapter.run({ ...options, runId, workspace: root, prompt: 'Replace the block', openCodeConfig: buildOpenCodeConfig(options) }, event => {
      if (event.type === 'permission.asked') void adapter.replyPermission({ runId, requestId: (event.properties || event.data).id, reply: 'once' });
    });
    assert.match(catalog, /Yan replace lines/);
    const mutation = result.toolCalls.find(c => c.name === 'patch');
    assert.ok(mutation?.ok, JSON.stringify(result.toolCalls).slice(-2000));
    assert.equal(fs.readFileSync(file, 'utf8'), 'keep first\nreplacement\nkeep last\n');
  }
  const bytes = text => Buffer.byteLength(JSON.stringify({ [field]: text }));
  t.diagnostic(`same change, tool argument bytes: native=${bytes(full)}, compact=${bytes(short)}`);
});
