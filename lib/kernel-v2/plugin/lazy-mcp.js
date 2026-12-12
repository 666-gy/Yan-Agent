import { createRequire } from 'node:module';
import { connectedCallError, discoveryResult, publicMcpInput } from './mcp-discovery.js';
const require = createRequire(import.meta.url);
const { capabilities, connectionName, connectionToolAllowed, agentCreationToolAllowed, toolNames, usesGptlChat } = require('../mcp-capabilities');
const { createMcpLifecycle } = require('../mcp-lifecycle');
const { waitForMcp, waitForRegisteredMcpTools } = require('../mcp-readiness');
const { normalizeToolName } = require('../../tool-names');
const { customAgentToolNameSet } = require('../../custom-agents');

const matches = (name, pattern) => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  .replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i').test(name);
const disabled = (name, rules) => {
  const rule = rules.findLast(rule => matches(name, rule.action));
  return rule?.resource === '*' && rule.effect === 'deny';
};
const connectDescription = name => `${capabilities[name]} Connect this capability only when needed for the task. `
  + 'After connection, its permitted tools and full parameter schemas become available for direct calls. '
  + 'This call connects tools; it does not perform those actions. Reconnect here if the service was released after inactivity.';
const connectInput = { type: 'object', properties: {}, additionalProperties: false };
const discoveryInput = { ...connectInput, properties: { select: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 128, pattern: '^[A-Za-z0-9_.-]+$' },
  description: 'Optional list of tool names to return with full parameter schemas. Omit for the available tools.' } } };

