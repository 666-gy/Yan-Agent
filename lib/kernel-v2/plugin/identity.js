// Replace only the upstream harness identity, never quoted history or custom
// agent instructions. Keep the remaining harness rules byte-for-byte intact.
export function yanIdentity(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/^You are an AI agent running in OpenCode, a coding agent harness\./,
    'You are Yan Agent.')
    .replace(/^You are opencode,/, 'You are Yan Agent,');
}

export async function installIdentity(ctx) {
  for (const hook of ['context', 'compaction', 'generate']) {
    await ctx.session.hook(hook, event => {
      for (let index = 0; index < event.system.length; index++) {
        const part = event.system[index];
        const text = yanIdentity(part.text);
        if (text !== part.text) event.system[index] = { ...part, text };
      }
      if (hook === 'context') {
        if (event.tools?.yan_code_mode && Object.keys(event.tools).length === 1) delete event.tools.yan_code_mode;
        const guidance = [];
        if (event.tools?.patch) guidance.push('Use patch for the file changes permitted by its description. Group related hunks in one call.');
        if (event.tools?.edit) guidance.push('Use edit for a focused replacement in an existing file.');
        if (event.tools?.write) guidance.push('Use write to create a complete new text file.');
        if (guidance.length) event.system.push({ type: 'text', text: guidance.join(' ') });
      }
    });
  }
}
