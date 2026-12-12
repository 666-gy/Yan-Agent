'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, '.yanagent'), { recursive: true });
const userData = fs.mkdtempSync(path.join(root, '.yanagent/capsule-fullscreen-'));

(async () => {
  let app;
  try {
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: userData } });
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(() => window.YanStartupHello?.skip?.());
    await page.locator('#yanStartupHello').waitFor({ state: 'detached' });
    await page.evaluate(async () => {
      await newSession({ forceNew: true });
      state.currentSession.messages = [{ role: 'user', content: 'Capsule layout regression' }];
      await api.saveSession(state.currentSession);
      await refreshSessions();
      setEmptyState(false);
      updateTaskBar();
      openRightSidebarTool('browser');
      setBrowserFocusMode(true);
    });
    const checkPlacement = async () => {
      await page.locator('#taskCapsuleBtn').click();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('#taskCapsulePanel')).opacity === '1');
      return page.evaluate(() => {
        const panel = document.querySelector('#taskCapsulePanel');
        const rect = panel.getBoundingClientRect();
        return {
          inChat: panel.parentElement.id === 'chatMainColumn',
          topGap: rect.top - document.querySelector('#chatMainColumn').getBoundingClientRect().top,
          buttons: ['taskBarMoreBtn', 'taskCapsuleBtn'].map(id => {
            const button = document.getElementById(id);
            const box = button.getBoundingClientRect();
            return { id, below: rect.top >= box.bottom,
              reachable: button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)) };
          })
        };
      });
    };
    await page.locator('[data-agent-chat-tab]').click();
    const checkAgentSelection = async () => {
      await page.mouse.move(0, 0);
      const selection = await page.evaluate(() => ({
        selected: [...document.querySelectorAll('#rightSidebarTabStrip [aria-selected="true"]')].map(el => el.hasAttribute('data-agent-chat-tab') ? 'agent' : el.dataset.rsTab),
        activeTools: document.querySelectorAll('#rightSidebarTabStrip [data-rs-tab].active, #rightSidebarTabStrip [data-rs-tab-unit].active').length,
      }));
      assert.deepEqual(selection, { selected: ['agent'], activeTools: 0 });
    };
    await checkAgentSelection();
    const chrome = await page.evaluate(() => {
      const agent = document.querySelector('[data-agent-chat-tab]');
      const fresh = document.querySelector('#rightSidebarNewTask');
      const more = document.querySelector('#taskBarMoreBtn');
      const capsule = document.querySelector('#taskCapsuleBtn');
      const focus = document.querySelector('#rightSidebarFocusBtn');
      return {
        icon: agent.querySelector('svg').dataset.keylineIcon,
        label: agent.textContent.trim(),
        circle: agent.offsetWidth === agent.offsetHeight && getComputedStyle(agent).borderRadius === '50%',
        border: getComputedStyle(agent).borderWidth,
        hiddenTaskbar: getComputedStyle(document.querySelector('#taskBar')).display === 'none',
        newBeforeAgent: fresh.getBoundingClientRect().right <= agent.getBoundingClientRect().left,
        sameNewIcon: fresh.innerHTML === document.querySelector('#taskBarNewTask').innerHTML,
        actionOrder: more.getBoundingClientRect().right <= capsule.getBoundingClientRect().left
          && capsule.getBoundingClientRect().right <= focus.getBoundingClientRect().left
          && focus.getBoundingClientRect().left - capsule.getBoundingClientRect().right <= 5,
        actionsInBar: more.parentElement.id === 'rightSidebarTaskActions' && more.parentElement === capsule.parentElement,
      };
    });
    assert.equal(chrome.icon, 'message');
    assert.equal(chrome.label, '');
    assert.equal(chrome.border, '0px');
    for (const key of ['circle', 'hiddenTaskbar', 'newBeforeAgent', 'sameNewIcon', 'actionOrder', 'actionsInBar']) assert.equal(chrome[key], true, key);
    const evidence = path.join(root, '.yanagent/evidence/fullscreen-agent-chrome');
    fs.mkdirSync(evidence, { recursive: true });
    await page.screenshot({ path: path.join(evidence, 'agent.png') });
    const fullscreen = await checkPlacement();
    assert.equal(fullscreen.inChat, true);
    assert.equal(fullscreen.topGap, 8, 'fullscreen capsule starts just below the tab bar');
    await page.screenshot({ path: path.join(evidence, 'agent-capsule.png') });
    for (const button of fullscreen.buttons) {
      assert.equal(button.below, true, `${button.id} must be above the panel`);
      assert.equal(button.reachable, true, `${button.id} must remain clickable`);
    }
    await page.locator('#taskCapsuleOpenMenuBtn').click();
    await page.locator('#rightSidebarTabStrip [data-rs-tab]').first().click();
    assert.equal(await page.evaluate(() => document.querySelector('#taskBarMoreBtn').closest('#rightSidebarTabbar') === null), true);
    await page.setViewportSize({ width: 1000, height: 760 });
    await page.waitForTimeout(250);
    assert.equal(await page.evaluate(() => {
      const bar = document.querySelector('#rightSidebarTabbar').getBoundingClientRect();
      return [...document.querySelector('#rightSidebarTabbar').children].filter(el => el.getBoundingClientRect().width > 0)
        .every(el => el.getBoundingClientRect().right <= bar.right + 1);
    }), true, 'tool tab controls fit the narrow fullscreen bar');
    await page.screenshot({ path: path.join(evidence, 'tool-narrow.png') });
    const closed = await page.evaluate(() => ({
      open: taskCapsulePanelOpen,
      menu: taskCapsuleMenuOpen,
      aria: document.querySelector('#taskCapsulePanel').getAttribute('aria-hidden'),
      expanded: document.querySelector('#taskCapsuleBtn').getAttribute('aria-expanded'),
      pointer: getComputedStyle(document.querySelector('#taskCapsulePanel')).pointerEvents
    }));
    assert.deepEqual(closed, { open: false, menu: false, aria: 'true', expanded: 'false', pointer: 'none' });
    await page.evaluate(() => setTaskCapsulePanelOpen(true));
    assert.equal(await page.evaluate(() => taskCapsulePanelOpen), false, 'cannot open over the default tab');
    await page.locator('[data-agent-chat-tab]').click();
    await checkAgentSelection();
    assert.equal(await page.evaluate(() => taskCapsulePanelOpen), false, 'returning must not resurrect the panel');
    // A second ordinary tool tab must also lose selection when Agent owns focus.
    await page.evaluate(() => openRightSidebarTool('files'));
    assert.equal(await page.locator('#rightSidebarTabStrip [data-rs-tab][aria-selected="true"]').count(), 1);
    await page.locator('[data-agent-chat-tab]').click();
    await checkAgentSelection();
    await page.screenshot({ path: path.join(evidence, 'agent-narrow.png') });
    await page.setViewportSize({ width: 1700, height: 1000 });
    await page.waitForTimeout(250);
    await page.evaluate(() => setBrowserFocusMode(false));
    assert.equal(await page.locator('#rightSidebarNewTask').isVisible(), false);
    assert.equal(await page.evaluate(() => document.querySelector('#taskCapsuleBtn').parentElement.classList.contains('task-bar-right')), true);
    const normal = await checkPlacement();
    assert.equal(normal.inChat, true);
    assert.equal(normal.topGap, 46, 'normal capsule keeps its task-bar offset');
    for (const button of normal.buttons) assert.ok(button.below && button.reachable, `${button.id} normal layout`);
    assert.deepEqual(errors, []);
    await page.evaluate(() => { setBrowserFocusMode(true); });
    const sourceId = await page.evaluate(() => state.currentSession.id);
    await page.locator('#rightSidebarNewTask').click();
    await page.waitForFunction(id => state.currentSession?.id !== id && !newSessionPromise, sourceId);
    assert.equal(await page.evaluate(() => browserFocusMode), false, 'fullscreen new task restores normal layout');
    assert.equal(await page.locator('#rightSidebarNewTask').isVisible(), false);
    console.log(JSON.stringify({ ok: true, chrome, fullscreen, closed, normal }));
  } finally {
    await app?.close();
    fs.rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
