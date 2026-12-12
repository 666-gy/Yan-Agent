'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');
const { createScheduledTasksStore } = require('../lib/scheduled-tasks-store');
const { createScheduledTaskBridge } = require('../lib/main/scheduled-task-bridge');

function startMcp(t, port, token) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'lib', 'yan-schedule-mcp.js')], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      YAN_SCHEDULE_BRIDGE_PORT: String(port),
      YAN_SCHEDULE_BRIDGE_TOKEN: token
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => child.kill());
  let buffered = '';
  const pending = new Map();
  let nextId = 0;
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffered += chunk;
    while (true) {
      const newline = buffered.indexOf('\n');
      if (newline < 0) break;
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const resolver = pending.get(message.id);
      if (resolver) {
        pending.delete(message.id);
        resolver(message);
      }
    }
  });
  child.stderr.on('data', () => { /* surface through hangs, not noise */ });
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`scheduled-task MCP timed out on ${method}`));
      }
    }, 15000).unref?.();
  });
  return { child, request };
}

async function callTool(request, name, args) {
  const response = await request('tools/call', { name, arguments: args });
  assert.equal(response.error, undefined, `${name} must not return a protocol error`);
  return {
    isError: response.result?.isError === true,
    structured: response.result?.structuredContent
  };
}

test('agent-facing scheduled-task tool creates a real Yan task with configurable defaults', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-schedule-mcp-'));
  const store = createScheduledTasksStore({ file: path.join(root, 'scheduled-tasks.json') });
  let changes = 0;
  const bridge = createScheduledTaskBridge({
    store,
    token: 'scheduled-task-test-token',
    onChange: () => { changes += 1; }
  });
  await bridge.start();
  t.after(() => {
    bridge.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const mcp = startMcp(t, bridge.getPort(), 'scheduled-task-test-token');
  const initialized = await mcp.request('initialize', { protocolVersion: '2025-03-26' });
  assert.equal(initialized.result.serverInfo.name, 'Yan Scheduled Tasks');

  const tools = await mcp.request('tools/list', {});
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['create_task']);

  const created = await callTool(mcp.request, 'create_task', {
    description: '提醒我喝水',
    frequency: 'daily',
    hour: 9,
    minute: 0
  });
  assert.equal(created.isError, false);
  assert.equal(created.structured.ok, true);
  assert.equal(created.structured.schedule, '每日 09:00');
  assert.match(created.structured.summary, /定时任务/);
  const task = created.structured.task;
  assert.equal(task.description, '提醒我喝水');
  assert.equal(task.workspace, '', 'agent-created tasks default to a blank workspace');
  assert.equal(task.modelSelection.modelId, '', 'the model stays unpinned for later configuration');
  assert.equal(task.effort, 'medium');
  assert.equal(task.frequency, 'daily');
  assert.equal(task.hour, 9);
  assert.equal(task.minute, 0);
  assert.equal(task.newTaskEachRun, true);
  assert.equal(task.status, 'active');
  assert.equal(store.list().length, 1);
  assert.equal(changes, 1, 'the scheduler must be notified after creation');

  const defaults = await callTool(mcp.request, 'create_task', { description: '整理今天的待办' });
  assert.equal(defaults.isError, false);
  assert.equal(defaults.structured.task.frequency, 'daily');
  assert.equal(defaults.structured.task.hour, 9);
  assert.equal(defaults.structured.task.minute, 0);
  assert.equal(defaults.structured.schedule, '每日 09:00');

  const weekly = await callTool(mcp.request, 'create_task', {
    description: '每周复盘',
    frequency: 'weekly',
    weekday: 5,
    hour: 18,
    minute: 30
  });
  assert.equal(weekly.isError, false);
  assert.equal(weekly.structured.schedule, '每周五 18:30');
  assert.equal(store.list().length, 3);

  const invalid = await callTool(mcp.request, 'create_task', { description: '   ' });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.structured.ok, false);
  assert.equal(store.list().length, 3, 'invalid input must not create a task');
});

test('scheduled-task capability is allow-listed, deferred and available in daily mode', () => {
  const { permissionForRun } = require('../lib/kernel-policy/config');
  const { capabilities, deferredServers, toolNames } = require('../lib/kernel-v2/mcp-capabilities');
  const server = {
    id: 'yan_schedule',
    runtime: 'yan-schedule',
    type: 'local',
    command: [process.execPath, path.join(__dirname, '..', 'lib', 'yan-schedule-mcp.js')],
    enabled: true
  };

  assert.ok(capabilities.yan_schedule);
  assert.ok(toolNames('yan_schedule').includes('yan_schedule_create_task'));
  assert.deepEqual(Object.keys(deferredServers({ mcp: { servers: { yan_schedule: server } } })), ['yan_schedule']);
  assert.equal(permissionForRun({ mcpServers: [server] })['yan_schedule_*'], 'allow');

  const daily = require('../lib/daily-agent');
  assert.equal(daily.toolAllowed('yan_schedule_create_task'), true);
  assert.equal(
    daily.permissions({ permissions: {} }).find(rule => rule.action === 'yan_schedule_create_task')?.effect,
    'allow'
  );

  const { combineSystem } = require('../lib/kernel-policy/prompts');
  const available = combineSystem({
    availableMcpServers: [{ id: 'yan_schedule', name: 'Yan Scheduled Tasks', description: 'Create scheduled tasks.' }],
    runId: 'prompt-test',
    prompt: '创建一个每天 9 点提醒我喝水的定时任务'
  });
  assert.match(available, /yan_schedule_create_task/);
  assert.match(available, /Do not create a Yan scheduled task with shell\/PowerShell/);
  assert.doesNotMatch(
    combineSystem({ availableMcpServers: [], runId: 'prompt-test' }),
    /yan_schedule_create_task/
  );
});
