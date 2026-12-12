'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const scratch = path.join(root, '.yanagent');
  fs.mkdirSync(scratch, { recursive: true });
  const profile = fs.mkdtempSync(path.join(scratch, 'reading-'));
  let app;
  try {
    const env = { ...process.env, YAN_E2E_MODE: '1', YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_USER_DATA_DIR: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__ && state.currentSession);
    const id = await page.evaluate(() => {
      window.YanStartupHello?.skip();
      const session = state.currentSession;
      session.messages = Array.from({ length: 60 }, (_, n) => [
        { role: 'user', content: `Round ${n + 1}` }, { role: 'assistant', content: `Reply ${n + 1}: ` + 'Reading position. '.repeat(36) }
      ]).flat();
      setEmptyState(false); renderMessages(session.messages); openRightSidebarTool('subagents');
      return session.id;
    });
    await page.waitForFunction(() => document.querySelectorAll('.turn-scale-tick').length === 60 && isChatNearBottom(2));
    const position = () => page.evaluate(() => {
      const sc = document.querySelector('#chatScroll');
      const y = sc.getBoundingClientRect().top + sc.clientHeight * .35;
      return { id: state.currentSession.id, top: sc.scrollTop, gap: sc.scrollHeight - sc.scrollTop - sc.clientHeight,
        targetVisible: (() => { const r = sc.querySelectorAll('.msg.user')[18].getBoundingClientRect(), box = sc.getBoundingClientRect(); return r.top >= box.top && r.bottom <= box.bottom; })(),
        round: [...document.querySelectorAll('#messages .msg.user')].filter(el => el.getBoundingClientRect().top <= y + 2).length };
    });
    const focus = page.locator('#rightSidebarFocusBtn');
    const agent = page.locator('[data-agent-chat-tab]');
    const subagents = page.locator('#rightSidebarTabStrip [data-rs-tab-type="subagents"] [data-rs-tab]');
    // End the session-entry observer as a real reader would; it must not mask a reset to zero.
    await page.locator('#chatScroll').dispatchEvent('pointerdown');
    await focus.click(); await agent.click(); await page.waitForTimeout(350);
    const agentFromLatest = await position();
    await subagents.click(); await focus.click(); await page.waitForTimeout(350);
    const splitFromLatest = await position();
    await page.evaluate(() => { resumeChatAutoFollow(); followSessionEntryBottom(); });
    await page.locator('[data-turn-index="18"]').click();
    await page.waitForTimeout(900);
    const history = await position();
    // A late layout change (e.g. a loaded image) fires the real ResizeObserver.
    await page.evaluate(() => { document.querySelector('#messages .msg:last-child .msg-body').append(' Late content.'.repeat(160)); scheduleChatAutoFollow(); });
    await page.waitForTimeout(350);
    const afterResize = await position();
    await focus.click(); await agent.click(); await page.waitForTimeout(350);
    const agentFromHistory = await position();
    await subagents.click(); await focus.click(); await page.waitForTimeout(350);
    const splitFromHistory = await position();
    const results = { agentFromLatest, splitFromLatest, history, afterResize, agentFromHistory, splitFromHistory };
    console.log(JSON.stringify(results));
    for (const value of Object.values(results)) assert.equal(value.id, id);
    for (const value of [agentFromLatest, splitFromLatest]) assert.ok(value.gap <= 2, JSON.stringify(value));
    for (const value of [history, afterResize, agentFromHistory, splitFromHistory]) assert.ok(value.targetVisible, JSON.stringify(value));
    if (process.env.YAN_READING_SCREENSHOT) await page.screenshot({ path: process.env.YAN_READING_SCREENSHOT });
    await page.locator('#chatScrollResumeBtn').click();
    await page.waitForFunction(() => isChatNearBottom(2) && isChatAutoFollowEnabled());
  } finally {
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
