'use strict';

// 置顶 section must reuse the 项目 section header UI: same typography, a chevron
// toggle that only appears on hover, and a persisted collapse/expand state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const root = path.resolve(__dirname, '..');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-pinned-header-'));
const output = path.join(root, 'output/playwright/pinned-section-header');
const folder = path.join(userData, 'Pinned Demo Project');
fs.mkdirSync(folder);
fs.mkdirSync(output, { recursive: true });

(async () => {
  let app;
  try {
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: userData } });
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => window.__YAN_APP_READY__ && !!state.currentSession);

    await page.evaluate(async folder => {
      await api.createSession(true, folder);
      await api.createSession(true, folder);
      await refreshSessions();
      const [first] = state.sessions;
      first.title = '置顶任务示例';
      first.pinned = true;
      state.sessions.forEach((session, index) => { session.updatedAt = 9000 - index * 100; });
      pinnedSectionCollapsed = false;
      renderSessionList();
    }, folder);

    const shape = await page.evaluate(() => {
      const labelStyle = header => {
        const cs = getComputedStyle(header.querySelector('.sidebar-list-section-label'));
        return { size: cs.fontSize, color: cs.color, weight: cs.fontWeight, padding: cs.padding };
      };
      const pinned = document.querySelector('.pinned-section .pinned-section-header');
      const project = document.querySelector('.projects-section .project-section-header');
      return {
        pinnedIsHeader: !!pinned?.classList.contains('sidebar-list-section-header'),
        projectIsHeader: !!project?.classList.contains('sidebar-list-section-header'),
        pinnedStyle: labelStyle(pinned),
        projectStyle: labelStyle(project),
        toggle: !!pinned.querySelector('[data-pinned-view-action]'),
        toggleOpacity: getComputedStyle(pinned.querySelector('.project-section-actions')).opacity,
        iconPath: pinned.querySelector('.project-toggle-icon path').getAttribute('d'),
        pinnedCount: document.querySelectorAll('.pinned-session-list .session-item').length
      };
    });
    assert.equal(shape.pinnedIsHeader, true, '置顶 must render the shared section header');
    assert.equal(shape.projectIsHeader, true);
    assert.deepEqual(shape.pinnedStyle, shape.projectStyle, '置顶 label must match 项目 typography');
    assert.equal(shape.toggle, true, '置顶 needs a collapse toggle');
    assert.equal(shape.toggleOpacity, '0', 'toggle stays hidden until hover, like 项目');
    assert.equal(shape.iconPath, 'M9 6L15 12L9 18', 'expanded state uses the same chevron as 项目');
    assert.equal(shape.pinnedCount, 1);

    const sidebar = await page.locator('#sidebar').boundingBox();
    const clip = { x: sidebar.x, y: sidebar.y + 40, width: sidebar.width, height: 340 };
    await page.screenshot({ path: path.join(output, 'expanded.png'), clip });

    await page.locator('.pinned-section-header').hover();
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.pinned-section-header .project-section-actions')).opacity === '1');
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.pinned-section-header .project-section-actions')).opacity), '1',
      'hover reveals the toggle');
    await page.screenshot({ path: path.join(output, 'hover.png'), clip });

    await page.locator('[data-pinned-view-action]').click();
    const collapsed = await page.evaluate(() => ({
      hidden: getComputedStyle(document.querySelector('.pinned-session-list')).display === 'none',
      stored: localStorage.getItem('yan.sidebar-pinned-collapsed.v1'),
      iconPath: document.querySelector('.pinned-section [data-pinned-view-action] .project-toggle-icon path').getAttribute('d'),
      label: document.querySelector('.pinned-section [data-pinned-view-action]').getAttribute('aria-label')
    }));
    assert.equal(collapsed.hidden, true, 'collapsing hides the pinned list');
    assert.equal(collapsed.stored, '1', 'collapse state persists');
    assert.equal(collapsed.iconPath, 'M6 9L12 15L18 9');
    assert.equal(collapsed.label, '展开置顶任务');
    await page.locator('.pinned-section-header').hover();
    await page.screenshot({ path: path.join(output, 'collapsed.png'), clip });

    // A fresh render must keep the collapsed state (it survives re-render).
    await page.evaluate(() => renderSessionList());
    assert.equal(await page.evaluate(() => document.querySelector('.pinned-section').classList.contains('is-collapsed')), true);

    await page.locator('.pinned-section-header').hover();
    await page.locator('[data-pinned-view-action]').click();
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.pinned-session-list')).display !== 'none'), true, 'expanding restores rows');
    assert.equal(await page.evaluate(() => localStorage.getItem('yan.sidebar-pinned-collapsed.v1')), '0');

    // 项目 toggle still collapses every workspace group (no regression).
    await page.locator('#sessionList .projects-section .project-section-header').hover();
    await page.locator('#sessionList .projects-section [data-project-view-action]').click();
    assert.equal(await page.evaluate(() => document.querySelectorAll('.workspace-group.is-collapsed').length),
      await page.evaluate(() => document.querySelectorAll('#sessionList .workspace-group').length), 'collapse-all folds every project');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.pinned-session-list .session-item').length), 1, '项目 toggle never touches 置顶');
    await page.locator('#sessionList .projects-section .project-section-header').hover();
    await page.locator('#sessionList .projects-section [data-project-view-action]').click();
    assert.equal(await page.evaluate(() => document.querySelectorAll('.workspace-group.is-collapsed').length), 0);

    assert.deepEqual(errors, []);
    console.log('pinned-section-header: ok');
  } finally {
    await app?.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
