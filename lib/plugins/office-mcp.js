'use strict';
const gte = require('semver/functions/gte');
const valid = require('semver/functions/valid');
const { manifestSchema } = require('./manifest');
const { mcpServers } = require('./catalog/office/yan-plugin.json');

const OFFICE_RELEASE_SOURCE = 'https://api.github.com/repos/iOfficeAI/OfficeCLI/releases/latest';
// The content-addressed Office package shipped by Yan before it declared MCP.
const LEGACY_BUNDLED_DIGEST = 'c278e3f6a2e8c88398eed39ef0dcadc1c91c3263162da350a2a8ca27485eb1bc';

function officeMcpServers(binary) {
  const servers = binary ? [{ ...mcpServers[0], command: binary, args: ['mcp'] }] : mcpServers;
  return manifestSchema.shape.mcpServers.parse(servers);
}

function supportsLegacyOfficeMcp(record) {
  if (record.id !== 'office') return false;
  if (record.digest === LEGACY_BUNDLED_DIGEST) return true;
  const update = record.officialUpdate;
  // Older Yan releases recorded the verified binary but no MCP capability.
  // OfficeCLI first shipped its stdio server in v1.0.17.
  return update?.source === OFFICE_RELEASE_SOURCE && typeof update.runtime === 'string' && !!update.runtime
    && update.officeMcp === undefined && !!valid(update.version) && gte(update.version, '1.0.17');
}

function withLegacyOfficeMcp(manifest, record) {
  if (manifest.mcpServers.length || !supportsLegacyOfficeMcp(record)) return manifest;
  return { ...manifest, mcpServers: officeMcpServers(record.officialUpdate?.runtime) };
}

function officeResourceText(record, resourceId, text) {
  if (!supportsLegacyOfficeMcp(record)) return text;
  // Old Yan-authored resource headers directed all commands to the shell.
  // Update those exact headers when projecting an immutable old installation.
  if (resourceId === 'instructions') return text.replace('Use the packaged runner; do not install another Office skill.',
    'Use the activated officecli MCP tool when available. The packaged CLI runner accepts the same commands.');
  if (resourceId === 'skill:office') return text.replace('When this Skill is used inside Yan Agent, run every command through the packaged runner:',
    'Pass OfficeCLI commands to the activated officecli MCP tool using its command parameter. For CLI access, use the packaged runner.');
  return text;
}

module.exports = { OFFICE_RELEASE_SOURCE, officeMcpServers, withLegacyOfficeMcp, officeResourceText };
