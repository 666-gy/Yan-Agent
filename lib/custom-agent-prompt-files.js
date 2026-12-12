'use strict';

// Every custom Agent keeps its system prompt in a standalone Markdown file so
// the Agent library can reveal it in Explorer and the user can edit it with any
// editor. config.json remains the fallback copy for Agents that never had a
// file, and loadConfig overlays the file when it exists, making the file the
// source of truth once created.

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');

const CUSTOM_AGENT_ID = /^custom-[a-z0-9][a-z0-9-]{0,55}$/;
const PROMPT_DIRECTORY = 'agent-prompts';

function isCustomAgentId(id) {
  return CUSTOM_AGENT_ID.test(String(id || ''));
}

function promptDirectory(dataDir) {
  return path.join(String(dataDir || ''), PROMPT_DIRECTORY);
}

function promptFilePath(dataDir, id) {
  if (!isCustomAgentId(id)) return '';
  return path.join(promptDirectory(dataDir), `${String(id)}.md`);
}

function normalizePromptText(value) {
  return String(value || '').replace(/\r\n?/g, '\n').trim();
}

function readPromptFile(dataDir, id) {
  const filePath = promptFilePath(dataDir, id);
  if (!filePath) return '';
  try {
    return normalizePromptText(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return '';
  }
}

function writePromptFile(dataDir, agent) {
  const filePath = promptFilePath(dataDir, agent?.id);
  if (!filePath) return '';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${normalizePromptText(agent.systemPrompt)}\n`, 'utf8');
    fs.renameSync(temporary, filePath);
  } finally { fs.rmSync(temporary, { force: true }); }
  return filePath;
}

function ensurePromptFile(dataDir, agent) {
  const filePath = promptFilePath(dataDir, agent?.id);
  if (!filePath) throw new Error('无效的自建智能体 ID');
  if (!fs.existsSync(filePath)) writePromptFile(dataDir, agent);
  return filePath;
}

function applyPromptFiles(dataDir, agents = []) {
  return (Array.isArray(agents) ? agents : []).map(agent => {
    if (!agent || typeof agent !== 'object' || !isCustomAgentId(agent.id)) return agent;
    const prompt = readPromptFile(dataDir, agent.id);
    return prompt ? { ...agent, systemPrompt: prompt } : agent;
  });
}

function syncPromptFiles(dataDir, agents = []) {
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent || typeof agent !== 'object' || !isCustomAgentId(agent.id)) continue;
    try {
      writePromptFile(dataDir, agent);
    } catch (error) {
      console.warn('[custom-agent-prompt] 写入提示词文件失败：', error?.message || error);
    }
  }
}

function removePromptFile(dataDir, id) {
  const filePath = promptFilePath(dataDir, id);
  if (!filePath) return;
  try {
    fs.rmSync(filePath, { force: true });
  } catch (error) {
    console.warn('[custom-agent-prompt] 删除提示词文件失败：', error?.message || error);
  }
}

module.exports = {
  PROMPT_DIRECTORY,
  isCustomAgentId,
  promptDirectory,
  promptFilePath,
  readPromptFile,
  writePromptFile,
  ensurePromptFile,
  applyPromptFiles,
  syncPromptFiles,
  removePromptFile
};
