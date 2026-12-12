'use strict';

// Desktop acceptance for runtime UI extensions: dropping a folder must add a
// rail button and a working panel without rebuilding the packaged app, and
// removing the folder must take it away after a reload.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright');

const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-ui-ext-e2e-'));
const dataDir = path.join(profile, 'YanData');
const extensionDir = path.join(dataDir, 'ui-extensions', 'muck');
const evidenceDir = path.join(root, '.yanagent', 'evidence', 'ui-extensions');

function seedExtension() {
  const source = path.join(root, 'examples', 'ui-extensions', 'muck');
  fs.mkdirSync(extensionDir, { recursive: true });
  for (const name of ['extension.json', 'index.js', 'index.css']) {
    fs.copyFileSync(path.join(source, name), path.join(extensionDir, name));
  }
  // A stale cache file so the purge button has something to report.
  const cache = path.join(dataDir, 'tts-cache');
  fs.mkdirSync(cache, { recursive: true });
  const stale = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const file = path.join(cache, 'e2e-stale.bin');
  fs.writeFileSync(file, Buffer.alloc(4096));
  fs.utimesSync(file, stale, stale);
}

(async () => {
  let app;
  try {
    seedExtension();
    fs.mkdirSync(evidenceDir, { recursive: true });
    const env = { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({
      executablePath: require('electron'),
      args: [root],
      cwd: root,
      env
    });
    const page = await app.firstWindow();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(() => window.YanStartupHello?.skip());
    await page.locator('#yanStartupHello').waitFor({ state: 'detached' });

    const button = page.locator('.app-rail-ext[data-ext-id="muck"]');
    await button.waitFor({ state: 'visible', timeout: 20000 });

    // The button must sit directly above the settings button in the rail.
    const boxes = await page.evaluate(() => {
      const ext = document.querySelector('.app-rail-ext[data-ext-id="muck"]').getBoundingClientRect();
      const settings = document.getElementById('settingsBtn').getBoundingClientRect();
      return { ext: { top: ext.top, bottom: ext.bottom }, settings: { top: settings.top } };
    });
    assert.ok(boxes.ext.bottom <= boxes.settings.top + 1, `扩展按钮应在设置按钮上方: ${JSON.stringify(boxes)}`);

    await button.click();
    const panel = page.locator('.ui-ext-panel[data-ext-id="muck"]');
    await panel.waitFor({ state: 'visible' });

    const memory = (await panel.locator('[data-mem]').textContent()).trim();
    assert.notEqual(memory, '—', '面板应显示内存占用');
    assert.match(memory, /\d/, `内存读数应为数字: ${memory}`);

    await page.screenshot({ path: path.join(evidenceDir, 'panel-open.png') });

    await panel.locator('[data-purge]').click();
    await page.waitForFunction(() => {
      const hint = document.querySelector('.ui-ext-panel[data-ext-id="muck"] [data-hint]');
      return hint && !hint.textContent.includes('正在清理');
    }, null, { timeout: 20000 });
    const hint = (await panel.locator('[data-hint]').textContent()).trim();
    assert.match(hint, /已清理|没有可清理的缓存/, `清理结果异常: ${hint}`);
    assert.equal(fs.existsSync(path.join(dataDir, 'tts-cache', 'e2e-stale.bin')), false, '过期缓存应被删除');

    await page.screenshot({ path: path.join(evidenceDir, 'panel-purged.png') });

    // Exercise a failed delivery, then a repaired delivery through the same
    // Electron launch/capture function used by the session tool.
    const entry = path.join(extensionDir, 'index.js');
    const original = fs.readFileSync(entry, 'utf8');
    const launch = () => app.evaluate(async ({ app, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('index.html'));
      return process.mainModule.require(app.getAppPath() + '/lib/main/ui-extensions').launchUiExtension(win, 'muck');
    });
    for (const [code, expected] of [
      ["YanExt.register({ id: 'wrong' })", /id/],
      ["YanExt.register({ id: 'muck' }); YanExt.register({ id: 'muck' });", /重复/],
      ["YanExt.register({ id: 'muck' }); throw Error('broken entry')", /broken entry/],
      ['', /未调用/]
    ]) {
      fs.writeFileSync(entry, code);
      const failed = await launch();
      assert.equal(failed.ok, false);
      assert.match(failed.error, expected);
      assert.equal(await button.count(), 0);
      assert.equal(await page.locator('style[data-ui-ext="muck"]').count(), 0);
    }

    fs.writeFileSync(entry, "YanExt.register({id:'muck', render(){ return new Promise(resolve => { window.finishPanel = () => resolve(() => { window.cleanupRuns++; }); }); }});");
    await page.evaluate(async () => {
      await YanExt.reload();
      window.cleanupRuns = 0;
      const button = document.querySelector('[data-ext-id="muck"]');
      button.click();
      const first = window.finishPanel;
      button.click();
      button.click();
      first();
      window.finishPanel();
    });
    assert.equal(await page.evaluate(() => window.cleanupRuns), 1);
    fs.writeFileSync(entry, original);
    const repaired = await launch();
    assert.equal(repaired.ok, true, JSON.stringify(repaired.error));
    assert.equal(repaired.renderError, undefined);
    assert.equal(await page.evaluate(() => window.cleanupRuns), 2);
    assert.equal(repaired.image.mimeType, 'image/jpeg');
    fs.writeFileSync(path.join(evidenceDir, 'agent-panel.jpg'), Buffer.from(repaired.image.data, 'base64'));
    assert.equal(await panel.isVisible(), true);

    // Removing the folder + reload must unmount it without restarting Yan.
    fs.rmSync(extensionDir, { recursive: true, force: true });
    const reloaded = await page.evaluate(async () => {
      const result = await window.YanExt.reload();
      return { mounted: window.YanExt.mounted, extensions: (result.extensions || []).length };
    });
    assert.deepEqual(reloaded.mounted, []);
    assert.equal(reloaded.extensions, 0);
    await page.waitForFunction(() => !document.querySelector('.app-rail-ext[data-ext-id="muck"]'));

    assert.deepEqual(errors, [], `页面错误: ${errors.join('; ')}`);
    console.log(JSON.stringify({ ok: true, memory, hint, mountedAfterReload: reloaded.mounted, evidence: evidenceDir }));
  } finally {
    if (app) await app.close().catch(() => {});
    fs.rmSync(profile, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exit(1);
});
