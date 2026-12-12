'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { _electron: electron } = require('playwright');
const root = path.resolve(__dirname, '..');
const evidence = path.join(root, '.yanagent/evidence/browser-start');
fs.mkdirSync(evidence, { recursive: true });
const profile = fs.mkdtempSync(path.join(root, '.yanagent/browser-start-'));
(async () => {
  let app;
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>Browser toolbar regression</title><h1>Page loaded</h1>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const today = new Date(); today.setHours(10, 14, 0, 0);
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  fs.writeFileSync(path.join(profile, 'browser-history.json'), JSON.stringify({ history: [
    { id: 'fixture-yesterday', title: 'Yesterday page', url: url + 'yesterday', time: yesterday.getTime() },
    { id: 'fixture-recent', title: 'Recent page', url: url + 'recent', time: today.getTime() },
  ], downloads: [] }));
  try {
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    const page = await app.firstWindow();
    const errors = [];
    const focusWarnings = [];
    page.on('console', message => { if (/Blocked aria-hidden.*descendant retained focus/.test(message.text())) focusWarnings.push(message.text()); });
    page.on('pageerror', error => { errors.push(error.message); console.error('PAGE ERROR', error.message); });
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(() => { window.YanStartupHello?.skip?.(); openRightSidebarTool('browser'); });
    const panel = page.locator('.rs-browser-panel.active');
    const address = panel.locator('[data-browser-role="start-url"]');
    await panel.locator('.browser-empty-state.active').waitFor();
    assert.equal(await panel.locator('.side-start-sites, .side-start-recent-section, [data-start-tool="browser"]').count(), 0);
    assert.deepEqual(await panel.locator('[data-start-tool]').evaluateAll(nodes => nodes.map(el => el.dataset.startTool)), ['files', 'review', 'interjection']);
    const checkEmptyToolbar = async () => {
      assert.equal(await address.isVisible(), true);
      assert.equal(await panel.locator('[data-browser-role="url"]').isVisible(), false);
      assert.equal(await panel.locator('.right-browser-toolbar button:visible').count(), 0);
    };
    await checkEmptyToolbar();
    assert.equal(await page.locator('#panelMessageDock:visible').count(), 0, 'default page has no floating message button');
    const layout = await panel.evaluate(node => {
      const search = node.querySelector('.side-start-search').getBoundingClientRect();
      const tools = node.querySelector('.side-start-tools').getBoundingClientRect();
      const content = node.querySelector('.side-start-content').getBoundingClientRect();
      const empty = node.querySelector('.browser-empty-state').getBoundingClientRect();
      return { widthDiff: Math.abs(search.width - tools.width), above: search.bottom < tools.top,
        centeredX: Math.abs(content.x + content.width / 2 - empty.x - empty.width / 2),
        centeredY: Math.abs(content.y + content.height / 2 - empty.y - empty.height / 2) };
    });
    assert.ok(layout.widthDiff < 1 && layout.above && layout.centeredX < 2 && layout.centeredY < 2, JSON.stringify(layout));
    assert.equal(await page.evaluate(() => normalizeBrowserAddress('Yan Agent search')), 'https://www.bing.com/search?q=Yan%20Agent%20search');
    await page.evaluate(() => setBrowserFocusMode(true));
    await page.setViewportSize({ width: 1000, height: 760 });
    await checkEmptyToolbar();
    await page.screenshot({ path: path.join(evidence, 'default-tab.png') });
    await address.click();
    await address.pressSequentially(url);
    await address.press('Enter');
    await page.waitForFunction(() => getBrowserTabController()?.committedUrl?.startsWith('http://127.0.0.1:')).catch(async error => {
      console.error(await page.evaluate(() => ({ url: getBrowserTabController()?.currentUrl, errors: getBrowserTabController()?.loadErrors, notice: document.body.innerText.slice(-1800), module: typeof window.YanPanelMessageDock })));
      throw error;
    });
    for (const action of ['back', 'forward', 'reload', 'annotate', 'settings']) {
      assert.equal(await panel.locator(`[data-browser-action="${action}"]`).isVisible(), true, action);
    }
    assert.equal(await panel.locator('.browser-empty-state').getAttribute('aria-hidden'), 'true');
    assert.equal(await panel.locator('.browser-empty-state.active').count(), 0);
    assert.equal(await panel.locator('.browser-empty-state').getAttribute('inert'), '');
    assert.equal(await panel.locator('.browser-empty-state').evaluate(el => el.contains(document.activeElement)), false);
    await page.setViewportSize({ width: 1700, height: 1000 });
    const dock = page.locator('#panelMessageDock');
    await dock.waitFor({ state: 'visible' });
    await page.waitForTimeout(260);
    assert.equal(await dock.locator('[data-keyline-icon="message"]').count(), 1);
    assert.equal(await page.locator('#browserFocusStandbyShell').isVisible(), false);
    const area = await page.locator('#rightSidebar .rs-content').boundingBox();
    for (const [right, bottom] of [[false, false], [true, false], [false, true], [true, true]]) {
      const box = await dock.boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(area.x + area.width * (right ? .65 : .35), area.y + area.height * (bottom ? .65 : .35), { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(260);
      const snapped = await dock.boundingBox();
      assert.ok(Math.abs((right ? area.x + area.width - snapped.x - snapped.width : snapped.x - area.x) - 16) < 2, JSON.stringify({right,bottom,area,snapped}));
      assert.ok(Math.abs((bottom ? area.y + area.height - snapped.y - snapped.height : snapped.y - area.y) - 16) < 2, 'vertical corner snap');
    }
    await dock.click();
    const expanded = page.locator('#panelMessageExpanded');
    await expanded.waitFor({ state: 'visible' });
    const enterMotion = await expanded.evaluate(async el => {
      const animations = el.getAnimations();
      const duration = animations[0]?.effect.getTiming().duration;
      await Promise.all(animations.map(animation => animation.finished));
      return duration;
    });
    assert.equal(enterMotion, 200);
    await page.evaluate(() => {
      state.currentSession.messages = [{ role: 'user', content: 'First question' }, { role: 'assistant', content: 'First answer' }, { role: 'user', content: 'Second question' }, { role: 'assistant', content: 'Second answer' }];
      renderMessages(state.currentSession.messages);
    });
    assert.equal(await expanded.locator('.msg:visible').count(), 4, 'full conversation is displayed');
    assert.equal(await expanded.locator('.msg.user').first().evaluate(el => getComputedStyle(el).flexDirection), 'row-reverse');
    assert.equal(await expanded.locator('.msg.user').first().evaluate(el => {
      const bubble = el.querySelector('.msg-body').getBoundingClientRect(), row = el.getBoundingClientRect();
      return bubble.right > row.x + row.width / 2;
    }), true, 'user bubble stays on the right');
    assert.ok((await expanded.boundingBox()).height <= area.height * .75 + 1);
    assert.equal(await expanded.locator('#composerInput').getAttribute('aria-multiline'), 'true');
    await expanded.locator('#composerInput').fill('Draft preserved');
    await expanded.locator('#composerInput').press('Shift+Enter');
    assert.match(await expanded.locator('#composerInput').innerText(), /Draft preserved/);
    await page.evaluate(() => { setComposerText('one\ntwo\nthree\nfour\nfive\nsix'); syncComposerAfterInput(); });
    const multiline = await expanded.evaluate(el => {
      const input = el.querySelector('#composerInput');
      const boxes = ['#attachBtn', '#panelMessageControlsBtn', '#sendBtn'].map(s => el.querySelector(s).getBoundingClientRect());
      return { height: input.clientHeight, overflow: input.scrollHeight > input.clientHeight, bottoms: boxes.map(b => b.bottom) };
    });
    assert.ok(multiline.height <= 112 && multiline.overflow, JSON.stringify(multiline));
    assert.ok(Math.max(...multiline.bottoms) - Math.min(...multiline.bottoms) < 2);
    const fullWidth = await expanded.evaluate(el => {
      const input = el.querySelector('#composerInput').getBoundingClientRect(), footer = el.querySelector('.panel-message-footer').getBoundingClientRect();
      return { left:input.left-footer.left, right:footer.right-input.right, below:el.querySelector('#attachBtn').getBoundingClientRect().top >= input.bottom };
    });
    assert.ok(fullWidth.left <= 13 && fullWidth.right <= 13 && fullWidth.below, JSON.stringify(fullWidth));
    await page.screenshot({ path: path.join(evidence, 'message-multiline.png') });
    await page.evaluate(() => { setComposerText('Draft preserved'); syncComposerAfterInput(); });
    assert.equal(await expanded.locator('.panel-message-footer').evaluate(el => el.classList.contains('is-multiline')), false);
    const beforeDrag = await expanded.boundingBox();
    const head = await expanded.locator('.panel-message-title').boundingBox();
    await page.mouse.move(head.x + 40, head.y + head.height / 2);
    await page.mouse.down(); await page.mouse.move(head.x - 80, head.y - 60, { steps: 8 }); await page.mouse.up();
    const afterDrag = await expanded.boundingBox();
    assert.ok(afterDrag.x < beforeDrag.x - 50 && afterDrag.y < beforeDrag.y - 20, JSON.stringify({beforeDrag,afterDrag}));
    await expanded.locator('#attachBtn').click();
    await page.locator('#attachmentMenu').waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(await expanded.locator('#attachmentMenu').isVisible(), true);
    const checkMenuWidth = async () => {
      const widths = await expanded.evaluate(el => ({ panel: el.getBoundingClientRect().width, menu: el.querySelector('#attachmentMenu').getBoundingClientRect().width }));
      assert.ok(Math.abs(widths.panel - widths.menu) < 2, JSON.stringify(widths));
    };
    await page.locator('#attachmentMenu').evaluate(async el => Promise.all(el.getAnimations().map(a => a.finished)));
    await checkMenuWidth();
    await expanded.locator('#attachBtn').click();
    await expanded.locator('#composerInput').fill('/');
    await expanded.locator('#composerInput').press('End');
    await page.waitForFunction(() => document.querySelector('#attachmentMenu').dataset.view === 'config' && !document.querySelector('#attachmentMenu').classList.contains('hidden'));
    await checkMenuWidth();
    await page.evaluate(() => setAttachmentMenuOpen(false));
    await page.evaluate(() => { setComposerText('Draft preserved'); syncComposerAfterInput(); });
    await expanded.locator('#taskCapsuleBtn').click();
    assert.equal(await expanded.locator('#taskCapsulePanel').getAttribute('aria-hidden'), 'false');
    await expanded.locator('#taskCapsuleBtn').click();
    await expanded.locator('#taskBarMoreBtn').click();
    assert.equal(await expanded.locator('#taskBarMoreBtn').getAttribute('aria-expanded'), 'true');
    await page.evaluate(() => closeTaskActionsMenu());
    const controlsButton = expanded.locator('#panelMessageControlsBtn');
    await controlsButton.click();
    assert.equal(await expanded.locator('[data-dock-control]').count(), 2);
    assert.equal(await controlsButton.locator('[data-keyline-icon="sliders-2-horizontal"]').count(), 1);
    const controlBox = await expanded.locator('#panelMessageControls').evaluate(el => ({ width:el.offsetWidth, overflow:getComputedStyle(el).overflow, padding:getComputedStyle(el).paddingTop }));
    assert.ok(controlBox.width < 360, JSON.stringify(controlBox));
    assert.equal(controlBox.overflow, 'hidden');
    assert.equal(controlBox.padding, '0px');
    await expanded.locator('[data-dock-control="model"]').hover();
    assert.notEqual(await expanded.locator('[data-dock-control="model"]').evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)');
    await page.screenshot({ path: path.join(evidence, 'message-controls.png') });
    await expanded.locator('[data-dock-control="model"]').click();
    assert.equal(await expanded.locator('#panelMessageControls #modelQuickMenu').isVisible(), true);
    assert.equal(await expanded.locator('.panel-message-control-summary').isVisible(), false);
    assert.match(await expanded.locator('#reasoningSpeedSliderShell .reasoning-speed-fluid').evaluate(el => getComputedStyle(el, '::before').backgroundImage), /linear-gradient/);
    await page.screenshot({ path: path.join(evidence, 'message-model-picker.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
    assert.match(await expanded.locator('#reasoningSpeedSliderShell .reasoning-speed-fluid').evaluate(el => getComputedStyle(el, '::before').backgroundImage), /linear-gradient/);
    await page.screenshot({ path: path.join(evidence, 'message-model-picker-light.png') });
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.keyboard.press('Escape');
    await controlsButton.click();
    await expanded.locator('[data-dock-control="access"]').click();
    assert.equal(await expanded.locator('#panelMessageControls #accessModeMenu').isVisible(), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#accessModeWrap #accessModeMenu').count(), 1);
    assert.equal(await page.locator('#modelPickerWrap #modelQuickMenu').count(), 1);
    await page.evaluate(() => {
      window.__dockOriginalSend = sendMessage;
      sendMessage = () => { window.__dockSent = getComposerText(); };
      document.querySelector('#sendBtn').disabled = false;
    });
    await expanded.locator('#sendBtn').click();
    assert.equal(await page.evaluate(() => window.__dockSent), 'Draft preserved');
    await page.evaluate(() => { sendMessage = window.__dockOriginalSend; delete window.__dockOriginalSend; });
    await page.screenshot({ path: path.join(evidence, 'message-expanded.png') });
    await expanded.locator('[data-panel-message-collapse]').click();
    const closeMotion = await expanded.evaluate(async el => {
      const animations = el.getAnimations();
      const duration = animations[0]?.effect.getTiming().duration;
      await Promise.all(animations.map(animation => animation.finished)); return duration;
    });
    assert.equal(closeMotion, 160);
    await expanded.waitFor({ state: 'hidden' });
    assert.equal(await dock.isVisible(), true);
    assert.equal(await page.locator('#composerInput').innerText(), 'Draft preserved');
    await dock.click();
    await page.locator('[data-agent-chat-tab]').click();
    assert.equal(await expanded.isVisible(), false);
    assert.equal(await page.locator('#chatScroll').evaluate(el => !!el.closest('#chatMainColumn')), true);
    await page.evaluate(() => activateRightSidebarTab(visibleRightSidebarTabs().find(tab => tab.type === 'browser').id));
    await page.screenshot({ path: path.join(evidence, 'message-dock.png') });
    await page.locator('[data-agent-chat-tab]').click();
    assert.equal(await dock.isVisible(), false, 'Agent page has no second input');
    await page.evaluate(() => activateRightSidebarTab(visibleRightSidebarTabs().find(tab => tab.type === 'browser').id));
    await page.evaluate(() => setBrowserFocusMode(false));
    assert.equal(await dock.isVisible(), false, 'normal mode has no floating button');
    const normalToolbar = await panel.evaluate(el => {
      const note = el.querySelector('.browser-annotate-btn').getBoundingClientRect();
      const address = el.querySelector('.browser-address-pill').getBoundingClientRect();
      const more = el.querySelector('.browser-settings-wrap').getBoundingClientRect();
      return { sameRow: Math.abs(note.y + note.height / 2 - address.y - address.height / 2) < 2,
        afterNote: address.left >= note.right, beforeMore: address.right <= more.left };
    });
    assert.deepEqual(normalToolbar, { sameRow: true, afterNote: true, beforeMore: true });
    await page.screenshot({ path: path.join(evidence, 'normal-toolbar-single-row.png') });
    await page.locator('#modelPill').click();
    await page.locator('#modelQuickModelRoute').click();
    assert.equal(await page.locator('#modelQuickMenu').isVisible(), true, 'main model menu stays open on internal click after dock initialization');
    assert.equal(await page.locator('#modelQuickModelsView').isVisible(), true);
    await page.keyboard.press('Escape');
    await page.locator('#accessModePill').click();
    await page.locator('#accessModeMenuLabel').click();
    assert.equal(await page.locator('#accessModeMenu').isVisible(), true, 'main permissions stay open on internal click');
    const access = page.locator('#accessModeSlider');
    const modeBefore = await access.inputValue();
    await access.focus();
    await access.press('ArrowLeft');
    assert.equal(await page.locator('#accessModeMenu').isVisible(), true, 'main permission slider stays interactive');
    await page.evaluate(value => { document.querySelector('#accessModeSlider').value = value; renderAccessModeControl(); }, modeBefore);
    await page.keyboard.press('Escape');
    await page.evaluate(() => setBrowserFocusMode(true));
    const toolbarLayout = await panel.evaluate(node => {
      const bar = node.querySelector('.right-browser-toolbar-row').getBoundingClientRect();
      const address = node.querySelector('.browser-address-pill').getBoundingClientRect();
      const nav = node.querySelector('.tool-panel-nav').getBoundingClientRect();
      const note = node.querySelector('.browser-annotate-btn');
      const box = note.getBoundingClientRect();
      return { width: address.width, center: Math.abs(address.x + address.width / 2 - bar.x - bar.width / 2),
        afterNav: box.left >= nav.right, label: note.textContent.trim(), icon: note.querySelector('svg').dataset.keylineIcon };
    });
    assert.ok(toolbarLayout.width <= 440 && toolbarLayout.center < 2 && toolbarLayout.afterNav, JSON.stringify(toolbarLayout));
    assert.equal(toolbarLayout.label, '批注');
    assert.equal(toolbarLayout.icon, 'cursor-window');
    const more = panel.locator('[data-browser-action="settings"]');
    await page.mouse.move(0, 0);
    assert.equal(await more.evaluate(el => getComputedStyle(el).borderTopColor), 'rgba(0, 0, 0, 0)');
    await more.hover();
    assert.notEqual(await more.evaluate(el => getComputedStyle(el).borderTopColor), 'rgba(0, 0, 0, 0)');
    await more.click();
    const menuMotion = await panel.locator('.browser-settings-menu').evaluate(async el => {
      const animations = el.getAnimations();
      const name = getComputedStyle(el).animationName;
      await Promise.all(animations.map(animation => animation.finished));
      return { name, opacity: getComputedStyle(el).opacity };
    });
    assert.deepEqual(menuMotion, { name: 'browserMoreMenuEnter', opacity: '1' });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await panel.locator('.browser-settings-menu').evaluate(el => getComputedStyle(el).animationName), 'none');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await panel.locator('.browser-settings-menu').evaluate(async el => Promise.all(el.getAnimations().map(animation => animation.finished)));
    assert.deepEqual(await panel.locator('.browser-menu-main [data-keyline-icon]').evaluateAll(nodes => nodes.map(el => el.dataset.keylineIcon)),
      ['search-2-plus', 'user-key', 'download', 'clock-4', 'bin-2', 'cog']);
    assert.equal(await panel.locator('[data-browser-menu="composer"]').count(), 0);
    assert.equal(await panel.locator('[data-browser-menu="settings"]').textContent(), '设置');
    assert.equal(await panel.locator('.browser-settings-item').first().evaluate(el => getComputedStyle(el).paddingLeft), '16px');
    assert.equal(await panel.locator('.browser-zoom-row').evaluate(el => el.scrollWidth <= el.clientWidth), true, 'zoom controls fit menu');
    const item = panel.locator('.browser-settings-item').first();
    await item.hover();
    const menuStyle = await item.evaluate(el => {
      const menu = el.closest('.browser-settings-menu'), s = getComputedStyle(el), m = getComputedStyle(menu);
      const a = el.getBoundingClientRect(), b = menu.getBoundingClientRect();
      return { radius: s.borderRadius, background: s.backgroundColor, padding: m.paddingLeft,
        left: a.left - b.left, right: b.right - a.right };
    });
    assert.equal(menuStyle.radius, '0px');
    assert.equal(menuStyle.padding, '0px');
    assert.notEqual(menuStyle.background, 'rgba(0, 0, 0, 0)');
    assert.ok(menuStyle.left <= 2 && menuStyle.right <= 2, JSON.stringify(menuStyle));
    await page.screenshot({ path: path.join(evidence, 'web-toolbar-menu.png') });
    await panel.locator('[data-browser-action="settings"]').click();
    await panel.locator('[data-browser-action="annotate"]').click();
    await panel.locator('.browser-annotation-layer').waitFor({ state: 'visible' });
    await panel.locator('[data-browser-action="annotate"]').click();
    await page.screenshot({ path: path.join(evidence, 'loaded-page.png') });
    await page.setViewportSize({ width: 1000, height: 760 });
    await page.waitForTimeout(100);
    assert.equal(await panel.evaluate(node => {
      const row = node.querySelector('.right-browser-toolbar-row').getBoundingClientRect();
      return [...node.querySelector('.right-browser-toolbar-row').children].filter(el => el.getBoundingClientRect().width)
        .every(el => el.getBoundingClientRect().left >= row.left - 1 && el.getBoundingClientRect().right <= row.right + 1);
    }), true, 'narrow toolbar controls stay inside panel');
    const originalId = await page.evaluate(() => activeRightSidebarTab);
    await panel.locator('[data-browser-action="settings"]').click();
    await panel.locator('[data-browser-menu="history"]').click();
    const entries = panel.locator('.browser-history-entry');
    await entries.first().waitFor();
    assert.equal(await panel.locator('.browser-menu-main').isVisible(), false);
    assert.deepEqual((await entries.locator('.browser-history-title').allTextContents()).filter(title => title.endsWith('page')), ['Recent page', 'Yesterday page']);
    assert.equal(await panel.locator('.browser-history-list h3').count(), 2);
    assert.equal(await panel.locator('[data-browser-history-manage] [data-keyline-icon="bin-2"]').count(), 1);
    await entries.first().hover();
    assert.equal(await entries.first().evaluate(el => getComputedStyle(el).borderRadius), '0px');
    await page.screenshot({ path: path.join(evidence, 'history-panel.png') });
    await entries.filter({ hasText: 'Recent page' }).click();
    await page.waitForFunction(id => activeRightSidebarTab !== id && getBrowserTabController()?.committedUrl?.endsWith('/recent'), originalId);
    assert.equal(await page.evaluate(id => !!getBrowserTabController(id), originalId), true);
    await page.evaluate(id => activateRightSidebarTab(id), originalId);
    await panel.locator('[data-browser-action="settings"]').click();
    assert.equal(await panel.locator('.browser-menu-main').isVisible(), true);
    await panel.locator('[data-browser-menu="history"]').click();
    await panel.locator('[data-browser-history-manage]').click();
    await page.locator('#browserHistoryPage').waitFor({ state: 'visible' });
    await page.evaluate(() => {
      closeSettings();
      setBrowserFocusMode(false);
      currentMainPage = 'code-review';
      document.querySelector('#app').classList.add('panel-composer-mode');
      document.querySelector('#codeReviewDetailPanel').classList.remove('hidden');
      syncBrowserFocusComposerAvailability();
    });
    assert.equal(await dock.evaluate(el => el.parentElement.id), 'codeReviewDetailPanel');
    assert.equal(await page.locator('#browserFocusStandbyShell').isVisible(), false, 'review old input removed');
    await page.evaluate(() => {
      currentMainPage = 'chat'; document.querySelector('#app').classList.remove('panel-composer-mode');
      syncBrowserFocusComposerAvailability();
    });
    assert.equal(await dock.isVisible(), false);
    assert.deepEqual(errors, []);
    assert.deepEqual(focusWarnings, [], 'navigation does not hide a focused default-page input');
    console.log('PASS default page, toolbar/menu, grouped history, new-tab navigation, management page; layout ' + JSON.stringify(layout));
  } finally {
    await app?.close();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
