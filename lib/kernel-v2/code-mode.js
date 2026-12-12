'use strict';

// The kernel publishes live progress separately from the durable message list.
// Bind it to a real batch call before exposing receipts to desktop services.
function liveBatchPart(pending, type, data) {
  const id = data.id;
  const key = data.assistantMessageID + ':' + id;
  if (type === 'session.tool.input.started' && data.name === 'yan_code_mode') pending.set(key, {});
  if (!pending.has(key)) return null;
  if (type === 'session.tool.called') pending.set(key, data.input);
  if (type === 'session.tool.success' || type === 'session.tool.failed') pending.delete(key);
  if (type !== 'session.tool.progress' || !Array.isArray(data.metadata?.yanCodeMode?.calls)) return null;
  return { type: 'tool', id: data.assistantMessageID + ':tool:' + id, callID: id, tool: 'yan_code_mode',
    sessionID: data.sessionID, messageID: data.assistantMessageID,
    state: { status: 'running', input: pending.get(key), metadata: data.metadata } };
}

function childToolParts(calls = []) {
  return calls.map(call => {
    const value = call.text ?? call.output ?? call.error ?? '';
    return { type: 'tool', id: call.id, callID: call.id, tool: call.tool,
      state: { status: call.status, input: call.input, metadata: call.metadata || {},
        output: typeof value === 'string' ? value : JSON.stringify(value),
        time: { start: call.startedAt, end: call.endedAt } } };
  });
}

module.exports = { liveBatchPart, childToolParts };
