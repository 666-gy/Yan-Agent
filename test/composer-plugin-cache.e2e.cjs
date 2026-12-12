'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const scratch = path.join(root, '.yanagent');
  fs.mkdirSync(scratch, { recursive: true });
  const profile = fs.mkdtempSync(path.join(scratch, 'plugin-cache-'));
  let app;
  try {
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await app.evaluate(({ ipcMain }) => {
      global.fixture = { ids: ['one'], reads: 0 };
      ipcMain.removeHandler('plugins:catalog');
      ipcMain.handle('plugins:catalog', async () => {
        fixture.reads++;
        const plugins = fixture.ids.map(id => ({ id, name: id, installation: { enabled: true, ready: true } }));
        if (fixture.gate) await fixture.gate;
        return { ok: true, plugins };
      });
    });
    const reads = () => app.evaluate(() => global.fixture.reads);
    const change = ids => app.evaluate(({ BrowserWindow }, ids) => {
      global.fixture.ids = ids;
      BrowserWindow.getAllWindows()[0].webContents.send('plugins:changed');
    }, ids);
    const toggle = () => page.locator('#attachBtn').click();
    const choice = id => page.locator(`[data-composer-plugin-choice="${id}"]`);
    await toggle(); await choice('one').waitFor();
    const original = await choice('one').elementHandle();
    for (let i = 0; i < 3; i++) { await toggle(); await toggle(); }
    assert.equal(await reads(), 1);
    assert.ok(await original.evaluate(el => el.isConnected), 'reopening must preserve the row');

    // A removal during an in-flight addition must win over the older snapshot.
    await app.evaluate(() => { fixture.gate = new Promise(resolve => { fixture.release = resolve; }); });
    await change(['one', 'two']);
    for (let i = 0; i < 100 && await reads() < 2; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await reads(), 2, 'an open menu must consume the change notification');
    await toggle(); await toggle();
    assert.equal(await reads(), 2, 'reopen must share the in-flight read');
    await change(['two']);
    await app.evaluate(() => { fixture.gate = null; fixture.release(); });
    await choice('two').waitFor(); await choice('one').waitFor({ state: 'detached' });
    assert.equal(await reads(), 3);

    await toggle(); await change([]);
    await toggle(); await choice('two').waitFor({ state: 'detached' });
    const afterRemoval = await reads(); assert.equal(afterRemoval, 4);
    await toggle(); await toggle();
    assert.equal(await reads(), afterRemoval, 'an empty plugin catalog is also cached');
    console.log('PASS: unchanged rows reused; concurrent opens share one read; visible and hidden catalog changes applied');
  } finally {
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
