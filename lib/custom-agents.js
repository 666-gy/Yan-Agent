'use strict';

const { normalizeToolName, toolBelongsToServer } = require('./tool-names');

const BUILTIN_AGENT_PRESETS = ['standard', 'daily', 'minimal', 'creative', 'uncensored'];
const normalizeId = value => String(value || '').trim().toLowerCase();

// Only hide upstream tools that are unavailable throughout Yan. Application
// MCPs (including Session/workspace), delegation and creation are selectable.
const CUSTOM_AGENT_RUNTIME_DENIED_TOOLS = new Set(['task', 'subagent', 'webfetch', 'execute']);
const BLOCKED_TOOL_PATTERN = /^(?:session_|worktree_)/i;
const VALID_TOOL_ID = /^[a-z0-9][a-z0-9_.-]{0,127}$/i;

function isBlockedCustomAgentTool(tool) {
  const name = normalizeToolName(tool);
  if (!name) return true;
  return BLOCKED_TOOL_PATTERN.test(name) || CUSTOM_AGENT_RUNTIME_DENIED_TOOLS.has(name);
}

// Single source of truth for every layer that compares a custom Agent's tool
// list. Normalizes spelling first, then removes entries the kernel can never
// expose so save, load, permission and MCP filters all agree.
function normalizeToolList(tools = []) {
  return [...new Set((Array.isArray(tools) ? tools : []).map(normalizeToolName).filter(Boolean))];
}

function customAgentToolNameSet(tools = []) {
  return new Set(normalizeToolList(tools).filter(tool => !isBlockedCustomAgentTool(tool)));
}

// The kernel picks its editing vocabulary per model. Keep the saved selection
// exact; map only tools actually offered in a request (also checked at execution).
function allowsCustomTool(selected, name) {
  if (selected.has(name)) return true;
  const fullPatch = selected.has('patch') || selected.has('apply_patch');
  if (name === 'patch') return fullPatch || selected.has('edit') || selected.has('write');
  return fullPatch && (name === 'edit' || name === 'write');
}

function patchScope(selected) {
  if (selected.has('patch') || selected.has('apply_patch')) return null;
  return selected.has('write') ? ['Add File', 'Update File'] : ['Update File'];
}

function checkPatchScope(selected, text) {
  const allowed = patchScope(selected);
  if (!allowed) return;
  // Restrict the envelope before executing ANY hunk. The kernel trims hunk
  // headers. Require unindented headers also understood by file observation.
  let hunks = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    const header = line.trim();
    if (!header.startsWith('*** ') || ['*** Begin Patch', '*** End Patch', '*** End of File'].includes(header)) continue;
    if (!allowed.some(kind => line.startsWith(`*** ${kind}: `))) throw new Error(`当前智能体的补丁仅允许：${allowed.join('、')}`);
    hunks++;
  }
  if (!hunks) throw new Error('补丁缺少已授权的文件操作');
}

function normalizeAgentPreset(value, customAgents = []) {
  const id = normalizeId(value);
  return BUILTIN_AGENT_PRESETS.includes(id) || customAgents.some(agent => agent?.id === id)
    ? id : 'standard';
}

function normalizeCustomAgent(input = {}, options = {}) {
  const id = normalizeId(input.id);
  const name = String(input.name || '').trim();
  const description = String(input.description || '').trim();
  const systemPrompt = String(input.systemPrompt || '').trim();
  const rawTools = Array.isArray(input.tools) ? input.tools : [];
  const tools = normalizeToolList(rawTools);
  if (!/^custom-[a-z0-9][a-z0-9-]{0,55}$/.test(id)) throw new Error('Agent ID 必须以 custom- 开头，并只包含小写字母、数字和短横线。');
  if (!name || name.length > 64) throw new Error('Agent 名称不能为空且不能超过 64 个字符。');
  if (!description || description.length > 240) throw new Error('Agent 描述不能为空且不能超过 240 个字符。');
  if (!systemPrompt || systemPrompt.length > 40_000) throw new Error('系统提示词不能为空且不能超过 40000 个字符。');
  if (options.tolerantTools) {
    // Configs written by older builds may contain raw/blocked ids. Keep the
    // Agent and drop only the entries the runtime can never expose.
    const kept = tools.filter(tool => VALID_TOOL_ID.test(tool) && !isBlockedCustomAgentTool(tool));
    tools.splice(0, tools.length, ...kept);
  } else {
    if (tools.some(tool => !VALID_TOOL_ID.test(tool))) {
      throw new Error('工具列表包含无效的工具 ID。');
    }
    const blocked = tools.filter(isBlockedCustomAgentTool);
    if (blocked.length) {
      throw new Error(`自定义 Agent 不能开放以下工具：${blocked.join('、')}。请使用应用提供的对应工具。`);
    }
  }
  return { id, name, description, systemPrompt, tools };
}

// Keep only MCP servers that own at least one selected tool. The comparison
// uses the same normalization as the kernel, so opencode./dotted ids no longer
// drop the whole server.
function filterCustomAgentMcpServers(servers = [], tools = []) {
  const selected = customAgentToolNameSet(tools);
  return (Array.isArray(servers) ? servers : []).filter(server =>
    [...selected].some(tool => toolBelongsToServer(tool, server?.id)))
    // Selecting a tool is sufficient to load its server. Otherwise an external
    // MCP remains disabled unless the Agent also selects the management MCP.
    // Builtins still use the V2 per-session lazy connector; disabled servers
    // and task/sandbox permissions retain their existing policy.
    .map(server => server.deferred === true ? { ...server, deferred: false } : server);
}

module.exports = {
  BUILTIN_AGENT_PRESETS,
  CUSTOM_AGENT_RUNTIME_DENIED_TOOLS,
  isBlockedCustomAgentTool,
  normalizeToolList,
  customAgentToolNameSet,
  allowsCustomTool, patchScope, checkPatchScope,
  normalizeAgentPreset,
  normalizeCustomAgent,
  filterCustomAgentMcpServers
};
