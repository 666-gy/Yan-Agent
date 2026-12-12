'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const scratch = path.join(root, '.yanagent');
  fs.mkdirSync(scratch, { recursive: true });
  const profile = fs.mkdtempSync(path.join(scratch, 'first-send-'));
  let app;
  try {
    const env = { ...process.env, YAN_E2E_MODE: '1', YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_USER_DATA_DIR: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__ && state.currentSession);
    await page.evaluate(() => {
      window.YanStartupHello?.skip();
      getAgentModelSelection = () => ({ modelType: 'text', providerId: 'fixture', modelId: 'fixture' });
      runOpenCodeLoop = async () => ({ content: 'OK', agentRun: { status: 'done', textContent: 'OK', timeline: [{ type: 'text', stage: 'summary', content: 'OK' }] } });
      const save = saveCurrentSession;
      saveCurrentSession = async session => {
        // Keep the first save pending across paints, independently of disk speed.
        if (session.messages.length === 1) await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return save(session);
      };
    });
    for (const [width, workspace] of [[1200, ''], [800, root]]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate(workspace => newSession({ workspace, forceNew: true }), workspace);
      await page.evaluate(() => setLeftSidebarOpen(false));
      await page.locator('#newTaskWorkspaceSlot #composerWorkspaceButton').click();
      assert.ok(await page.locator('#workspaceChoiceMenu').isVisible());
      await page.keyboard.press('Escape');
      await page.locator('#composerInput').fill('First message');
      await page.evaluate(() => {
        const frames = window.firstSendFrames = [];
        const sample = () => {
          if (frames !== window.firstSendFrames) return;
          const bar = document.querySelector('#taskBar');
          if (!document.querySelector('#chatMainColumn').classList.contains('empty')) {
            const rect = id => document.getElementById(id).getBoundingClientRect();
            const pen = rect('taskBarNewTask'), folder = rect('taskBarOpenFolder'), title = rect('taskBarTitle');
            frames.push({ pill: pen.width > 0 && folder.width > 0 && pen.right <= folder.left && folder.right <= title.left,
              title: title.width > 0 && bar.querySelector('#taskBarTitle').textContent === displaySessionTitle(state.currentSession.title),
              picker: !!bar.querySelector('#composerWorkspaceButton, #workspaceChoiceMenu') || bar.innerText.includes('选择工作区'),
              disabled: document.getElementById('taskBarOpenFolder').disabled });
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
      await page.locator('#sendBtn').click();
      await page.waitForFunction(() => state.currentSession.messages.some(m => m.role === 'assistant') && !state.activeRuns.size && window.firstSendFrames.length);
      const frames = await page.evaluate(() => { const result = window.firstSendFrames; window.firstSendFrames = null; return result; });
      assert.equal(await page.evaluate(() => state.currentSession.messages.at(-1).agentRun?.status), 'done');
      assert.ok(frames.every(f => !f.picker && f.pill && f.title && f.disabled === !workspace), JSON.stringify(frames));
      if (process.env.YAN_FIRST_SEND_SCREENSHOT) await page.screenshot({ path: process.env.YAN_FIRST_SEND_SCREENSHOT });
      console.log(`PASS ${width}px ${workspace ? 'workspace' : 'blank'}: ${frames.length} toolbar frame(s), first: ${JSON.stringify(frames[0])}`);
    }
  } finally {
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
