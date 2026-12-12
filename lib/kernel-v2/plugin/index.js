import { installRest } from './rest.js';
import { installPersistent } from './persistent.js';
import { mediaSdkOptions, projectMedia } from './native-input.js';
import { installDelegation } from './delegation.js';
import { installCoding } from './coding.js';
import { installMedia } from './media.js';
import { installTodos } from './todos.js';
import { installIdentity } from './identity.js';
import { applyCodeModeWorkflow } from './code-mode-workflow.js';
import { installContextUsage } from './context-usage.js';
import { installLazyMcp } from './lazy-mcp.js';
import { createRequire } from 'node:module';
const { connectionToolAllowed, agentCreationToolAllowed } = createRequire(import.meta.url)('../mcp-capabilities');
const { normalizeToolName } = createRequire(import.meta.url)('../../tool-names');
const { customAgentToolNameSet, allowsCustomTool, patchScope, checkPatchScope } = createRequire(import.meta.url)('../../custom-agents');

function customAgentToolSet(session) {
  const rules = session.permissions || [];
  if (!rules.some(rule => rule.action === 'yan_custom_agent_mode' && rule.effect === 'allow')) return null;
  return customAgentToolNameSet(rules.filter(rule => rule.action.startsWith('yan_custom_tool.') && rule.effect === 'allow')
    .map(rule => rule.action.slice('yan_custom_tool.'.length)));
}

export default {
  id: 'yan.v2.desktop-bridge',
  async setup(ctx) {
    const cleanupMcp = await installLazyMcp(ctx);
    await installCoding(ctx);
    await installTodos(ctx);
    await installDelegation(ctx);
    await installMedia(ctx);
    const work = await installRest(ctx);
    const perFetch = await installPersistent(ctx, work);
    // Reuse Yan's existing protocol adapters through V2's supported AISDK seam.
    await ctx.aisdk.hook('sdk', async event => {
      if (!event.package.startsWith('file:')) return;
      const module = await import(event.package);
      const factory = Object.entries(module).find(([name, value]) => name.startsWith('create') && typeof value === 'function')?.[1];
      if (!factory) throw new Error('Yan provider module has no create factory');
      event.sdk = factory(mediaSdkOptions({ ...event, options: { ...event.options, fetch: perFetch(event) } }));
    });
    await ctx.tool.transform(editor => {
      for (const tool of editor.list()) {
        if (/^(?:opencode[._])?(session_|worktree_|task$|subagent$|webfetch$)/.test(tool.id)) {
          editor.remove(tool.id);
          continue;
        }
        // Keep native/MCP capabilities reachable without the Code Mode interpreter.
        // Registry transforms also run when dynamic tools are reloaded.
        editor.update(tool.id, current => {
          current.options = { ...current.options, codemode: false };
        });
      }
    });
    await ctx.session.hook('context', async event => {
      const session = await ctx.session.get({ sessionID: event.sessionID });
      const selectedTools = customAgentToolSet(session);
      for (const name of Object.keys(event.tools)) {
        if (name === 'yan_code_mode') continue;
        if (!agentCreationToolAllowed(name, session)) {
          delete event.tools[name];
          continue;
        }
        if (selectedTools && !connectionToolAllowed(normalizeToolName(name), tool => allowsCustomTool(selectedTools, tool))) {
          delete event.tools[name];
          continue;
        }
        if (selectedTools && name === 'patch' && patchScope(selectedTools)) {
          event.tools[name].description += `\nThis Agent permits only these patch operations: ${patchScope(selectedTools).join(', ')}.`;
        }
        if (/^(?:opencode[._])?(session_|worktree_|task$|subagent$|webfetch$)/.test(name)) delete event.tools[name];
      }
      // Connection readiness and registry refresh are separate in V2. Check
      // the actual provider-facing catalog, not just the MCP connected flag.
      const configured = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}').mcp?.servers || {};
      for (const [name, config] of Object.entries(configured)) {
        if (config.disabled || !['yan_browser', 'yan_skills', 'yan_mcp'].includes(name)) continue;
        const rule = session.permissions?.findLast(rule => rule.action === '*' || rule.action === `${name}_*`);
        // No-tools reviewers and deliberately restricted sessions are valid.
        if (!rule || rule.effect === 'deny') continue;
        if (!Object.keys(event.tools).some(tool => tool.startsWith(`${name}_`))) {
          throw new Error(`MCP ${name} 已配置但工具尚未进入模型工具列表，请重试；本轮不会静默降级到其他工具。`);
        }
      }
    });
    await ctx.tool.hook('execute.before', async event => {
      if (event.tool === 'yan_code_mode') return;
      const session = await ctx.session.get({ sessionID: event.sessionID });
      const selectedTools = customAgentToolSet(session);
      if (!agentCreationToolAllowed(event.tool, session)) {
        throw new Error('当前模式不支持创建自定义 Agent 或插件。');
      }
      if (selectedTools && !connectionToolAllowed(normalizeToolName(event.tool), tool => allowsCustomTool(selectedTools, tool))) {
        throw new Error('此工具未包含在当前自定义 Agent 的工具白名单中。');
      }
      if (selectedTools && normalizeToolName(event.tool) === 'patch') checkPatchScope(selectedTools, event.input.patchText);
    });
    await installIdentity(ctx);
    await ctx.session.hook('context', applyCodeModeWorkflow);
    await ctx.session.hook('context', event => projectMedia(event));
    await installContextUsage(ctx);
    return () => { perFetch.dispose(); return cleanupMcp(); };
  }
};
