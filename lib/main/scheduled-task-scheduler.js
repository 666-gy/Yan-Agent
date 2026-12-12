'use strict';

const PREFIX = 'Yan scheduled task ';
const ACTION = 'return { state: now }';

function scheduleOf(task) {
  // Older JSON records can contain numeric strings or omit clock fields.
  const integer = (value, max, fallback) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0 && n <= max ? n : fallback;
  };
  const minute = integer(task.minute, 59, 0), hour = integer(task.hour, 23, 9);
  const day = task.frequency === 'weekly' ? integer(task.weekday, 6, 1) : '*';
  return { hour, minute, day, cron: [minute, hour, '*', '*', day].join(' ') };
}

function createScheduledTaskScheduler({ operations, store, getMainWindow, isRendererReady,
  now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, logger = console }) {
  let startedAt, timer, pending, dirty = false, sessionID;
  const delivered = new Map();

  function deliver(row, task, schedule) {
    if (row.lastOutcome !== 'fired' || !row.runCount || task.status !== 'active') return;
    // OC marks a run delayed by a minute or more "late". Its fired timestamp
    // is the actual admission time, so round back to the minute of the cron slot.
    const slot = Math.floor(row.lastRunAt / 60000) * 60000;
    const date = new Date(slot);
    if (slot < startedAt || slot > now() || now() - slot > 60000 || delivered.get(task.id) === slot
      || date.getHours() !== schedule.hour || date.getMinutes() !== schedule.minute
      || (schedule.day !== '*' && date.getDay() !== schedule.day)
      || (task.lastRunAt && new Date(task.lastRunAt).toDateString() === date.toDateString())) return;
    const win = getMainWindow();
    if (!win || win.isDestroyed?.() || !isRendererReady()) return;
    win.webContents.send('scheduled-task:run', { task, scheduledAt: slot });
    delivered.set(task.id, slot);
  }

  async function reconcile() {
    if (!store.list().length && !operations.hasDatabase()) return;
    const client = await operations.client();
    const api = client.experimental.automation;
    const rows = await api.list({ directory: operations.directory });
    if (startedAt === undefined) return;
    const tasks = new Map(store.list().map(task => [task.id, task]));
    for (const id of delivered.keys()) if (!tasks.has(id)) delivered.delete(id);
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const matches = new Map();
    for (const row of rows) {
      if (!row.name.startsWith(PREFIX)) continue;
      const id = row.name.slice(PREFIX.length);
      const task = tasks.get(id);
      if (task && row.trigger.type === 'cron' && row.trigger.cron === scheduleOf(task).cron
        && row.tz === zone && row.action.type === 'code' && row.action.code === ACTION && !matches.has(id)) {
        matches.set(id, row);
      } else {
        await api.delete({ automationID: row.id });
      }
    }

    let nextDue = Infinity;
    for (const [id, task] of tasks) {
      if (startedAt === undefined || dirty) return;
      let row = matches.get(id);
      const schedule = scheduleOf(task);
      if (!row) {
        if (!sessionID) {
          const title = 'Yan desktop scheduler';
          const page = await client.session.list({ directory: operations.directory, search: title, limit: 1 });
          sessionID = page.data.find(session => session.title === title)?.id || (await client.session.create({
            location: { directory: operations.directory }, title,
            permissions: [{ action: '*', resource: '*', effect: 'deny' }, { action: 'execute', resource: '*', effect: 'allow' }]
          })).id;
        }
        row = await api.create({ name: PREFIX + id, sessionID, trigger: { type: 'cron', cron: schedule.cron, tz: zone },
          action: { type: 'code', code: ACTION } });
      }
      if (row.status !== task.status) {
        if (row.lastRunAt) delivered.set(id, Math.floor(row.lastRunAt / 60000) * 60000);
        row = await api[task.status === 'paused' ? 'pause' : 'resume']({ automationID: row.id });
      }
      if (startedAt === undefined || dirty) return;
      if (row.status === 'active') {
        deliver(row, task, schedule);
        if (Number.isFinite(row.nextDueAt)) nextDue = Math.min(nextDue, row.nextDueAt);
      }
    }
    // Poll the committed OC run. Waking up at nextDueAt alone never starts a task.
    if (Number.isFinite(nextDue)) return Math.max(500, Math.min(30000, nextDue - now() + 250));
  }

  function refresh() {
    if (startedAt === undefined) return;
    clearTimer(timer);
    dirty = true;
    if (pending) return pending;
    pending = (async () => {
      let wait;
      do {
        dirty = false;
        try { wait = await reconcile(); }
        catch (error) {
          sessionID = undefined;
          logger.warn?.('[scheduled-tasks] OC sync failed:', error.message);
          wait = 5000;
        }
      } while (dirty && startedAt !== undefined);
      if (wait !== undefined && startedAt !== undefined) {
        timer = setTimer(refresh, wait);
        timer?.unref?.();
      }
    })().finally(() => { pending = undefined; if (dirty && startedAt !== undefined) refresh(); });
    return pending;
  }

  return {
    start() {
      if (startedAt !== undefined) return pending;
      startedAt = now();
      return refresh();
    },
    stop() { startedAt = undefined; clearTimer(timer); },
    refresh
  };
}

module.exports = { createScheduledTaskScheduler };
