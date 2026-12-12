'use strict';

const net = require('net');

const bridgePort = Number(process.env.YAN_SESSION_BRIDGE_PORT || 0);
const bridgeToken = String(process.env.YAN_SESSION_BRIDGE_TOKEN || '');
const activeCalls = new Map();
const MAX_BRIDGE_RESPONSE_BYTES = 8 * 1024 * 1024;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function success(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function failure(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message: String(message || 'Yan Session MCP error') } });
}

function bridgeCall(action, params, signal) {
  if (!bridgePort || !bridgeToken) return Promise.reject(new Error('Yan session bridge is not configured.'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let input = '';
    const socket = net.createConnection({ host: '127.0.0.1', port: bridgePort });
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (!socket.destroyed) socket.destroy();
      if (error) reject(error);
      else resolve(result);
    };
    const onAbort = () => {
      const error = new Error('Yan session operation was cancelled.');
      error.name = 'AbortError';
      finish(error);
    };
    const timeoutMs = action === 'create_handoff' || action === 'new_session' ? 285000 : action === 'wait_external_tasks' ? 75000 : 45000;
    const timer = setTimeout(() => finish(new Error('Yan session bridge timed out.')), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ token: bridgeToken, action, params })}\n`);
    });
    socket.on('data', chunk => {
      input += String(chunk || '');
      if (Buffer.byteLength(input, 'utf8') > MAX_BRIDGE_RESPONSE_BYTES) {
        finish(new Error('Yan session bridge response exceeded the limit.'));
        return;
      }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      try {
        const response = JSON.parse(input.slice(0, newline));
        if (!response?.ok) finish(new Error(response?.error || 'Yan session bridge failed.'));
        else finish(null, response.result);
      } catch (error) {
        finish(error);
      }
    });
    socket.on('error', error => finish(error));
    socket.on('end', () => {
      if (!settled) finish(new Error('Yan session bridge closed without a response.'));
    });
    if (signal?.aborted) onAbort();
  });
}

function toolDefinitions() {
  const tools = [
    {
      name: 'launch_ui_extension',
      description: 'Reload one installed Yan UI extension, open its panel in the main window and capture it. Inspect the returned image or visualEvidence against the requested feature. For load or visual failures, fix the extension, launch it again and inspect a fresh frame. Leave successful launches quiet.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' } }, required: ['id'], additionalProperties: false }
    },
    require('./confetti').TOOL,
    require('./nested-sessions/tools').TOOL,
    require('./intelligent-ui-creator').TOOL,
    ...require('./external-agents/tools').TOOLS,
    {
      name: 'create_handoff',
      description: 'Navigate Yan to another existing workspace after explicit user authorization. Yan reuses the most recently updated task already assigned to that workspace; only when no task exists there does it create an independent task and carry bounded source context into it. Use this whenever the user asks to open, return to, or continue in another workspace. Full Access and delegated approval never bypass authorization. Do not claim you cannot switch Yan tasks when this tool is available.',
      inputSchema: {
        type: 'object',
        properties: {
          target_path: { type: 'string', description: 'Existing target workspace as an absolute path.' },
          reason: { type: 'string', description: 'Why Yan should enter the target workspace task.' }
        },
        required: ['target_path', 'reason'],
        additionalProperties: false
      }
    },
    {
      name: 'new_session',
      description: 'Open a fresh Yan task in natural language. Creates a new task (never reuses an existing one) in the current workspace, or in target_path when the user names another existing folder. Blank workspaces are supported: omit target_path to start a new blank task. The new task opens with one host-authored switch notice and a single automatic confirmation turn. Use this for requests such as 开个新会话/新任务; use create_handoff only to navigate back to an existing workspace task.',
      inputSchema: {
        type: 'object',
        properties: {
          target_path: { type: 'string', description: 'Optional absolute path of an existing workspace. Omit to create the task in the current workspace, including a blank one.' },
          title: { type: 'string', description: 'Optional short title for the new task.' },
          reason: { type: 'string', description: 'Why the new task should be opened; shown when another workspace is entered.' }
        },
        additionalProperties: false
      }
    },
    {
      name: 'read_source_context',
      description: 'Read a bounded page of the authoritative source Yan task when the current task was created by create_handoff and the injected handoff summary lacks a needed detail. This can only read the one source task bound to the current task.',
      inputSchema: {
        type: 'object',
        properties: {
          start: { type: 'integer', minimum: 0, default: 0 },
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 10 }
        },
        additionalProperties: false
      }
    }
  ];
  if (!process.env.YAN_V2_CLIENT) return tools;
  // All desktop actions carry their owner across the shared stdio connection.
  // The V2 plugin binds this field even for tools whose user arguments are empty.
  return tools.map(tool => {
    const schema = tool.inputSchema;
    if (Object.hasOwn(schema.properties, 'task_id')) return tool;
    return { ...tool, inputSchema: { ...schema, properties: { ...schema.properties,
      task_id: { type: 'string', description: 'Desktop task supplied by Yan.' } } } };
  });
}

async function callTool(request) {
  const name = String(request.params?.name || '');
  const input = request.params?.arguments && typeof request.params.arguments === 'object'
    ? request.params.arguments
    : {};
  const controller = new AbortController();
  activeCalls.set(request.id, controller);
  try {
    if (!toolDefinitions().some(tool => tool.name === name)) throw new Error(`Unknown Yan session tool: ${name}`);
    const result = await bridgeCall(name, input, controller.signal);
    const structured = result && typeof result === 'object'
      ? result
      : { ok: true, output: String(result || '') };
    const details = { ...structured };
    const image = name === 'launch_ui_extension' ? details.image : null;
    if (image) delete details.image;
    const content = [{ type: 'text', text: JSON.stringify(details) }];
    if (image?.data && !details.visualEvidence) content.push({ type: 'image', ...image });
    success(request.id, {
      content,
      structuredContent: details,
      isError: structured.ok === false
    });
  } catch (error) {
    const result = { ok: false, error: error?.message || String(error), code: error?.code || 'YAN_SESSION_TOOL_FAILED' };
    success(request.id, {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
      isError: true
    });
  } finally {
    activeCalls.delete(request.id);
  }
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.method === 'notifications/cancelled') {
    activeCalls.get(message.params?.requestId)?.abort();
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'initialize') {
    success(message.id, {
      protocolVersion: String(message.params?.protocolVersion || '2025-03-26'),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'Yan Session', version: '1.0.0' }
    });
    return;
  }
  if (message.method === 'ping') {
    success(message.id, {});
    return;
  }
  if (message.method === 'tools/list') {
    success(message.id, { tools: toolDefinitions() });
    return;
  }
  if (message.method === 'tools/call') {
    await callTool(message);
    return;
  }
  if (message.id !== undefined) failure(message.id, -32601, `Unsupported method: ${message.method}`);
}

let buffered = '';
if (process.env.YAN_MCP_CATALOG_ONLY === '1') require('./mcp-tool-catalog').emitCatalog(toolDefinitions);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buffered += String(chunk || '');
  while (true) {
    const newline = buffered.indexOf('\n');
    if (newline < 0) break;
    const line = buffered.slice(0, newline).trim();
    buffered = buffered.slice(newline + 1);
    if (!line) continue;
    try {
      void handle(JSON.parse(line));
    } catch (error) {
      failure(null, -32700, error?.message || String(error));
    }
  }
});
