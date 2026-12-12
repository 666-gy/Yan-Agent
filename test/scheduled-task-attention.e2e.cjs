const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { _electron } = require('playwright');
(async () => {
  const root = process.cwd();
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-scheduled-attention-'));
  let app;
  try {
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: data } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(async () => {
      window.YanStartupHello?.skip?.();
      applyTheme('light');
      showMainPage('scheduled-tasks');
      await refreshScheduledTasks();
      state.sessions = [{ id: 'normal-fixture', title: '普通任务' }, { id: 'scheduled-fixture', title: '提醒我玩游戏', scheduledTaskId: 'clock-fixture' }];
      state.currentSession = null;
      scheduledTasks = [{ id: 'clock-fixture', sessionId: 'scheduled-fixture', title: '提醒我玩游戏', status: 'active', lastRunStatus: 'running' }];
      renderScheduledTaskSidebar();
    });
    assert.equal(await page.locator('.scheduled-task-item.running .session-spinner').count(), 1);
    const colors = await page.evaluate(() => {
      const title = document.querySelector('.scheduled-task-item-title');
      const probe = document.createElement('span'); probe.style.color = 'var(--accent)'; document.body.append(probe);
      const values = [getComputedStyle(title).color, getComputedStyle(probe).color]; probe.remove(); return values;
    });
    assert.equal(colors[0], colors[1]);
    await page.evaluate(() => {
      scheduledTasks[0].lastRunStatus = 'success';
      markTaskCompletionAttention(state.sessions[1], 'success');
      renderScheduledTaskSidebar();
    });
    assert.equal(await page.locator('.scheduled-task-item .session-spinner').count(), 0);
    const row = page.locator('.scheduled-task-item');
    const more = row.locator('.scheduled-task-item-more');
    await page.mouse.move(700, 400);
    assert.equal(await row.evaluate(el => el.classList.contains('is-unread')), true);
    const indicator = () => more.evaluate(el => ({
      dot: getComputedStyle(el, '::after').opacity,
      width: getComputedStyle(el, '::after').width,
      icon: getComputedStyle(el.querySelector('svg')).opacity
    }));
    assert.deepEqual(await indicator(), {dot:'1', width:'6px', icon:'0'});
    await row.hover();
    assert.deepEqual(await indicator(), {dot:'0', width:'6px', icon:'1'});
    assert.equal(await page.evaluate(() => window.YanTaskMenu.isUnread('scheduled-fixture')), true, 'hover must not mark read');
    await page.mouse.move(700, 400);
    await more.focus();
    assert.equal((await indicator()).icon, '1', 'keyboard focus reveals the menu');
    await more.evaluate(el => el.blur());

    assert.equal(await page.locator('[data-nav="tasks"].has-unread').count(), 0);
    assert.equal(await page.locator('[data-nav="scheduled-tasks"].has-unread').count(), 1);
    await page.evaluate(() => { markTaskCompletionAttention(state.sessions[0], 'success'); updateRailUnreadDot(); });
    assert.equal(await page.locator('[data-nav="tasks"].has-unread').count(), 1);
    await page.evaluate(() => {
      const old = { id: 'scheduled-old', scheduledTaskId: 'clock-fixture' };
      const deleted = { id: 'scheduled-deleted', scheduledTaskId: 'deleted-clock' };
      state.sessions.push(old, deleted);
      window.YanTaskMenu.markUnread(old.id);
      window.YanTaskMenu.markUnread(deleted.id);
      updateRailUnreadDot();
    });
    await page.evaluate(() => {
      state.currentSession = state.sessions[1]; scheduledTaskViewOpen = true;
      document.querySelector('#pageScheduledTasks').classList.add('hidden');
      document.querySelector('#pageChat').classList.remove('hidden');
    });
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
    await page.waitForFunction(() => document.hasFocus());
    await page.evaluate(() => { markVisibleTaskRead(); markTaskCompletionAttention(state.sessions[1], 'success'); updateRailUnreadDot(); });
    assert.equal(await page.locator('[data-nav="scheduled-tasks"].has-unread').count(), 0);
    assert.equal(await page.locator('.scheduled-task-item.is-unread').count(), 0);
    assert.equal(await page.locator('[data-nav="tasks"].has-unread').count(), 1);
    // A later occurrence still raises the dot, and deleting the schedule
    // clears its badge without pretending the historical chat was read.
    await page.evaluate(() => {
      scheduledTasks[0].sessionId = 'scheduled-old';
      renderScheduledTaskSidebar();
    });
    assert.equal(await page.locator('[data-nav="scheduled-tasks"].has-unread').count(), 1);
    await page.evaluate(() => { scheduledTasks = []; renderScheduledTaskSidebar(); });
    assert.equal(await page.locator('[data-nav="scheduled-tasks"].has-unread').count(), 0);
    assert.equal(await page.evaluate(() => window.YanTaskMenu.isUnread('scheduled-old')), true);
    await page.evaluate(() => {
      scheduledTasks = [{ id: 'clock-fixture', sessionId: 'scheduled-fixture', title: '提醒我玩游戏', status: 'active', lastRunStatus: 'success' }];
      renderScheduledTaskSidebar();
    });
    await page.evaluate(() => {
      scheduledTaskViewOpen = false;
      state.activeRuns.set('scheduled-fixture', { runCtx: { shouldAbort: false } });
      renderSessionList();
    });
    assert.equal(await page.locator('.scheduled-task-item.running .session-spinner').count(), 1);
    await page.evaluate(() => { state.activeRuns.delete('scheduled-fixture'); renderSessionList(); });
    assert.equal(await page.locator('.scheduled-task-item.running').count(), 0);
    console.log('PASS: separate rail dots, focused scheduled completion stays read, scheduled and manual run emphasis clears on completion');
  } finally {
    await app?.close();
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
