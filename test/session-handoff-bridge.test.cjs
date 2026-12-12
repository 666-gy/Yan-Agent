'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const test = require('node:test');
const { createSessionStore } = require('../lib/session-store');
const { registerBridges } = require('../lib/main/bridges');
const { stateCell } = require('../lib/main/context');

function cell(value) {
  return stateCell(() => value, next => { value = next; });
}

test('session MCP reaches approval, creates/reuses a task and reads bound context through the real store', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-handoff-bridge-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionsDir = path.join(root, 'sessions');
  const sourceWorkspace = path.join(root, 'source');
  const targetWorkspace = path.join(root, 'target');
  for (const directory of [sessionsDir, sourceWorkspace, targetWorkspace]) fs.mkdirSync(directory);
  const store = createSessionStore({
    sessionsDir, ensureDirs() {}, mainWindow: cell(null),
    yanagent: { migrateMemoryToWorkspace() {}, ensureYanagent() {} },
    activeRuns: new Map(), runAdmissions: new Map()
  });
  const source = await store.createFreshSessionRecord({ workspace: sourceWorkspace, title: 'Source task' });
  source.messages = [{ role: 'user', content: 'Keep the source context marker.' }];
  await store.saveSession(source);
  const pending = new Map();
  const events = [];
  let approved = false;
  const window = {
    isDestroyed: () => false,
    isMinimized: () => false, isVisible: () => true, getContentBounds: () => ({ width: 800, height: 600 }),
    webContents: {
      executeJavaScript: async () => ({ ok: true, rect: { left: 10, top: 12, right: 210, bottom: 112 } }),
      getZoomFactor: () => 1,
      capturePage: async rect => {
        assert.deepEqual(rect, { x: 10, y: 12, width: 200, height: 100 });
        return { isEmpty: () => false, toJPEG: () => Buffer.from('extension panel frame') };
      },
      send(channel, detail) {
      events.push({ channel, detail });
      if (channel === 'session:agent-command') {
        const entry = pending.get(detail.requestId);
        clearTimeout(entry.timer);
        pending.delete(detail.requestId);
        entry.resolve({ approved });
      }
    } }
  };
  const runs = new Map([['run-source', { yanSessionId: source.id }]]);
  const bridges = registerBridges({ app: new EventEmitter() }, {
    sessionStore: store, browserHelpers: {},
    resourceLocks: { withLock: (_key, _mode, _options, run) => run() },
    configStore: { loadConfig: () => ({}) },
    modelState: { normalizeAgentModelSelection: () => ({ capabilities: { imageInput: true } }) },
    getMainWindow: () => window, isMainRendererReady: () => true,
    openCodeActiveRuns: runs, sessionAgentToolClaims: new Map(),
    sessionAgentBridgePending: pending, sessionAgentBridgeToken: 'handoff-test-token',
    SESSION_AGENT_ACTIONS: new Set(['create_handoff', 'new_session', 'read_source_context']),
    OPEN_CODE_SESSION_TOOL_ACTIONS: { yan_session_read_source_context: 'read_source_context', yan_session_new_session: 'new_session' },
    SESSION_AGENT_BRIDGE_MAX_BYTES: 65536,
    sessionBridgeServer: cell(null), sessionBridgePort: cell(0)
  });
  const bridge = await bridges.startSessionAgentBridge();
  t.after(() => bridges.stopSessionAgentBridge());
  const child = spawn(process.execPath, [path.join(__dirname, '../lib/yan-session-mcp.js')], {
    env: { ...process.env, YAN_V2_CLIENT: 'fixture', YAN_SESSION_BRIDGE_PORT: String(bridge.port), YAN_SESSION_BRIDGE_TOKEN: bridge.token },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const lines = readline.createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.kill(); });
  let id = 0;
  function rpc(method, params) {
    return new Promise((resolve, reject) => {
      const requestId = ++id;
      const timer = setTimeout(() => { lines.off('line', onLine); reject(new Error('MCP call timed out')); }, 5000);
      function onLine(line) {
        const message = JSON.parse(line);
        if (message.id !== requestId) return;
        clearTimeout(timer);
        lines.off('line', onLine);
        resolve(message.result);
      }
      lines.on('line', onLine);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n');
    });
  }
  const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).structuredContent;
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const catalog = (await rpc('tools/list', {})).tools;
  assert.ok(catalog.some(tool => tool.name === 'create_handoff'));
  assert.ok(catalog.every(tool => Object.hasOwn(tool.inputSchema.properties, 'task_id')));
  bridges.trackSessionAgentToolClaim('run-source', { type: 'session.next.tool.called',
    data: { callID: 'ext-call', tool: 'yan_session_launch_ui_extension', input: { id: 'demo' } } });
  const launch = await rpc('tools/call', { name: 'launch_ui_extension', arguments: { id: 'demo', task_id: 'run-source' } });
  assert.equal(launch.isError, false, JSON.stringify(launch.structuredContent));
  assert.deepEqual(launch.content[1], { type: 'image', mimeType: 'image/jpeg', data: Buffer.from('extension panel frame').toString('base64') });
  const args = { target_path: targetWorkspace, reason: 'Continue in target workspace' };
  const denied = await call('create_handoff', args);
  assert.equal(denied.code, 'SESSION_HANDOFF_DENIED', JSON.stringify(denied));
  assert.equal(events.filter(event => event.channel === 'session:agent-command').length, 1);
  assert.equal((await store.listSessionSummaries()).length, 1);
  approved = true;
  const created = await call('create_handoff', args);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.created, true);
  const target = await store.readSessionRecord(created.targetSessionId);
  assert.equal(target.parentSessionId, source.id);
  assert.equal(target.workspace, targetWorkspace);
  assert.ok(events.some(event => event.channel === 'session:agent-handoff-ready'));
  const reused = await call('create_handoff', args);
  assert.equal(reused.reused, true);
  assert.equal(reused.targetSessionId, target.id);
  const fresh = await call('new_session', { reason: 'Open a fresh task in the same workspace' });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.created, true);
  assert.notEqual(fresh.targetSessionId, target.id);
  assert.equal((await store.readSessionRecord(fresh.targetSessionId)).workspace, sourceWorkspace);
  runs.set('run-source', { yanSessionId: target.id });
  const context = await call('read_source_context', { start: 0, limit: 10 });
  assert.equal(context.ok, true);
  assert.equal(context.messages[0].content, source.messages[0].content);
  const approvalsBefore = events.filter(event => event.channel === 'session:agent-command').length;
  assert.equal((await call('create_handoff', args)).code, 'WORKSPACE_TARGET_SAME');
  assert.equal((await call('create_handoff', { ...args, target_path: path.join(root, 'missing') })).ok, false);
  assert.equal(events.filter(event => event.channel === 'session:agent-command').length, approvalsBefore);

  // The event stream and the MCP request can arrive in opposite orders,
  // including the same call id and user arguments from two desktop tasks.
  runs.set('run-other', { yanSessionId: source.id });
  const called = { type: 'session.next.tool.called', data: {
    callID: 'shared-id', tool: 'yan_session_read_source_context', input: { start: 0, limit: 10 }
  } };
  for (const owner of ['run-other', 'run-source']) bridges.trackSessionAgentToolClaim(owner, called);
  assert.equal(bridges.resolveAuthoritativeSessionRun('read_source_context', {}).code, 'SESSION_RUN_CONTEXT_AMBIGUOUS');
  const own = await call('read_source_context', { task_id: 'run-source', start: 0, limit: 10 });
  assert.equal(own.messages[0].content, source.messages[0].content);
  assert.equal((await call('read_source_context', { task_id: 'run-other', start: 0, limit: 10 })).ok, false);
  runs.delete('run-other');
  assert.equal((await call('read_source_context', { task_id: 'run-other' })).code, 'SESSION_RUN_NOT_ACTIVE');

  const blank = await store.createFreshSessionRecord({ workspace: '', title: 'Blank task' });
  blank.messages = [{ role: 'user', content: 'blank marker' }];
  await store.saveSession(blank);
  runs.set('run-source', { yanSessionId: blank.id });
  const blankNew = await call('new_session', {});
  assert.equal(blankNew.ok, true, JSON.stringify(blankNew));
  assert.equal(blankNew.created, true);
  assert.equal(blankNew.workspace, '');
  const blankRecord = await store.readSessionRecord(blankNew.targetSessionId);
  assert.equal(blankRecord.parentSessionId, blank.id);
  assert.equal(blankRecord.messages[0].handoffOrigin.from, 'Yan');
});
