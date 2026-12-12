'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const prompts = require('../lib/custom-agent-prompt-files');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yan-agent-prompt-'));
}

test('writes one Markdown file per custom agent and normalizes line endings', () => {
  const dataDir = tempDir();
  try {
    const file = prompts.writePromptFile(dataDir, { id: 'custom-writer', systemPrompt: '# 标题\r\n\r\n正文' });
    assert.equal(file, prompts.promptFilePath(dataDir, 'custom-writer'));
    assert.equal(fs.readFileSync(file, 'utf8'), '# 标题\n\n正文\n');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('loads the prompt file over the stored config copy', () => {
  const dataDir = tempDir();
  try {
    fs.mkdirSync(prompts.promptDirectory(dataDir), { recursive: true });
    fs.writeFileSync(prompts.promptFilePath(dataDir, 'custom-edited'), '手动修改后的提示词\n', 'utf8');
    const agents = prompts.applyPromptFiles(dataDir, [
      { id: 'custom-edited', systemPrompt: '旧提示词' },
      { id: 'custom-missing', systemPrompt: '配置里的提示词' },
      { id: 'standard', systemPrompt: '内置模式' }
    ]);
    assert.equal(agents[0].systemPrompt, '手动修改后的提示词');
    assert.equal(agents[1].systemPrompt, '配置里的提示词');
    assert.equal(agents[2].systemPrompt, '内置模式');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ensurePromptFile creates the file only when it is missing', () => {
  const dataDir = tempDir();
  try {
    const agent = { id: 'custom-ensure', systemPrompt: '初始提示词' };
    const file = prompts.ensurePromptFile(dataDir, agent);
    assert.equal(fs.readFileSync(file, 'utf8'), '初始提示词\n');
    fs.writeFileSync(file, '用户改写\n', 'utf8');
    prompts.ensurePromptFile(dataDir, agent);
    assert.equal(fs.readFileSync(file, 'utf8'), '用户改写\n');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('sync and remove cover every agent while ignoring invalid ids', () => {
  const dataDir = tempDir();
  try {
    prompts.syncPromptFiles(dataDir, [
      { id: 'custom-one', systemPrompt: '一' },
      { id: 'custom-two', systemPrompt: '二' },
      { id: 'standard', systemPrompt: '内置' }
    ]);
    assert.equal(fs.readFileSync(prompts.promptFilePath(dataDir, 'custom-one'), 'utf8'), '一\n');
    assert.equal(fs.readFileSync(prompts.promptFilePath(dataDir, 'custom-two'), 'utf8'), '二\n');
    assert.equal(prompts.promptFilePath(dataDir, 'standard'), '');
    prompts.removePromptFile(dataDir, 'custom-one');
    assert.equal(fs.existsSync(prompts.promptFilePath(dataDir, 'custom-one')), false);
    assert.equal(fs.existsSync(prompts.promptFilePath(dataDir, 'custom-two')), true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
