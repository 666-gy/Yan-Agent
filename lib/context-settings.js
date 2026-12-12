'use strict';
const { lookupModelBudget } = require('./model-budget-profiles');

const DEFAULT_CONTEXT_SETTINGS = Object.freeze({
  maxTokens: 1_000_000,
  compactionThreshold: 800_000
});

function positiveSafeInteger(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  const rounded = Math.round(number);
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : 0;
}

function normalizeContextSettings(value = {}, fallback = DEFAULT_CONTEXT_SETTINGS) {
  const source = value && typeof value === 'object' ? value : {};
  const fallbackSource = fallback && typeof fallback === 'object' ? fallback : DEFAULT_CONTEXT_SETTINGS;
  const maxTokens = positiveSafeInteger(source.maxTokens)
    || positiveSafeInteger(fallbackSource.maxTokens)
    || DEFAULT_CONTEXT_SETTINGS.maxTokens;
  const requestedThreshold = positiveSafeInteger(source.compactionThreshold)
    || positiveSafeInteger(fallbackSource.compactionThreshold)
    || DEFAULT_CONTEXT_SETTINGS.compactionThreshold;
  return {
    maxTokens,
    compactionThreshold: requestedThreshold < maxTokens
      ? requestedThreshold
      : Math.max(1, maxTokens - 1)
  };
}

function contextKToTokens(value) {
  const raw = String(value ?? '').trim();
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) return 0;
  return positiveSafeInteger(Number(raw) * 1_000);
}

function contextTokensToK(value) {
  const tokens = positiveSafeInteger(value);
  return tokens ? String(tokens / 1_000) : '';
}

function resolveModelContextSettings(options = {}) {
  const explicit = positiveSafeInteger(options.contextWindow);
  const declared = positiveSafeInteger(options.capabilities?.contextWindow)
    || lookupModelBudget(options.modelId)?.contextWindow;
  // A user override may describe a gateway with a larger window. Never clamp
  // it to the model catalog. Only an absent override uses model defaults.
  const maxTokens = explicit || declared || 128000;
  const threshold = positiveSafeInteger(options.compactionThreshold)
    || (!explicit && positiveSafeInteger(options.capabilities?.compactionThreshold))
    || Math.floor(maxTokens * 0.8);
  return { ...normalizeContextSettings({ maxTokens, compactionThreshold: threshold }),
    source: explicit ? 'manual' : declared ? 'model' : 'fallback' };
}

// Use per-request timings, never cumulative token spend. A dropped connection
// or an immediate provider rejection alone is not evidence of a stalled prefill.
function resumeContextPressure(session, sessionID, selection) {
  if (!sessionID || session?.openCodeSessionId !== sessionID) return null;
  const messages = session.messages || [];
  const index = messages.findLastIndex(m => m.agentRun?.status && m.agentRun.status !== 'running');
  const run = messages[index]?.agentRun;
  if (!run || run.openCodeSessionId !== sessionID) return null;
  const differentModel = previous => previous.providerId !== selection.providerId || previous.modelId !== selection.modelId;
  const switched = differentModel(run);
  const stalled = !switched && ['error', 'interrupted'].includes(run.status) && !run.toolCallCount
    && run.performance?.requestCount === 1 && run.performance.streamEvents === 0
    && run.performance.requests?.[0]?.ttftMs === null && run.performance.requests[0].totalMs >= 30000;
  if (!switched && !stalled && run.status !== 'done') return null;
  for (let i = index; i >= 0; i--) {
    const previous = messages[i].agentRun;
    if (!previous) continue;
    if (previous.openCodeSessionId !== sessionID || Number(session.contextCompression?.completedAt) >= previous.completedAt) return null;
    const tokens = positiveSafeInteger(previous.contextTokens);
    if (tokens) return { tokens, stalled, ...(switched || differentModel(previous) ? { modelChanged: true } : {}) };
    if ((!stalled && !switched) || previous.contextCompressionCount) return null;
  }
  return null;
}

module.exports = {
  resumeContextPressure,
  DEFAULT_CONTEXT_SETTINGS,
  normalizeContextSettings,
  contextKToTokens,
  contextTokensToK,
  resolveModelContextSettings
};
