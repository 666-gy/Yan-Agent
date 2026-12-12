// Count the final primary-request context after each profile has shaped it.
// These are text estimates, independent of the provider's measured total.
export function estimateContextUsage(event) {
  const estimate = value => Math.ceil((JSON.stringify(value, (_key, item) => {
    if (typeof item === 'string' && /^data:[^,]*;base64,/.test(item)) return '[media]';
    if (item && typeof item === 'object' && ['base64', 'bytes'].includes(item.type)) return '[media]';
    if (item instanceof Uint8Array) return '[media]';
    return item;
  }) || '').length / 3.2);
  return {
    system: Math.ceil(event.system.map(part => part.text || '').join('\n').length / 3.2),
    tools: Object.keys(event.tools).length ? estimate(event.tools) : 0,
    messages: event.messages.length ? estimate(event.messages) : 0
  };
}

export async function installContextUsage(ctx) {
  // The context ring is observational: never gate prefill on its desktop IPC.
  // For each session deliver in order, keeping only the newest pending report.
  const reports = new Map();
  async function deliver(id, slot, url, token) {
    try {
      while (slot.next) {
        const body = slot.next;
        slot.next = null;
        try {
          await fetch(url + '/context-usage', {
            method: 'POST', signal: AbortSignal.timeout(2500),
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body
          });
        } catch { /* best effort */ }
      }
    } finally { reports.delete(id); }
  }
  await ctx.session.hook('context', event => {
    const url = process.env.YAN_BASH_BRIDGE_URL;
    const token = process.env.YAN_BASH_BRIDGE_TOKEN;
    if (!url || !token) return;
    try {
      const body = JSON.stringify({ sessionID: event.sessionID, ...estimateContextUsage(event) });
      const pending = reports.get(event.sessionID);
      if (pending) { pending.next = body; return; }
      const slot = { next: body };
      reports.set(event.sessionID, slot);
      void deliver(event.sessionID, slot, url, token);
    } catch {
      // Usage telemetry must never fail the model request.
    }
  });
}
