'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  createHandoffPackage,
  findLatestWorkspaceSession,
  normalizeAbsoluteWorkspacePath,
  sameWorkspace
} = require('../lib/session-handoff');
const { createSessionStore } = require('../lib/session-store');
const { stateCell } = require('../lib/main/context');
const { sessionPermissionForRun } = require('../lib/kernel-policy');

function cell(value) {
  return stateCell(() => value, next => { value = next; });
}

test('requires an absolute target workspace before normalization', () => {
  assert.equal(normalizeAbsoluteWorkspacePath('Desktop\\2'), '');
  assert.equal(normalizeAbsoluteWorkspacePath(''), '');
  const absolute = path.resolve('test-target-workspace');
  assert.equal(normalizeAbsoluteWorkspacePath(absolute), absolute);
});



test('reuses the most recently updated task in the target workspace', () => {
  const sourceWorkspace = path.resolve('workspace-one');
  const targetWorkspace = path.resolve('workspace-two');
  const sessions = [
    { id: 'source', workspace: sourceWorkspace, updatedAt: 500, createdAt: 100 },
    { id: 'target-old-pinned', workspace: targetWorkspace, updatedAt: 200, createdAt: 100, pinned: true },
    { id: 'target-latest', workspace: targetWorkspace, updatedAt: 400, createdAt: 200 },
    { id: 'target-excluded', workspace: targetWorkspace, updatedAt: 900, createdAt: 300 }
  ];

  const selected = findLatestWorkspaceSession(sessions, targetWorkspace, {
    excludeSessionIds: ['target-excluded']
  });
  assert.equal(selected?.id, 'target-latest');
  assert.equal(findLatestWorkspaceSession(sessions, path.resolve('workspace-missing')), null);
});

test('blank tasks can open a new session and hand context to a real workspace', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-new-session-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const targetWorkspace = path.join(root, 'target');
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
  fs.mkdirSync(targetWorkspace, { recursive: true });
  const store = createSessionStore({
    sessionsDir: path.join(root, 'sessions'), ensureDirs() {}, mainWindow: cell(null),
    yanagent: { migrateMemoryToWorkspace() {}, ensureYanagent() {} },
    activeRuns: new Map(), runAdmissions: new Map()
  });
  const blank = await store.createFreshSessionRecord({ workspace: '', title: '空白任务' });
  blank.messages = [{ role: 'user', content: 'blank marker' }];
  await store.saveSession(blank);

  const first = await store.createNewSessionFrom(blank.id, '');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.session.workspace, '');
  assert.equal(first.session.parentSessionId, blank.id);
  assert.equal(first.session.handoff?.autoStart, true);
  assert.equal(first.session.messages.length, 1);
  const notice = first.session.messages[0];
  assert.equal(notice.role, 'user');
  assert.equal(notice.handoffOrigin.from, 'Yan');
  assert.equal(notice.handoffOrigin.sourceSessionId, blank.id);
  assert.equal(notice.intentId, first.session.handoff.autoIntentId);
  assert.match(notice.content, /请简短确认已接续/);
  // Reading a fresh handoff task must not synthesize an interrupted reply
  // before the renderer gets its one automatic turn.
  const pendingRead = await store.readSessionRecord(first.session.id);
  assert.equal(pendingRead.messages.length, 1);
  assert.equal(pendingRead.messages[0].handoffOrigin.from, 'Yan');
  // Once the turn has been started, a crash before its reply still gets the
  // normal interrupted-turn recovery.
  first.session.handoff.autoStartedAt = Date.now();
  await store.saveSession(first.session);
  const coldStore = createSessionStore({
    sessionsDir: path.join(root, 'sessions'), ensureDirs() {}, mainWindow: cell(null),
    yanagent: { migrateMemoryToWorkspace() {}, ensureYanagent() {} },
    activeRuns: new Map(), runAdmissions: new Map()
  });
  const recoveredRead = await coldStore.readSessionRecord(first.session.id);
  assert.equal(recoveredRead.messages.length, 2);
  assert.equal(recoveredRead.messages[1].yanSynthetic, true);

  const second = await store.createNewSessionFrom(blank.id, '');
  assert.equal(second.ok, true);
  assert.notEqual(second.session.id, first.session.id, 'new_session must never reuse an existing task');

  const cross = await store.resolveWorkspaceSessionForHandoff(blank.id, targetWorkspace);
  assert.equal(cross.ok, true, JSON.stringify(cross));
  assert.equal(cross.reused, false);
  assert.equal(cross.session.workspace, targetWorkspace);
  assert.equal(cross.session.messages[0].handoffOrigin.sourceSessionId, blank.id);
});

test('same-workspace new_session starts a fresh task instead of reusing', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-new-session-same-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  const store = createSessionStore({
    sessionsDir: path.join(root, 'sessions'), ensureDirs() {}, mainWindow: cell(null),
    yanagent: { migrateMemoryToWorkspace() {}, ensureYanagent() {} },
    activeRuns: new Map(), runAdmissions: new Map()
  });
  const source = await store.createFreshSessionRecord({ workspace, title: '工作区任务' });
  source.messages = [{ role: 'user', content: 'same workspace marker' }];
  await store.saveSession(source);
  const created = await store.createNewSessionFrom(source.id, workspace);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.session.workspace, workspace);
  assert.equal(created.session.messages[0].handoffOrigin.sourceTitle, '工作区任务');
  assert.equal((await store.listSessionSummaries()).length, 2);
});

test('Yan Session MCP advertises the handoff and bounded source tools', () => {
  const input = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } }
    }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    ''
  ].join('\n');
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'lib', 'yan-session-mcp.js')], {
    input,
    encoding: 'utf8',
    timeout: 10_000
  });

  assert.equal(result.status, 0, result.stderr);
  const responses = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses[0].result.serverInfo.name, 'Yan Session');
  assert.deepEqual(responses[1].result.tools.map(tool => tool.name), [
    'fire_confetti', 'nested_sessions', 'intelligent_ui_creator', 'list_external_sessions', 'read_external_session',
    'external_agents_status', 'delegate_external_task', 'wait_external_tasks', 'read_external_task_result', 'list_external_tasks',
    'create_handoff',
    'new_session',
    'read_source_context'
  ]);
  assert.deepEqual(responses[1].result.tools.find(tool => tool.name === 'create_handoff').inputSchema.required, ['target_path', 'reason']);
});

test('Yan Session tools stay callable with or without a user workspace', () => {
  const server = {
    id: 'yan_session',
    runtime: 'yan-session',
    enabled: true,
    command: process.execPath
  };
  for (const hasUserWorkspace of [false, true]) {
    const rules = sessionPermissionForRun({
      hasUserWorkspace,
      accessMode: 'request',
      mcpServers: [server]
    });
    assert.ok(rules.some(rule => (
      rule.permission === 'yan_session_*'
      && rule.pattern === '*'
      && rule.action === 'allow'
    )));
  }
});
