'use strict';
const path = require('node:path');
const { childReadablePath } = require('../provider-staging');
const { normalizeToolName } = require('../tool-names');
const { routeFor } = require('../gpt-model-profile');

// These descriptions advertise capabilities, not the full tools/list schemas.
// The live MCP handshake remains the authority for executable tool definitions.
const capabilities = {
  yan_browser: 'Operate the Yan built-in browser: open tabs, inspect pages, click, fill forms, scroll, take screenshots and verify web interfaces.',
  yan_skills: 'Find, read, install and create skills; create custom agents and plugins; list and install desktop pets.',
  yan_session: 'Open new Yan sessions in natural language, work with conversations and external-agent tasks, create handoffs and interactive UI, launch and visually verify installed Yan UI extensions, and use session presentation features.',
  yan_schedule: 'Create a scheduled task in Yan from natural language: daily or weekly, blank workspace by default, with model and reasoning effort configurable later.',
  yan_harness: 'Inspect and manage learned harness entries, schedule refinement and rollback, and check refinement progress.',
  yan_analysis: 'Analyze source code: repository maps, outlines, symbols, call trees, code search, history search and source slices.',
  yan_workspace: 'Manage Git worktrees, inspect their status, merge or remove them, and inspect code impact.',
  yan_web: 'Fetch web pages, download files and list page assets.',
  yan_mcp: 'List, verify, install, remove and activate external MCP servers.',
  yan_plugin: 'List, install and remove Yan plugins.',
  yan_provider: 'Configure an API provider from natural language: probe a Base URL catalog, write the connection, classify models and bind text/image/video roles.'
};
const connectionName = name => `${name}_connect`;
const connectionServer = tool => Object.keys(capabilities).find(name => connectionName(name) === tool);
const toolNames = name => (require('./mcp-catalogs.json')[name]?.tools || []).map(tool => `${name}_${tool.name}`);

function isBundledServer(name, server) {
  if (!capabilities[name] || server?.type !== 'local' || !Array.isArray(server.command) || server.command.length !== 2) return false;
  const expected = path.join(__dirname, '..', `yan-${name.slice(4)}-mcp.js`);
  return childReadablePath(server.command[1]) === childReadablePath(expected);
}
function deferredServers(config) {
  return Object.fromEntries(Object.entries(config.mcp?.servers || {})
    .filter(([name, server]) => !server.disabled && isBundledServer(name, server)));
}
function deferredConfig(config) {
  const deferred = deferredServers(config);
  const servers = Object.fromEntries(Object.entries(config.mcp?.servers || {}).map(([name, server]) =>
    [name, deferred[name] ? { ...server, disabled: true } : server]));
  const result = { ...config, mcp: { ...config.mcp, servers } };
  const participants = Object.entries(config.providers || {}).filter(([, provider]) => provider.settings?.yanChatToolDiscovery === true);
  if (!participants.length) return result;
  const catalog = Object.fromEntries(Object.keys(deferred).map(name => [name, toolNames(name)]));
  result.providers = { ...config.providers };
  for (const [id, provider] of participants) {
    result.providers[id] = { ...provider, settings: { ...provider.settings, yanChatToolDiscovery: catalog } };
  }
  return result;
}

function usesGptlChat(config, model) {
  const [defaultProvider, ...defaultModel] = (config.model || '').split('/');
  const settings = config.providers?.[model?.providerID || defaultProvider]?.settings;
  return !!settings?.yanChatToolDiscovery && routeFor(model?.id || defaultModel.join('/'), { apiFormat: settings.apiFormat }) === 'chat';
}

function agentCreationToolAllowed(name, session) {
  return !/^yan_skills_(?:create_agent|list_agents|create_plugin)$/.test(normalizeToolName(name))
    || (session.permissions || []).some(rule => ['yan_agent_creation', 'yan_creative_mode'].includes(rule.action) && rule.effect === 'allow');
}
function connectionToolAllowed(tool, allowed) {
  const server = connectionServer(tool);
  return server ? toolNames(server).some(allowed) : allowed(tool);
}
module.exports = { capabilities, connectionName, connectionServer, toolNames, isBundledServer,
  deferredServers, deferredConfig, connectionToolAllowed, agentCreationToolAllowed, usesGptlChat };
