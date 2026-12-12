'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCustomAgent, filterCustomAgentMcpServers } = require('../lib/custom-agents');
const { permissions } = require('../lib/kernel-v2/config');
const { connectionToolAllowed } = require('../lib/kernel-v2/mcp-capabilities');

const input = {
  id: 'custom-dot', name: 'DOT', description: 'Custom assistant', systemPrompt: 'Keep my identity and SSH workflow.',
  tools: ['bash', 'opencode.yan_session_intelligent_ui_creator', 'yan_session_delegate_external_task',
    'opencode.yan_skills.create_agent', 'yan_workspace_create_worktree', 'spawn_agent', 'workflow_plan',
    'opencode.acme.search_lookup', 'yan_web_fetch']
};

test('large tool selections survive saving and loading without truncation', () => {
  const tools = Array.from({ length: 350 }, (_, i) => `external_tool_${i}`);
  const saved = normalizeCustomAgent({ ...input, tools });
  assert.deepEqual(saved.tools, tools);
  assert.deepEqual(normalizeCustomAgent(saved, { tolerantTools: true }).tools, tools);
});

test('selected external MCP starts without granting the management MCP', () => {
  const servers = [
    { id: 'external', enabled: true, deferred: true },
    { id: 'disabled', enabled: false, deferred: true },
    { id: 'yan_mcp', enabled: true }
  ];
  const selected = filterCustomAgentMcpServers(servers, ['external_lookup', 'disabled_lookup']);
  assert.deepEqual(selected, [
    { id: 'external', enabled: true, deferred: false },
    { id: 'disabled', enabled: false, deferred: false }
  ]);
  assert.equal(servers[0].deferred, true);
});

test('custom Agent receives UI workflow instructions only when selected', () => {
  const { turnContextSystem, combineSystem } = require('../lib/kernel-policy');
  const request = { customAgent: input, intelligentUiEnabled: true, intelligentUiAvailable: true, runId: 'custom-ui' };
  assert.match(turnContextSystem(request), /action=start/);
  assert.match(turnContextSystem(request), /task_id=custom-ui/);
  assert.ok(combineSystem(request).startsWith(input.systemPrompt));
  assert.doesNotMatch(turnContextSystem({ ...request, customAgent: { ...input, tools: ['bash'] } }), /action=start/);
});

test('custom Agent save/load preserves all selected application capabilities and identity', () => {
  const saved = normalizeCustomAgent(input);
  assert.equal(saved.systemPrompt, input.systemPrompt);
  assert.equal(saved.tools.length, input.tools.length);
  assert.ok(saved.tools.includes('yan_session_intelligent_ui_creator'));
  assert.ok(saved.tools.includes('yan_skills_create_agent'));
  assert.deepEqual(normalizeCustomAgent(saved, { tolerantTools: true }), saved);
  assert.deepEqual(filterCustomAgentMcpServers(
    ['yan_session', 'yan_skills', 'yan_workspace', 'acme.search', 'yan_web', 'unused'].map(id => ({ id })), input.tools
  ).map(server => server.id), ['yan_session', 'yan_skills', 'yan_workspace', 'acme.search', 'yan_web']);
});

test('selected creation/delegation tools survive permissions while sandbox restrictions remain', () => {
  const rules = permissions({ agentPreset: input.id, customAgent: input, accessMode: 'full', sandboxMode: 'read-only', permissions: { allowNetwork: false } });
  const selected = new Set(rules.filter(rule => rule.action.startsWith('yan_custom_tool.')).map(rule => rule.action.slice('yan_custom_tool.'.length)));
  for (const tool of normalizeCustomAgent(input).tools) assert.ok(selected.has(tool), tool);
  for (const action of ['yan_agent_creation', 'yan_delegate']) {
    assert.equal(rules.findLast(rule => rule.action === action).effect, 'allow');
  }
  assert.equal(rules.findLast(rule => rule.action === 'yan_sandbox_read-only').effect, 'deny');
  assert.ok(connectionToolAllowed('yan_session_connect', tool => selected.has(tool)));
  assert.equal(connectionToolAllowed('yan_browser_connect', tool => selected.has(tool)), false);
  assert.equal(selected.has('read'), false);
});
