// Chat Completions puts function schemas ahead of the transcript. Keep one
// callable function for the bundled, on-demand MCP tools. Their live schemas
// are delivered by the normal connector result at the tail of the transcript.
const callName = 'yan_call_connected_tool';
const callTool = {
  type: 'function', name: callName,
  description: 'Call a tool listed by a Yan capability connector. Connect the capability first to get its available tool names and parameter schemas. Reconnect to retrieve a missing schema.',
  inputSchema: { type: 'object', properties: {
    name: { type: 'string', description: 'Full tool name from the connection result.' },
    arguments: { type: 'object', additionalProperties: true, description: 'Arguments matching that tool’s schema.' }
  }, required: ['name', 'arguments'], additionalProperties: false }
};

export function gptlChatTools(options, catalog) {
  const tools = options?.tools;
  if (!catalog || typeof catalog !== 'object' || !tools?.length) return null;
  if (tools.some(tool => tool.name === callName)) return null;
  const names = new Set(tools.filter(tool => tool.type === 'function').map(tool => tool.name));
  const connectors = new Set();
  const managed = new Set();
  for (const [server, members] of Object.entries(catalog)) {
    const connector = server + '_connect';
    if (!names.has(connector) || !Array.isArray(members)) continue;
    connectors.add(connector);
    for (const name of members) managed.add(name);
  }
  if (!connectors.size || (options.toolChoice?.type === 'tool' && managed.has(options.toolChoice.toolName))) return null;
  const direct = tools.filter(tool => tool.type !== 'function' || !managed.has(tool.name));
  // Keep the native path if introducing another function would exceed Chat's limit.
  if (direct.length >= 128) return null;
  const visible = direct.map(tool => connectors.has(tool.name) ? { ...tool,
    description: tool.description + ' On this Chat interface, invoke its listed tools through ' + callName + '.' } : tool);

  const prompt = options.prompt.map(message => {
    if (!Array.isArray(message.content) || !message.content.some(part => managed.has(part.toolName))) return message;
    return { ...message, content: message.content.map(part => {
      if (!managed.has(part.toolName)) return part;
      if (part.type === 'tool-call') return { ...part, toolName: callName, input: { name: part.toolName, arguments: part.input } };
      if (part.type === 'tool-result') return { ...part, toolName: callName };
      return part;
    }) };
  });

  function restore(part) {
    if (part.type !== 'tool-call' || part.toolName !== callName) return part;
    let input;
    try { input = JSON.parse(part.input); } catch { return part; }
    // Resolve only into THIS request's executable catalog. A stale or invalid
    // call reaches the kernel as an unavailable tool and cannot run anything.
    if (!managed.has(input?.name) || !names.has(input.name) || !input.arguments
        || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) return part;
    return { ...part, toolName: input.name, input: JSON.stringify(input.arguments) };
  }

  function restoreStream(stream) {
    const pending = new Map();
    return stream.pipeThrough(new TransformStream({
      transform(part, controller) {
        if (part.type === 'tool-input-start' && part.toolName === callName) {
          pending.set(part.id, part);
        } else if ((part.type === 'tool-input-delta' || part.type === 'tool-input-end') && pending.has(part.id)) {
          // The complete SDK tool-call carries the arguments. No second buffer.
        } else if (part.type === 'tool-call' && part.toolName === callName) {
          const native = restore(part);
          const id = part.toolCallId;
          if (pending.has(id)) {
            controller.enqueue({ ...pending.get(id), toolName: native.toolName });
            controller.enqueue({ type: 'tool-input-delta', id, delta: native.input });
            controller.enqueue({ type: 'tool-input-end', id });
            pending.delete(id);
          }
          controller.enqueue(native);
        } else {
          controller.enqueue(part);
        }
      }
    }));
  }

  return { options: { ...options, prompt, tools: [...visible, callTool] }, restore, restoreStream };
}
