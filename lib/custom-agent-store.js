'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { normalizeCustomAgent } = require('./custom-agents');
const prompts = require('./custom-agent-prompt-files');

// Settings writers can hold an older config.json for the lifetime of a task.
// Keep agent mutations in their own transaction, shared by Electron and the MCP.
function databasePath(configPath) {
  return path.join(path.dirname(configPath), 'custom-agents.sqlite');
}

function readLegacy(configPath) {
  try { return JSON.parse(fs.readFileSync(configPath, 'utf8')).customAgents || []; }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

function rows(db) {
  return db.prepare('SELECT profile FROM agents ORDER BY rowid').all().map(row => JSON.parse(row.profile));
}

function list(configPath, legacy) {
  let agents = legacy;
  const file = databasePath(configPath);
  if (fs.existsSync(file)) {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=3000');
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='agents'").get()) agents = rows(db);
    } finally { db.close(); }
  }
  return prompts.applyPromptFiles(path.dirname(configPath), agents ?? readLegacy(configPath));
}

function mutate(configPath, operation) {
  const db = new DatabaseSync(databasePath(configPath));
  try {
    db.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='agents'").get()) {
      db.exec('CREATE TABLE agents (id TEXT PRIMARY KEY, profile TEXT NOT NULL)');
      const insert = db.prepare('INSERT OR IGNORE INTO agents VALUES (?, ?)');
      for (const agent of readLegacy(configPath)) {
        if (prompts.isCustomAgentId(agent?.id)) insert.run(agent.id, JSON.stringify(agent));
      }
    }
    const result = operation(db, path.dirname(configPath));
    db.exec('COMMIT');
    return result;
  } finally { db.close(); } // Closing a failed transaction rolls it back.
}

function save(configPath, input) {
  const agent = normalizeCustomAgent(input);
  return mutate(configPath, (db, dir) => {
    const existing = db.prepare('SELECT profile FROM agents WHERE id=?').get(agent.id);
    if (existing && input.replace_existing !== true) {
      throw new Error(`Agent「${JSON.parse(existing.profile).name}」已存在；修改时请传 replace_existing=true。`);
    }
    const now = Date.now();
    const profile = { ...agent, createdAt: existing && JSON.parse(existing.profile).createdAt || now, updatedAt: now };
    db.prepare('INSERT INTO agents VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET profile=excluded.profile')
      .run(agent.id, JSON.stringify(profile));
    prompts.writePromptFile(dir, agent);
    return { ok: true, ...agent, updated: Boolean(existing) };
  });
}

function updateTools(configPath, id, tools) {
  mutate(configPath, db => {
    const row = db.prepare('SELECT profile FROM agents WHERE id=?').get(id);
    if (!row) throw new Error('智能体不存在或已移除');
    const profile = JSON.parse(row.profile);
    profile.tools = normalizeCustomAgent({ ...profile, tools }).tools;
    profile.updatedAt = Date.now();
    db.prepare('UPDATE agents SET profile=? WHERE id=?').run(JSON.stringify(profile), id);
  });
}

function remove(configPath, id) {
  mutate(configPath, (db, dir) => {
    db.prepare('DELETE FROM agents WHERE id=?').run(id);
    prompts.removePromptFile(dir, id);
  });
}

function replaceAll(configPath, agents) {
  const profiles = agents.map(agent => ({ ...agent, ...normalizeCustomAgent(agent, { tolerantTools: true }) }));
  mutate(configPath, (db, dir) => {
    const previous = rows(db);
    db.exec('DELETE FROM agents');
    const insert = db.prepare('INSERT INTO agents VALUES (?, ?)');
    for (const agent of profiles) insert.run(agent.id, JSON.stringify(agent));
    for (const agent of profiles) prompts.writePromptFile(dir, agent);
    const ids = new Set(profiles.map(agent => agent.id));
    for (const agent of previous) if (!ids.has(agent.id)) prompts.removePromptFile(dir, agent.id);
  });
}

module.exports = { list, save, updateTools, remove, replaceAll };
