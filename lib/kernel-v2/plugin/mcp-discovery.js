const bytes = value => Buffer.byteLength(JSON.stringify(value));
// Leave room for the tool-result envelope under V2's 50 KiB text limit.
const MAX_RESULT_BYTES = 48 * 1024;

export function publicMcpInput(input) {
  if (!Object.hasOwn(input?.properties || {}, 'task_id')) return input;
  const { task_id, ...properties } = input.properties;
  return { ...input, properties, ...(input.required ? { required: input.required.filter(key => key !== 'task_id') } : {}) };
}

function compactTool(tool) {
  const parameters = {};
  const input = publicMcpInput(tool.input);
  for (const [key, field] of Object.entries(input?.properties || {})) {
    parameters[key] = field.enum ? { type: field.type, enum: field.enum }
      : field.type === 'array' ? `array<${field.items?.type || 'value'}>` : field.type || 'value';
  }
  const description = (tool.description || '').replace(/\s+/g, ' ').trim();
  return { name: tool.id, description: description.length > 300 ? description.slice(0, 299) + '…' : description,
    parameters, required: input?.required || [] };
}

export function discoveryResult(server, tools, selection = []) {
  const connector = server + '_connect';
  const requested = new Set(selection);
  const known = new Set(tools.flatMap(tool => [tool.id, tool.name]));
  const missing = [...requested].filter(name => !known.has(name));
  const selected = tools.filter(tool => !requested.size || requested.has(tool.id) || requested.has(tool.name));
  const schemas = selected.map(tool => ({ name: tool.id, description: tool.description, parameters: publicMcpInput(tool.input) }));
  const result = { connected: true, server, tools: schemas, ...(missing.length ? { missing } : {}),
    message: 'Use the listed names and arguments with the calling interface in your tool catalog.' };
  if (!selected.length && missing.length) result.available = tools.map(tool => tool.id);
  const pageLimit = schemas.length > 1 ? 16 * 1024 : MAX_RESULT_BYTES;
  if (requested.size && bytes(result) <= pageLimit) return result;
  if (!requested.size && bytes(result) <= 4096) return result;
  const entries = requested.size ? schemas : selected.map(compactTool);
  if (!requested.size) {
    result.tools = entries;
    result.message = `For full parameter schemas call ${connector} with select containing the desired names.`;
    if (bytes(result) <= MAX_RESULT_BYTES) return result;
  }

  // Keep complete schemas together. The continuation uses the same select interface.
  result.tools = [];
  result.remaining = schemas.map(tool => tool.name);
  result.message = `Request remaining names with ${connector} and select.`;
  for (const schema of entries) {
    result.tools.push(schema);
    result.remaining.shift();
    const limit = requested.size && result.tools.length > 1 ? pageLimit : MAX_RESULT_BYTES;
    if (bytes(result) <= limit) continue;
    result.tools.pop();
    result.remaining.unshift(schema.name);
    break;
  }
  if (!result.tools.length && schemas.length) {
    result.tools.push(compactTool(selected[0]));
    result.remaining.shift();
    result.message = `The first schema exceeds the tool result limit. Its parameter summary is shown. Request remaining names with ${connector}.`;
  }
  return result;
}

function editDistance(left, right) {
  let row = Array.from({ length: right.length + 1 }, (_, i) => i);
  for (let i = 1; i <= left.length; i++) {
    const next = [i];
    for (let j = 1; j <= right.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + Number(left[i - 1] !== right[j - 1]));
    }
    row = next;
  }
  return row[right.length];
}

export function connectedCallError(input, capabilities) {
  if (typeof input?.name !== 'string' || !input.name.trim()) return 'Provide the full connected tool name in name and its arguments as an object.';
  const name = input.name.slice(0, 128);
  if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) {
    return `Invalid arguments for "${name}". Pass an arguments object matching the tool schema.`;
  }
  const scope = capabilities.find(item => name.startsWith(item.server + '_'));
  if (scope && !scope.connected) return `Tool "${name}" is unavailable. Use ${scope.server}_connect to discover the permitted tools first.`;
  const candidates = (scope ? [scope] : capabilities).filter(item => item.connected).flatMap(item => item.tools);
  const nearest = candidates.map(id => ({ id, distance: editDistance(name, id) }))
    .filter(item => item.distance <= 4).sort((a, b) => a.distance - b.distance).slice(0, 3).map(item => item.id);
  return `Tool "${name}" is unavailable in this request.` + (nearest.length ? ` Closest permitted names: ${nearest.join(', ')}.`
    : scope ? ` List the permitted names with ${scope.server}_connect.` : ' Use a capability connector from the current tool list.');
}
