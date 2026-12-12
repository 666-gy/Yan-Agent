'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron: electron } = require('playwright');

test('real guest uses CDP after native capture stalls, including a hidden panel', { timeout: 90000 }, async t => {
  const root = path.resolve(__dirname, '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-capture-recovery-'));
  const app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
    env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
  t.after(async () => {
    await app.close();
    if (path.dirname(path.resolve(profile)) === path.resolve(os.tmpdir()) && path.basename(profile).startsWith('yan-capture-recovery-')) {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
  const page = await app.firstWindow();
  await page.waitForFunction(() => typeof executeBrowserAgentCommand === 'function' && state.currentSession);
  const command = (action, params = {}) => page.evaluate(({ action, params }) => executeBrowserAgentCommand({
    action, params: { ...params, yan_run_id: 'capture-recovery-test' }
  }), { action, params });
  const opened = await command('open', { target_type: 'file', url_or_path: pathToFileURL(path.join(root, 'test/fixtures/browser-agent.html')).href });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = await page.evaluate(tabId => browserTabControllers.get(tabId).webview.getWebContentsId(), opened.tabId);
  await app.evaluate(({ webContents }, id) => {
    const guest = webContents.fromId(id);
    guest.__captureCalls = 0;
    guest.capturePage = () => { guest.__captureCalls++; return new Promise(() => {}); };
  }, id);
  const recovered = await command('screenshot', { force: true });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.captureBackend, 'cdp');
  assert.equal(recovered.recovered, true);
  const dimensions = await app.evaluate(({ nativeImage }, data) => nativeImage.createFromBuffer(Buffer.from(data, 'base64')).getSize(), recovered.image.data);
  assert.ok(dimensions.width > 100 && dimensions.height > 100, JSON.stringify(dimensions));
  await page.evaluate(tabId => {
    const webview = browserTabControllers.get(tabId).webview;
    webview.closest('.rs-panel').classList.remove('active');
    document.querySelector('.app').classList.add('full-agent-chat');
  }, opened.tabId);
  const hidden = await command('screenshot', { force: true });
  assert.equal(hidden.ok, true, JSON.stringify(hidden));
  assert.equal(hidden.captureBackend, 'cdp');
  assert.ok(hidden.image?.data);
  const evidenceDir = path.join(root, '.yanagent', 'evidence', 'browser-capture-recovery');
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'hidden.png'), Buffer.from(hidden.image.data, 'base64'));
  const cleanup = await app.evaluate(({ webContents }, id) => {
    const guest = webContents.fromId(id);
    return { nativeCalls: guest.__captureCalls, debuggerAttached: guest.debugger.isAttached() };
  }, id);
  assert.deepEqual(cleanup, { nativeCalls: 1, debuggerAttached: false });
  console.log(JSON.stringify({ recovered: recovered.captureBackend, attempts: recovered.captureAttempts, hidden: hidden.captureBackend, dimensions, ...cleanup }));
  await command('release');
});
