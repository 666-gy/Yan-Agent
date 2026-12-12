'use strict';

// Tool ids cross several boundaries with different spellings:
//   yan_session_intelligent_ui_creator
//   opencode.yan_session_intelligent_ui_creator
//   opencode.yan_session.intelligent_ui_creator
// The kernel normalizes them the same way before exposing tools, so every
// whitelist comparison must use this function instead of raw strings.
function normalizeToolName(value) {
  return String(value || '').trim().replace(/^opencode[._]/, '').replace(/\./g, '_');
}

// Mirrors kernel-policy's sanitizeId. MCP server ids reach the kernel after
// this normalization, while user input may still contain the original spelling.
function normalizeServerId(value) {
  return String(value || '').trim().toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function serverIdVariants(value) {
  const id = normalizeServerId(value);
  return [...new Set([id, id.replace(/\./g, '_')])].filter(Boolean);
}

// True when a selected tool belongs to the MCP server the kernel will register.
// Covers both the registered id (`yan_browser`) and dotted/dashed variants.
function toolBelongsToServer(tool, serverId) {
  const name = normalizeToolName(tool);
  if (!name) return false;
  return serverIdVariants(serverId).some(id =>
    name === id || name.startsWith(`${id}_`) || name.startsWith(`${id}-`));
}

module.exports = { normalizeToolName, normalizeServerId, serverIdVariants, toolBelongsToServer };
