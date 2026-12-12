const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveAgentExposure, resolveAgentToolCatalog } = require('../lib/custom-agent-exposure');
const directory = {
  servers: [{ id: 'yan_web', name: 'Yan Web', description: '网页服务' }, { id: 'yan_skills', name: 'Yan Skills' }],
  catalogs: { yan_web: { tools: [{ name: 'fetch', description: '抓取网页正文' }, { name: 'download', description: '下载资源' }] } }
};
test('empty/read-only agents never inherit the global catalog', () => {
  assert.deepEqual(resolveAgentExposure({ tools: [] }, directory), []);
  assert.deepEqual(resolveAgentExposure({ tools: ['read'] }, directory).map(row => row.id), ['read']);
});
test('normalized MCP tools collapse to one server and retain descriptions', () => {
  const rows = resolveAgentExposure({ tools: ['opencode.yan_web.fetch', 'yan_web_download', 'yan_web_fetch', 'task'] }, directory);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'mcp');
  assert.equal(rows[0].id, 'yan_web');
  assert.equal(rows[0].description, '网页服务；抓取网页正文；下载资源');
});
test('skills and plugins are never expanded into exposure rows', () => {
  const rows = resolveAgentExposure({ tools: ['yan_skills_read_skill', 'yan_skills_find_skills'] }, directory);
  assert.equal(rows.filter(row => row.kind === 'skill').length, 0);
  assert.equal(rows.filter(row => row.kind === 'mcp').length, 1);
  assert.equal(rows.find(row => row.kind === 'mcp').id, 'yan_skills');
});
test('external MCP cached tool descriptions are preserved', () => {
  const rows = resolveAgentExposure({ tools: ['external_search'] }, { servers: [{ id: 'external', name: '搜索服务', tools: [{ name: 'search', description: '外部工具的真实介绍' }] }] });
  assert.equal(rows[0].description, '外部工具的真实介绍');
});
test('tool catalog keeps native tools and selected MCP servers in separate groups', () => {
  const catalog = resolveAgentToolCatalog({ tools: ['read', 'yan_web_fetch'] }, directory);
  assert.ok(catalog.tools.some(tool => tool.id === 'read' && tool.selected));
  assert.equal(catalog.tools.some(tool => tool.id === 'task'), false);
  assert.equal(catalog.tools.some(tool => tool.id === 'apply_patch'), false);
  for (const id of ['bash_status', 'yan_runtime_log', 'spawn_agent', 'workflow_plan', 'list_agents']) {
    assert.ok(catalog.tools.some(tool => tool.id === id), id);
  }
  const server = catalog.mcpServers.find(item => item.id === 'yan_web');
  assert.deepEqual(server.tools.map(tool => tool.id).sort(), ['yan_web_download', 'yan_web_fetch']);
  assert.equal(server.selected, true);
  assert.equal(server.partial, true);
  assert.equal(server.tools.find(tool => tool.id === 'yan_web_fetch').selected, true);
  assert.equal(server.tools.find(tool => tool.id === 'yan_web_download').selected, false);
  assert.equal(catalog.tools.some(tool => tool.id.startsWith('yan_web_')), false);
});
test('tool catalog includes user-installed MCP servers with cached tools', () => {
  const catalog = resolveAgentToolCatalog({ tools: ['mcp_keyline_search_icons'] }, {
    servers: [{ id: 'mcp_keyline', name: 'Keyline Icons', description: '图标库', tools: [{ name: 'search_icons', description: '搜索图标' }] }]
  });
  const server = catalog.mcpServers.find(item => item.id === 'mcp_keyline');
  assert.equal(server.selectable, true);
  assert.equal(server.selected, true);
  assert.equal(server.tools[0].id, 'mcp_keyline_search_icons');
  assert.equal(server.tools[0].selected, true);
});
test('tool catalog marks unloaded MCP servers as non-selectable', () => {
  const catalog = resolveAgentToolCatalog({ tools: [] }, {
    servers: [{ id: 'external', name: '外部服务', description: '尚未连接', tools: [] }]
  });
  const server = catalog.mcpServers.find(item => item.id === 'external');
  assert.equal(server.selectable, false);
  assert.equal(server.selected, false);
  assert.ok(server.unavailableReason.length > 0);
});
test('tool catalog keeps unknown selected tools visible for removal', () => {
  const catalog = resolveAgentToolCatalog({ tools: ['removed_mcp_tool'] }, { servers: [] });
  const row = catalog.tools.find(tool => tool.id === 'removed_mcp_tool');
  assert.equal(row.selected, true);
  assert.equal(row.unknown, true);
});