// Capability entrypoints are always cheap. Only a successful explicit connect
// enables this Session's native MCP tools; schemas come from the live server.
export async function installLazyMcp(ctx, { toolAllowed = () => true } = {}) {
  const servers = JSON.parse(process.env.YAN_DEFERRED_MCP_SERVERS || '{}');
  const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || '{}');
  const names = Object.keys(servers).filter(name => capabilities[name]
    && connectionToolAllowed(connectionName(name), toolAllowed));
  if (!names.length) return;
  const activated = new Map(names.map(name => [name, new Set()]));
  const { OpenCode } = await import(process.env.YAN_V2_CLIENT);
  const api = OpenCode.make({ baseUrl: process.env.YAN_V2_URL,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${process.env.YAN_V2_PASSWORD}`).toString('base64')}` } });
  const location = { directory: ctx.location.directory };
  const bundledOwners = new Map();
  const scopedTools = new Set();
  const runtime = createMcpLifecycle({
    idleMs: Number(process.env.YAN_MCP_IDLE_MS) || 300000,
    isBusy: async () => Object.keys(await api.session.active({ signal: AbortSignal.timeout(5000) })).length > 0,
    onDisconnect: name => activated.get(name)?.clear(),
    disconnect: async name => {
      await api.mcp.disconnect({ server: name, location }, { signal: AbortSignal.timeout(10000) });
      await ctx.tool.reload();
    },
    connect: async (name, signal, ownsStartup) => {
      const timeout = AbortSignal.timeout(Math.max(30000, Number(servers[name].timeout?.startup) || 0));
      signal = AbortSignal.any([signal, timeout]);
      const catalog = await api.mcp.list({ location }, { signal });
      if (catalog.data.find(server => (server.name || server.id) === name)?.status.status !== 'connected') {
        ownsStartup();
        await api.mcp.connect({ server: name, location }, { signal });
        await waitForMcp(api, { mcp: { servers: { [name]: servers[name] } } }, location.directory,
          () => signal.aborted, { signal, forTool: true });
      }
      // Native MCP registration is debounced separately from connection. Do
      // not report success until the next request can use the actual schemas.
      const expected = (await ctx.mcp.toolNames(name)).filter(toolAllowed);
      const tools = await waitForRegisteredMcpTools(ctx, name, expected, signal);
      if (tools.length && tools.length === expected.length) return tools;
      throw new Error(`MCP ${name} connected but its permitted tool catalog was not ready.`);
    }
  });

  function permittedBySession(session) {
    const agent = session.agent || config.default_agent || 'build';
    const rules = [...(config.agents?.[agent]?.permissions || []), ...(session.permissions || [])];
    const custom = rules.some(rule => rule.action === 'yan_custom_agent_mode' && rule.effect === 'allow');
    const selected = customAgentToolNameSet(rules.filter(rule => rule.action.startsWith('yan_custom_tool.') && rule.effect === 'allow')
      .map(rule => rule.action.slice('yan_custom_tool.'.length)));
    return id => toolAllowed(id) && agentCreationToolAllowed(id, session)
      && (!custom || selected.has(normalizeToolName(id))) && !disabled(id, rules);
  }
  function allowedTools(name, session) {
    return toolNames(name).filter(permittedBySession(session));
  }
  async function confirmActivation(result, context) {
    const receipt = result.output;
    if (!receipt?.ok || !receipt.name) return result;
    const session = await ctx.session.get({ sessionID: context.sessionID });
    const advertised = await ctx.mcp.toolNames(receipt.name);
    const expected = advertised.filter(permittedBySession(session));
    const tools = (await waitForRegisteredMcpTools(ctx, receipt.name, expected, context.signal)).map(tool => tool.id).sort();
    let status = tools.length === expected.length ? 'ready' : 'registration_timeout';
    if (advertised.length && !expected.length) status = 'filtered';
    if (!advertised.length) {
      const catalog = await api.mcp.resource.catalog({ location }, {
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(1500)])
      }).catch(() => null);
      const resources = [...(catalog?.data?.resources || []), ...(catalog?.data?.templates || [])];
      status = resources.some(item => item.server === receipt.name) ? 'resources_only' : 'no_tools';
    }
    context.signal.throwIfAborted();
    const output = { ...receipt, ok: status === 'ready', toolsReady: status === 'ready', status, tools };
    return { ...result, output, content: JSON.stringify(output) };
  }
  await ctx.tool.transform(editor => {
    const registered = editor.list();
    bundledOwners.clear();
    scopedTools.clear();
    for (const name of names) {
      editor.add({ name: connectionName(name), description: connectDescription(name),
        input: discoveryInput,
        options: { codemode: false, permission: 'yan_connect' },
        execute: async (input, context) => {
          if (!allowedTools(name, await ctx.session.get({ sessionID: context.sessionID })).length) throw new Error('This capability is not available in the current session.');
          const tools = await runtime.connect(name, context.signal);
          context.signal.throwIfAborted();
          const session = await ctx.session.get({ sessionID: context.sessionID });
          const allowed = new Set(allowedTools(name, session));
          const permitted = tools.filter(tool => allowed.has(tool.id));
          if (!permitted.length) throw new Error('This capability has no tools available in the current session.');
          activated.get(name).add(context.sessionID);
          // Persist live schemas in this tool result. Later requests replay it
          // at the same point in history, including after an idle reconnect.
          if (usesGptlChat(config, session.model)) {
            return { content: JSON.stringify(discoveryResult(name, permitted, input.select)) };
          }
          return { content: JSON.stringify({ connected: true, server: name,
            tools: permitted.map(tool => tool.id),
            message: 'Use the newly available named tools with their parameter schemas on your next step.' }) };
        }
      });
    }
    for (const tool of registered) {
      const name = tool.options?.mcpServer;
      if (!activated.has(name)) continue;
      bundledOwners.set(tool.id, name);
      if (Object.hasOwn(tool.input?.properties || {}, 'task_id')) scopedTools.add(tool.id);
      const execute = tool.execute;
      editor.update(tool.id, current => {
        current.options = { ...current.options, codemode: false };
        current.execute = async (input, context) => {
          try {
            const result = await runtime.use(name, context.signal, () => execute(input, context));
            return tool.id === 'yan_mcp_activate_mcp_server' ? await confirmActivation(result, context) : result;
          }
          catch (error) {
            context.signal.throwIfAborted();
            // The native promise adapter can reject with an Effect failure.
            // Tool error events must contain an ordinary serializable error.
            throw new Error(error?.message || 'MCP tool execution failed');
          }
        };
      });
    }
  });
  await ctx.session.hook('context', async event => {
    runtime.touch();
    const session = await ctx.session.get({ sessionID: event.sessionID });
    const chatDiscovery = usesGptlChat(config, event.model);
    for (const id of scopedTools) {
      if (event.tools[id]) event.tools[id].input = publicMcpInput(event.tools[id].input);
    }
    for (const name of names) {
      const allowed = allowedTools(name, session);
      const connector = event.tools[connectionName(name)];
      if (!allowed.length) delete event.tools[connectionName(name)];
      else if (connector && chatDiscovery) {
        const scope = allowed.length === toolNames(name).length ? capabilities[name] : `Permitted tools: ${allowed.join(', ')}.`;
        connector.description = `${scope} Connect to list the available tools. Select names to retrieve their full schemas.`;
      } else if (connector && allowed.length !== toolNames(name).length) {
        connector.description = `Connect the permitted ${name} tools: ${allowed.join(', ')}. `
          + 'After connection, call their named tools with the supplied schemas. Connection itself performs no tool action.';
      }
      if (connector && !chatDiscovery) connector.input = connectInput;
      for (const [id, owner] of bundledOwners) {
        if (owner === name && (!runtime.isConnected(name) || !activated.get(name).has(event.sessionID) || !allowed.includes(id))) delete event.tools[id];
      }
    }
  });
  await ctx.tool.hook('execute.before', async event => {
    if (event.tool === 'yan_call_connected_tool') {
      const session = await ctx.session.get({ sessionID: event.sessionID });
      if (usesGptlChat(config, session.model)) {
        const permitted = names.flatMap(server => {
          const tools = allowedTools(server, session);
          if (!tools.length) return [];
          const connected = runtime.isConnected(server) && activated.get(server).has(event.sessionID);
          return [{ server, connected, tools: connected ? tools.filter(id => bundledOwners.get(id) === server) : [] }];
        });
        throw new Error(connectedCallError(event.input, permitted));
      }
    }
    const name = bundledOwners.get(event.tool);
    if (name) {
      if (!runtime.isConnected(name) || !activated.get(name).has(event.sessionID)) {
        throw new Error(`Connect ${connectionName(name)} before using this capability.`);
      }
      if (scopedTools.has(event.tool) && event.input && typeof event.input === 'object' && !Array.isArray(event.input)) {
        const session = await ctx.session.get({ sessionID: event.sessionID });
        // Session controls and the refinement queue belong to the desktop task.
        const desktop = name === 'yan_session' || name === 'yan_harness';
        const id = (desktop && session.metadata?.yanDesktopTaskId) || session.metadata?.yanTaskId;
        if (!id) throw new Error('No current Yan task is bound to this session.');
        if (Object.hasOwn(event.input, 'task_id') && event.input.task_id !== id && event.input.task_id !== session.metadata?.yanTaskId) {
          throw new Error(`The task_id for ${event.tool} does not match its current task. Omit task_id.`);
        }
        event.input = { ...event.input, task_id: id };
      }
    }
  });
  return () => runtime.close();
}
