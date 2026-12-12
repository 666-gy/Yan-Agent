'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

test('shared lazy MCP context executes for standard, custom and empty-tool sessions', async t => {
  const environment = {
    YAN_DEFERRED_MCP_SERVERS: JSON.stringify({ yan_session: {}, yan_skills: {} }),
    YAN_V2_CLIENT: 'data:text/javascript,export const OpenCode = { make: () => ({}) };'
  };
  const previous = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { installLazyMcp } = await import('../lib/kernel-v2/plugin/lazy-mcp.js');
  let session = { permissions: [] }, contextHook;
  const close = await installLazyMcp({
    location: { directory: __dirname },
    tool: {
      transform: async callback => callback({ add() {}, update() {}, list: () => [
        { id: 'yan_session_intelligent_ui_creator', options: { mcpServer: 'yan_session' } }
      ] }),
      hook: async () => {}
    },
    session: {
      get: async () => session,
      hook: async (name, callback) => { if (name === 'context') contextHook = callback; }
    }
  });
  t.after(close);
  const event = () => ({ sessionID: 'probe', tools: {
    yan_session_connect: {}, yan_skills_connect: {}, yan_session_intelligent_ui_creator: {}
  } });
  const standard = event();
  await contextHook(standard);
  assert.deepEqual(Object.keys(standard.tools).sort(), ['yan_session_connect', 'yan_skills_connect']);

  session = { permissions: [
    { action: 'yan_custom_agent_mode', effect: 'allow' },
    { action: 'yan_custom_tool.opencode.yan_session.intelligent_ui_creator', effect: 'allow' }
  ] };
  const custom = event();
  await contextHook(custom);
  assert.deepEqual(Object.keys(custom.tools), ['yan_session_connect']);
  assert.match(custom.tools.yan_session_connect.description, /yan_session_intelligent_ui_creator/);

  session.permissions.pop();
  const empty = event();
  await contextHook(empty);
  assert.deepEqual(empty.tools, {});
});

test('a broad discovery selection pages complete UTF-8 schemas within the V2 result limit', async () => {
  const { discoveryResult } = await import('../lib/kernel-v2/plugin/mcp-discovery.js');
  const tools = Array.from({ length: 28 }, (_, i) => ({
    id: 'yan_browser_tool_' + i, name: 'tool_' + i, description: '工具说明'.repeat(190),
    input: { type: 'object', properties: { mode: { type: 'string', enum: ['详细', '简短'] },
      task_id: { type: 'string' } }, required: ['mode', 'task_id'] }
  }));
  const names = tools.map(tool => tool.id);
  const received = [];
  let selection = names;
  do {
    const page = discoveryResult('yan_browser', tools, selection);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 16 * 1024);
    assert.ok(page.tools.length && page.tools.length < names.length);
    for (const tool of page.tools) {
      assert.deepEqual(tool.parameters.required, ['mode']);
      assert.deepEqual(tool.parameters.properties.mode.enum, ['详细', '简短']);
      assert.ok(!Object.hasOwn(tool.parameters.properties, 'task_id'));
      received.push(tool.name);
    }
    selection = page.remaining || [];
    assert.deepEqual(selection, names.slice(received.length));
  } while (selection.length);
  assert.deepEqual(received, names);
});
