'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright');

const root = path.resolve(__dirname, '..');
const pin = 'sess_old_pinned', last = 'sess_last_focused', recent = 'sess_recent_task';

async function fixture(t) {
  const scratch = path.join(root, '.yanagent');
  fs.mkdirSync(scratch, { recursive: true });
  const profile = fs.mkdtempSync(path.join(scratch, 'startup-focus-'));
  const sessions = path.join(profile, 'YanData', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  let app;
  async function close() {
    if (!app) return;
    const child = app.process();
    const stopped = child.exitCode === null ? new Promise(resolve => child.once('exit', resolve)) : Promise.resolve();
    await app.close(); await stopped;
    app = null;
  }
  t.after(async () => {
    await close();
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });
  function seed(id, time, workspace = profile) {
    fs.writeFileSync(path.join(sessions, `${id}.json`), JSON.stringify({
      id, title: id, workspace, pinned: id === pin, createdAt: time, updatedAt: time,
      modelSelection: { modelId: 'fixture' }, messages: [{ role: 'user', content: id, ts: time }]
    }));
  }
  seed(pin, 1000); seed(last, 2000); seed(recent, 3000);
  return { seed, close, profile, sessions, async launch() {
    app = await electron.launch({ executablePath: require('electron'), args: [path.join(root, 'main.js')], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    return page;
  } };
}

async function select(page, id) {
  await page.locator(`#sessionList .session-item[data-id="${id}"]`).first().click();
  await page.waitForFunction(id => document.querySelector(`#sessionList .session-item.active[data-id="${id}"]`), id);
}

async function assertSelected(page, id) {
  assert.deepEqual(await page.evaluate(() => ({
    task: state.currentSession?.id,
    activeRow: document.querySelector('#sessionList .session-item.active')?.dataset.id,
    message: document.querySelector('#messages .user-message-content')?.textContent.trim()
  })), { task: id, activeRow: id, message: id });
}

test('cold launch restores the clicked task ahead of both the pinned and most recently updated task', async t => {
  const f = await fixture(t);
  const page = await f.launch();
  assert.equal(await page.evaluate(() => state.sessions[0].id), pin);
  await select(page, last);
  await f.close();
  await assertSelected(await f.launch(), last);
});

test('deleted last selection falls back to the newest available task, then Blank when none is usable', async t => {
  const f = await fixture(t);
  await select(await f.launch(), last);
  await f.close();
  fs.unlinkSync(path.join(f.sessions, `${last}.json`));
  await assertSelected(await f.launch(), recent);
  await f.close();
  fs.unlinkSync(path.join(f.sessions, `${recent}.json`));
  f.seed(pin, 1000, path.join(f.profile, 'deleted-workspace'));
  const page = await f.launch();
  assert.deepEqual(await page.evaluate(() => [state.currentSession?.workspace, state.currentSession?.messages.length]), ['', 0]);
});

test('a sidebar click while the startup load is in flight wins when the older load finishes', async t => {
  const f = await fixture(t);
  const page = await f.launch();
  await select(page, pin);
  // Re-run renderer initialization with the real IPC and click handler. Hold
  // only the startup load immediately before its asynchronous selection commit.
  await page.addInitScript(target => {
    document.addEventListener('DOMContentLoaded', () => {
      const initialize = window.initializeSessionModel;
      window.initializeSessionModel = async function(session) {
        if (session.id === target && !window.releaseRestore) {
          await new Promise(resolve => { window.releaseRestore = resolve; });
        }
        return initialize(session);
      };
    }, { once: true });
  }, pin);
  await page.reload();
  await page.waitForFunction(() => !!window.releaseRestore);
  await select(page, last);
  await page.evaluate(() => window.releaseRestore());
  await page.waitForFunction(() => window.__YAN_APP_READY__);
  await assertSelected(page, last);
});

test('a missing pinned workspace cannot create Blank over an already selected task', async t => {
  const f = await fixture(t);
  f.seed(pin, 1000, path.join(f.profile, 'deleted-workspace'));
  const page = await f.launch();
  // The sidebar rows already handle clicks during startup reconciliation.
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const reconcile = window.reconcileOpenCodeActiveRuns;
      window.reconcileOpenCodeActiveRuns = async function() {
        await reconcile();
        await new Promise(resolve => { window.finishReconcile = resolve; });
      };
    }, { once: true });
  });
  await page.reload();
  await page.waitForFunction(() => !!window.finishReconcile);
  await select(page, last);
  const count = await page.evaluate(() => state.sessions.length);
  await page.evaluate(() => window.finishReconcile());
  await page.waitForFunction(() => window.__YAN_APP_READY__);
  await assertSelected(page, last);
  assert.equal(await page.evaluate(async () => (await api.listSessions()).length), count);
});
