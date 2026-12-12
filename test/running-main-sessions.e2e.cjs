'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(root, '.yanagent', 'evidence'), { recursive: true });
  const temp = fs.mkdtempSync(path.join(root, '.yanagent', 'running-main-'));
  let app;
  try {
    const data = path.join(temp, 'YanData');
    fs.mkdirSync(path.join(data, 'sessions'), { recursive: true });
    const sessions = [
      { id: 'sess_run_a', title: '检查构建流水线', updatedAt: 30 },
      { id: 'sess_run_b', title: '整理发布说明', updatedAt: 20 },
      { id: 'sess_idle', title: '未运行的主会话', updatedAt: 10 },
      { id: 'sess_run_child', title: '子会话不应出现', updatedAt: 40, nested: { parentId: 'sess_run_a', groupId: 'g1' } }
    ];
    for (const session of sessions) {
      fs.writeFileSync(path.join(data, 'sessions', `${session.id}.json`), JSON.stringify({
        ...session, workspace: temp, createdAt: 1, messages: [{ role: 'user', content: session.title, ts: 1 }]
      }));
    }
    const env = { ...process.env, YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(async () => { window.YanStartupHello?.skip(); await loadSession('sess_run_a'); });

    // Two main sessions and one nested child are running; the child must not
    // inflate the title-bar count or appear in the jump list.
    await page.evaluate(() => {
      for (const id of ['sess_run_a', 'sess_run_b', 'sess_run_child']) {
        state.activeRuns.set(id, { sessionRef: state.sessions.find(s => s.id === id), runCtx: { shouldAbort: false }, assistantEl: null });
      }
      renderSessionList();
    });

    const pill = page.locator('#runningMainSessionsPill');
    const dialog = page.locator('#runningMainSessionsDialog');
    await pill.waitFor({ state: 'visible' });
    assert.equal(await pill.locator('.running-main-sessions-label').textContent(), '2个主会话正在进行中');
    assert.equal((await pill.locator('.nested-task-view').textContent()).trim(), '查看');
    assert.ok(!await page.evaluate(() => document.getElementById('app').classList.contains('sidebar-hidden')), 'pill is visible with the sidebar open');
    await page.evaluate(() => setLeftSidebarOpen(false));
    await pill.waitFor({ state: 'visible' });
    assert.ok(await page.evaluate(() => document.getElementById('app').classList.contains('sidebar-hidden')));
    const box = await pill.boundingBox();
    const viewport = await page.evaluate(() => window.innerWidth);
    assert.ok(Math.abs((box.x + box.width / 2) - viewport / 2) <= 2, 'pill sits in the title-bar centre');
    assert.ok(box.y + box.height / 2 < 40, 'pill sits inside the title bar');

    // The centred overlay must not swallow the real title-bar menus.
    await page.click('#titlebarFileMenuBtn');
    await page.waitForSelector('#titlebarFileMenu:not(.hidden)');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#titlebarFileMenu').classList.contains('hidden'));

    await pill.click();
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('#runningMainSessionsHeading').textContent(), '正在进行的主会话');
    assert.deepEqual(await dialog.locator('.running-main-session-name').allTextContents(), ['检查构建流水线', '整理发布说明']);
    assert.deepEqual(await dialog.locator('.nested-task-view').allTextContents(), ['查看', '查看']);
    await page.screenshot({ path: path.join(root, '.yanagent', 'evidence', 'running-main-sessions.png') });

    // A narrow window must keep the pill between the menu bar and the window
    // controls instead of letting the centred chrome overlap either side.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setSize(760, 700));
    await page.waitForTimeout(200);
    const narrow = await page.evaluate(() => {
      const pillRect = document.getElementById('runningMainSessionsPill').getBoundingClientRect();
      return {
        left: pillRect.left,
        right: pillRect.right,
        menuRight: document.querySelector('.titlebar-menubar').getBoundingClientRect().right,
        controlsLeft: document.querySelector('.titlebar-right').getBoundingClientRect().left
      };
    });
    assert.ok(narrow.left >= narrow.menuRight && narrow.right <= narrow.controlsLeft, `pill stays clear of title-bar chrome: ${JSON.stringify(narrow)}`);

    await dialog.locator('[data-session-id="sess_run_b"]').click();
    await page.waitForFunction(() => state.currentSession?.id === 'sess_run_b');
    assert.ok(!await dialog.isVisible());

    // Opening the sidebar must not hide the pill, and its dialog still works.
    await page.evaluate(() => setLeftSidebarOpen(true));
    await pill.waitFor({ state: 'visible' });
    assert.equal(await pill.locator('.running-main-sessions-label').textContent(), '2个主会话正在进行中');
    await pill.click();
    await dialog.waitFor({ state: 'visible' });
    assert.deepEqual(await dialog.locator('.running-main-session-name').allTextContents(), ['检查构建流水线', '整理发布说明']);
    await page.waitForTimeout(350);
    await page.screenshot({ path: path.join(root, '.yanagent', 'evidence', 'running-main-sessions-sidebar-open.png') });
    await page.keyboard.press('Escape');
    assert.ok(!await dialog.isVisible());

    // A run that settles while the sidebar is open is remembered and stays
    // visible; opening the sidebar must not swallow the status entry.
    await page.evaluate(() => { state.activeRuns.clear(); renderSessionList(); });
    await pill.getByText('1个主会话已结束').waitFor();
    assert.ok(!await page.evaluate(() => document.getElementById('app').classList.contains('sidebar-hidden')));
    await pill.click();
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('#runningMainSessionsHeading').textContent(), '最近结束的主会话');
    assert.deepEqual(await dialog.locator('.running-main-session-name').allTextContents(), ['检查构建流水线']);
    assert.equal(await dialog.locator('.running-main-session-state').textContent(), '已结束');
    await page.screenshot({ path: path.join(root, '.yanagent', 'evidence', 'running-main-sessions-finished.png') });
    await dialog.locator('[data-session-id="sess_run_a"]').click();
    await page.waitForFunction(() => state.currentSession?.id === 'sess_run_a');
    await pill.waitFor({ state: 'hidden' });

    // Starting a new round replaces the finished entry with a running one.
    await page.evaluate(() => {
      state.activeRuns.set('sess_run_a', { sessionRef: state.sessions.find(s => s.id === 'sess_run_a'), runCtx: { shouldAbort: false }, assistantEl: null });
      renderSessionList();
    });
    await pill.getByText('1个主会话正在进行中').waitFor();
    await pill.click();
    await dialog.waitFor({ state: 'visible' });
    assert.equal(await dialog.locator('.running-main-session-state').textContent(), '进行中');
    await page.keyboard.press('Escape');
    assert.ok(!await dialog.isVisible());

    console.log('PASS sidebar-independent pill count, main-session-only list, row navigation, finished-session retention and new-round replacement');
  } finally {
    await app?.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
