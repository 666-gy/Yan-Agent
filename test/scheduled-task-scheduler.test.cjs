'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { createScheduledTaskScheduler } = require('../lib/main/scheduled-task-scheduler');
const { createScheduledTasksStore } = require('../lib/scheduled-tasks-store');
const { createDesktopOperations } = require('../lib/kernel-v2/desktop-operations');

test('imports desktop tasks, edits the native cron, persists pause and fires once through the desktop channel', { timeout: 100000 }, async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-oc-scheduler-'));
  const options = { appRoot: path.resolve(__dirname, '..'), dataDir };
  const file = path.join(dataDir, 'scheduled-tasks.json');
  let operations, scheduler, store;
  const sent = [], errors = [];
  function boot() {
    operations = createDesktopOperations(options);
    store = createScheduledTasksStore({ file });
    scheduler = createScheduledTaskScheduler({ operations, store, isRendererReady: () => true,
      getMainWindow: () => ({ webContents: { send: (...args) => sent.push(args) } }),
      logger: { warn: (...args) => errors.push(args.join(' ')) } });
  }
  async function rows() {
    assert.deepEqual(errors, []);
    return (await operations.client()).experimental.automation.list({ directory: operations.directory });
  }
  try {
    boot();
    const task = store.create({ description: 'Existing weekly task', frequency: 'weekly', weekday: 0, hour: 8, minute: 11,
      status: 'paused', newTaskEachRun: false, sessionId: 'existing', effort: 'high', modelSelection: { modelId: 'fixture' } });
    await scheduler.start();
    let [original] = await rows();
    assert.equal(original.trigger.cron, '11 8 * * 0');
    assert.equal(original.status, 'paused');
    scheduler.stop(); await operations.close(); boot();
    await scheduler.start();
    assert.deepEqual((await rows()).map(r => r.id), [original.id]);
    store.update(task.id, { status: 'active' });
    await scheduler.refresh();
    assert.equal((await rows())[0].status, 'active');
    const next = new Date(Math.ceil((Date.now() + 3000) / 60000) * 60000);
    store.update(task.id, { frequency: 'daily', hour: next.getHours(), minute: next.getMinutes() });
    await Promise.all([scheduler.refresh(), scheduler.refresh()]);
    const [edited] = await rows();
    assert.ok(edited.id !== original.id);
    assert.equal(edited.nextDueAt, next.getTime());
    assert.equal((await rows()).length, 1);
    while (!sent.length && Date.now() < next.getTime() + 35000) await delay(150);
    await scheduler.refresh();
    const [receipt] = await rows();
    assert.equal(receipt.runCount, 1, JSON.stringify(receipt));
    assert.equal(sent.length, 1);
    assert.equal(sent[0][0], 'scheduled-task:run');
    assert.equal(sent[0][1].scheduledAt, next.getTime());
    assert.deepEqual(sent[0][1].task, store.get(task.id));
    scheduler.stop(); await operations.close(); boot();
    await scheduler.start();
    assert.equal(sent.length, 1, 'restarting after the slot must not replay it');
    store.remove(task.id); await scheduler.refresh();
    assert.deepEqual(await rows(), []);
  } finally {
    scheduler?.stop(); await operations?.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('delivery requires an on-time OC receipt for an active, ready and not already run task', async () => {
  const slot = new Date(2026, 10, 2, 8, 11).getTime();
  const task = { id: 'sched_1', hour: 8, minute: 11, frequency: 'daily', status: 'active' };
  const row = { name: 'Yan scheduled task sched_1', action: { type: 'code', code: 'return { state: now }' },
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, trigger: { type: 'cron', cron: '11 8 * * *' }, status: 'active', runCount: 0 };
  let clock = slot - 5000, ready = true, sent = 0;
  const api = { list: async () => [row] };
  const scheduler = createScheduledTaskScheduler({ store: { list: () => [task] },
    operations: { client: async () => ({ experimental: { automation: api } }) },
    isRendererReady: () => ready, getMainWindow: () => ({ webContents: { send() { sent++; } } }),
    setTimer: () => 1, clearTimer: () => {}, now: () => clock });
  await scheduler.start(); clock = slot + 500;
  await scheduler.refresh(); assert.equal(sent, 0);
  Object.assign(row, { runCount: 1, lastRunAt: clock, lastOutcome: 'late' });
  await scheduler.refresh(); assert.equal(sent, 0);
  row.lastOutcome = 'fired'; ready = false;
  await scheduler.refresh(); assert.equal(sent, 0);
  ready = true; task.lastRunAt = slot - 1000;
  await scheduler.refresh(); assert.equal(sent, 0);
  task.lastRunAt = 0; task.status = row.status = 'paused';
  await scheduler.refresh(); assert.equal(sent, 0);
  task.status = row.status = 'active'; clock = slot + 60001;
  await scheduler.refresh(); assert.equal(sent, 0);
  scheduler.stop();
});
