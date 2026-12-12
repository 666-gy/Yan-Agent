'use strict';

const { customAgentToolNameSet, isBlockedCustomAgentTool } = require('./custom-agents');
const { normalizeToolName, normalizeServerId, toolBelongsToServer } = require('./tool-names');
const nativeDescriptions = {
  read: '读取文件内容', glob: '按路径模式查找文件', grep: '搜索文件内容', bash: '执行 Shell 命令',
  bash_status: '查看后台 Bash 任务', yan_runtime_log: '读取 Yan 运行时诊断日志', write: '写入文件',
  edit: '编辑文件内容；补丁模型仅允许修改文件', apply_patch: '应用文件补丁', patch: '完整文件补丁（含删除、移动）；其他模型使用 write/edit', websearch: '搜索网络信息',
  plugins_activate: '激活插件', plugins_deactivate: '停用插件', plugins_list: '列出插件',
  plugins_inspect: '查看插件信息', plugins_read_resource: '读取插件资源',
  models: '查询可用模型', list_mcp_resources: '列出 MCP 资源', read_mcp_resource: '读取 MCP 资源',
  yan_media_generate_image: '生成或修改图片', yan_media_generate_video: '生成或修改视频', yan_media_read_image: '通过视觉中继读取图片',
  todowrite: '更新任务计划', question: '向用户提问',
  workflow_plan: '规划或修订团队工作流', workflow_run: '启动或恢复可执行的工作流任务',
  workflow_review: '验收或要求重做工作流任务', workflow_inspect: '查看工作流状态、结果与审查证据',
  workflow_pause: '暂停工作流并中断进行中的成员', spawn_agent: '派发独立子任务并继续自己的工作',
  send_agent_message: '向子任务追加指令', list_agents: '查看子任务状态与结果',
  wait_agents: '等待子任务完成', interrupt_agent: '中断子任务但保留其上下文',
  close_agent: '关闭子任务并保留历史'
};
const registeredNativeTools = require('./kernel-v2/native-tool-catalog.json');

function resolveAgentExposure(agent, { servers = [], catalogs = {} } = {}) {
  const selected = customAgentToolNameSet(agent.tools);
  const rows = new Map();
  const sortedServers = [...servers].sort((a, b) => b.id.length - a.id.length);
  for (const id of selected) {
    const server = sortedServers.find(server => toolBelongsToServer(id, server.id));
    if (server) {
      const key = `mcp:${server.id}`;
      if (!rows.has(key)) rows.set(key, { id: server.id, kind: 'mcp', name: server.name || server.id, description: server.description || '', tools: [] });
      const row = rows.get(key);
      const definitions = catalogs[server.id]?.tools || server.tools || [];
      const definition = definitions.find(tool => normalizeToolName(tool.name) === id || normalizeToolName(`${normalizeServerId(server.id)}_${tool.name}`) === id);
      row.tools.push({ id, description: definition?.description || '' });
      continue;
    }
    // Skills and plugins are reachable capabilities, not per-Agent exposed tools,
    // so they are intentionally never expanded into this list.
    rows.set(`tool:${id}`, { id, kind: 'tool', name: id, description: nativeDescriptions[id] || '暂无介绍' });
  }
  for (const row of rows.values()) {
    if (row.kind !== 'mcp') continue;
    const toolDescriptions = [...new Set(row.tools.map(tool => tool.description).filter(Boolean))];
    row.description = [row.description, ...toolDescriptions].filter(Boolean).join('；') || '暂无介绍';
  }
  return [...rows.values()];
}

// Full editable catalog for the Agent library's tool editor. Native tools and
// MCP servers are kept in separate groups so one capability never appears in
// both tabs. An MCP entry is the atomic switch unit: the UI adds or removes all
// of its tool ids together, while partial selections stay partial until the
// user actually toggles that server.
function resolveAgentToolCatalog(agent, { servers = [], catalogs = {}, mediaTools } = {}) {
  const selected = customAgentToolNameSet(agent.tools);
  const tools = registeredNativeTools
    .filter(name => !isBlockedCustomAgentTool(name) && (!mediaTools || !name.startsWith('yan_media_') || mediaTools.has(name)))
    .map(name => { const id = normalizeToolName(name); return { id, name, description: nativeDescriptions[id] || name, selected: selected.has(id) }; });
  const claimed = new Set();
  const mcpServers = [];
  for (const server of [...servers].filter(server => server?.id).sort((a, b) => b.id.length - a.id.length)) {
    const definitions = catalogs[server.id]?.tools || server.tools || [];
    const serverId = normalizeServerId(server.id);
    const seen = new Set();
    const serverTools = [];
    for (const definition of definitions) {
      const raw = normalizeToolName(definition?.name);
      if (!raw) continue;
      const id = raw === serverId || raw.startsWith(`${serverId}_`) ? raw : normalizeToolName(`${serverId}_${raw}`);
      if (!id || seen.has(id) || isBlockedCustomAgentTool(id)) continue;
      seen.add(id);
      claimed.add(id);
      serverTools.push({ id, name: String(definition.name || id), description: String(definition.description || '').trim() || '暂无介绍', selected: selected.has(id) });
    }
    const selectedCount = serverTools.filter(tool => selected.has(tool.id)).length;
    mcpServers.push({
      id: server.id,
      name: server.name || server.id,
      description: String(server.description || '').trim() || (serverTools.length ? `${serverTools.length} 个工具` : '工具目录尚未加载'),
      tools: serverTools,
      selectable: serverTools.length > 0,
      unavailableReason: serverTools.length ? '' : (server.unavailableReason || '工具目录尚未加载'),
      selected: selectedCount > 0,
      partial: selectedCount > 0 && selectedCount < serverTools.length
    });
  }
  // Keep tools that were saved by an older build or a now-removed MCP visible so
  // they can be switched off instead of silently lingering in the whitelist.
  for (const id of selected) {
    if (claimed.has(id) || tools.some(tool => tool.id === id)) continue;
    tools.push({ id, name: id, description: nativeDescriptions[id] || '暂无介绍', selected: true, unknown: true });
  }
  return { tools, mcpServers };
}

module.exports = { resolveAgentExposure, resolveAgentToolCatalog };
