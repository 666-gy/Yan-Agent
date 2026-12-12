'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');

test('shell model output preserves head, tail, Unicode and recoverable captured data within both budgets', async t => {
  const { boundShellResult, SHELL_OUTPUT_BYTES, SHELL_OUTPUT_LINES } = await import('../lib/kernel-v2/plugin/shell-output.js');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-output-budget-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  for (const text of ['HEAD\n' + '界🙂'.repeat(50000) + '\nTAIL', 'HEAD\n' + 'line\n'.repeat(3000) + 'TAIL']) {
    const result = await boundShellResult({ content: text, metadata: { truncated: false, exit: 7 } }, { directory, sessionID: 'a' });
    assert.ok(Buffer.byteLength(result.content) <= SHELL_OUTPUT_BYTES);
    assert.ok(result.content.split('\n').length <= SHELL_OUTPUT_LINES);
    assert.match(result.content, /^HEAD/); assert.match(result.content, /TAIL$/);
    assert.doesNotMatch(result.content, /\uFFFD/);
    assert.equal(result.metadata.exit, 7); assert.equal(result.metadata.truncated, true);
    assert.equal(result.metadata.captureTruncated, false);
    assert.equal(await fs.readFile(result.metadata.outputPath, 'utf8'), text);
    const repeated = await boundShellResult({ content: text }, { directory, sessionID: 'a' });
    assert.equal(repeated.metadata.outputPath, result.metadata.outputPath);
    const other = await boundShellResult({ content: text }, { directory, sessionID: 'b' });
    assert.notEqual(other.metadata.outputPath, result.metadata.outputPath);
  }
  const captured = await boundShellResult({ content: 'x'.repeat(100000), metadata: { truncated: true } }, { directory });
  assert.match(captured.content, /not the complete command output/);
  assert.equal(captured.metadata.captureTruncated, true);
  const small = await boundShellResult({ content: 'ok', metadata: { truncated: false, exit: 0 } }, { directory });
  assert.equal(small.content, 'ok'); assert.equal(small.metadata.outputPath, undefined);
  const invalidDirectory = path.join(directory, 'not-a-directory');
  await fs.writeFile(invalidDirectory, 'file');
  const failed = await boundShellResult({ content: 'x'.repeat(100000) }, { directory: invalidDirectory });
  assert.ok(Buffer.byteLength(failed.content) <= SHELL_OUTPUT_BYTES);
  assert.match(failed.content, /Could not save captured output/);
  assert.equal(failed.metadata.outputPath, undefined);
});

test('GPTL Chat bounds the complete parallel shell batch and replays the same previews after history grows', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-chat-shell-'));
  const config = { model: 'fixture/gpt-6.2-astra', providers: {
    fixture: { settings: { apiFormat: 'openai', yanChatToolDiscovery: {} } },
    other: { settings: { apiFormat: 'responses', yanChatToolDiscovery: {} } }
  } };
  const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify(config), XDG_DATA_HOME: root };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  });
  const { installChatShellBudget } = await import('../lib/kernel-v2/plugin/shell-output.js');
  let project;
  await installChatShellBudget({ session: { hook: (_, callback) => { project = callback; } } });
  const row = (id, name, size) => ({ role: 'tool', content: [{ type: 'tool-result', name, id,
    result: { type: 'text', value: id + '\n' + 'x'.repeat(size - id.length - 6) + '\nTAIL' } }] });
  const first = { role: 'assistant', content: [] };
  const batch = [31625, 20332, 22190, 15644].map((size, i) => row('call' + i, 'bash', size));
  const nonShell = row('other', 'read', 16000);
  const single = row('single', 'bash_status', 22000);
  const messages = [first, ...batch, nonShell, first, single];
  const event = (providerID, messages) => ({ sessionID: 'test', model: { providerID, id: 'gpt-6.2-astra' }, messages: [...messages] });
  const skipped = event('other', messages);
  await project(skipped);
  assert.deepEqual(skipped.messages, messages);
  const chat = event('fixture', messages);
  await project(chat);
  let previewBytes = 0;
  for (const [i, message] of chat.messages.slice(1, 5).entries()) {
    const preview = message.content[0].result.value;
    previewBytes += Buffer.byteLength(preview);
    assert.match(preview, /^call\d\n/);
    assert.match(preview, /TAIL$/);
    const archive = /Captured output saved to (.+?)\. Read selected ranges/.exec(preview)[1];
    assert.equal(await fs.readFile(archive, 'utf8'), batch[i].content[0].result.value);
  }
  assert.ok(previewBytes <= 16384);
  assert.equal(chat.messages[5], nonShell);
  assert.equal(chat.messages.at(-1), single);
  const next = event('fixture', [...messages, { role: 'user', content: [] }]);
  await project(next);
  assert.deepEqual(next.messages.slice(0, -1), chat.messages);
});
