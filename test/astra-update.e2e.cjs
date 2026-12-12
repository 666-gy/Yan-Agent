'use strict';

// Run against the packaged RC3 executable only. Both launch paths get their
// own temporary profile, including the real restart-confirmation directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { _electron } = require('playwright');
const dir = process.env.YAN_PACKAGED_APP_DIR || path.resolve(__dirname, '../dist/2.0.0-Beta2-RC3/win-unpacked');
const executablePath = path.join(dir, 'Yan Agent.exe');
const version = '2.0.0-beta.2-rc.3';
const isAnnouncement = page => page.url().includes('/astra-update/index.html');

async function launch(profile, updated, first) {
  const env = { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  const attempt = 'update-helper-Ab12cd';
  const cache = path.join(profile, 'update-cache');
  const receipt = path.join(profile, 'astra-rc3-shown');
  const before = fs.existsSync(receipt) && fs.readFileSync(receipt, 'utf8');
  if (updated) {
    fs.mkdirSync(path.join(cache, attempt), { recursive: true });
    fs.writeFileSync(path.join(cache, 'restart-pending.txt'), attempt);
  }
  const app = await _electron.launch({ executablePath, cwd: os.tmpdir(), env, args: updated ? ['--updated'] : [] });
  try {
    const main = await app.firstWindow();
    await main.waitForFunction(() => window.__YAN_APP_READY__);
    assert.equal(await app.evaluate(({ app }) => app.isPackaged && app.getVersion()), version);
    if (updated) {
      const file = path.join(cache, attempt, `${await app.evaluate(() => process.pid)}-window-shown.json`);
      for (let i = 0; i < 100 && !fs.existsSync(file); i++) await delay(50);
      const report = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(report.version, version);
      assert.equal(report.phase, 'window-shown');
      assert.equal(report.buildId, require('../lib/build-manifest.json').buildId);
    }
    if (first) {
      for (let i = 0; i < 150 && !app.windows().some(isAnnouncement); i++) await delay(50);
      const popups = app.windows().filter(isAnnouncement);
      assert.equal(popups.length, 1, 'one announcement expected');
      const popup = popups[0];
      await popup.locator('dialog[open]').waitFor({ timeout: 5000 });
      assert.ok(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some(win =>
        win.webContents.getURL().includes('/astra-update/') && win.isVisible() && win.isModal() && win.getParentWindow()?.isVisible())));
      assert.ok(fs.existsSync(receipt), 'shown is recorded before dismissing');
      assert.equal(await popup.locator('.start').textContent(), '让灵感妙笔生花');
      assert.equal(await popup.locator('#description').textContent(), '让我们走向王朝。在 https://weason.site/ 体验。');
      assert.ok(await popup.evaluate(async () => {
        const art = new Image(); art.src = 'astra-63.webp';
        await Promise.all([...document.images, art].map(image => image.decode()));
        const el = document.querySelector('#description');
        return art.naturalWidth === 1920 && el.scrollWidth <= el.clientWidth && el.offsetHeight < 2 * parseFloat(getComputedStyle(el).lineHeight);
      }));
      if (updated && process.env.YAN_ASTRA_SCREENSHOT) await popup.screenshot({ path: process.env.YAN_ASTRA_SCREENSHOT, omitBackground: true });
      await app.evaluate(({ shell }) => { shell.openExternal = async url => { globalThis.externalUrl = url; }; });
      await popup.locator('#description a').click();
      assert.equal(await app.evaluate(() => globalThis.externalUrl), 'https://weason.site/');
      await Promise.all([popup.waitForEvent('close'), popup.locator(updated ? '.start' : '.close').click()]);
      await main.reload();
      await main.waitForFunction(() => window.__YAN_APP_READY__);
    }
    await delay(800);
    assert.equal(app.windows().some(isAnnouncement), false, 'no repeated announcement');
    if (!first) assert.equal(fs.readFileSync(receipt, 'utf8'), before);
    console.log(`PASS ${updated ? 'update restart + receipt' : 'manual startup'}: ${first ? 'one announcement, none on reload' : 'none on relaunch'}`);
  } finally {
    await app.close();
  }
}

(async () => {
  for (const updated of [true, false]) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-astra-rc3-'));
    try {
      await launch(profile, updated, true);
      await launch(profile, !updated, false);
    } finally {
      if (path.dirname(path.resolve(profile)) !== path.resolve(os.tmpdir())) throw Error('Unexpected E2E profile path');
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
