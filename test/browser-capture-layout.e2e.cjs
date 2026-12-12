'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron: electron } = require('playwright');

test('screenshots keep fresh pixels in full chat, background tabs and a closed sidebar', { timeout: 90000 }, async t => {
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(req.url === '/frame' ? '<body style="margin:0;background:#234567">Cross-origin frame</body>' :
      `<body style="margin:0"><canvas style="position:fixed;inset:0;width:100%;height:100%"></canvas>
       <iframe style="position:fixed;right:0;top:0;width:20%;height:20%" src="http://localhost:${server.address().port}/frame"></iframe>
       <script>window.paint=color=>{const c=document.querySelector('canvas');c.width=800;c.height=800;const x=c.getContext('2d');x.fillStyle=color;x.fillRect(0,0,800,800)};paint('#cf2640')</script>`);
  });
  await new Promise(resolve => server.listen(0, resolve));
  const root = path.resolve(__dirname, '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-capture-layout-'));
  let app;
  t.after(async () => {
    await app?.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    if (path.dirname(path.resolve(profile)) === path.resolve(os.tmpdir()) && path.basename(profile).startsWith('yan-capture-layout-')) fs.rmSync(profile, { recursive: true, force: true });
  });
  app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
    env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
  const page = await app.firstWindow();
  await page.waitForFunction(() => typeof executeBrowserAgentCommand === 'function' && state.currentSession);
  const command = (action, params = {}) => page.evaluate(({ action, params }) => executeBrowserAgentCommand({
    action, params: { ...params, yan_run_id: 'layout-test' }
  }), { action, params });
  const opened = await command('open', { url_or_path: `http://127.0.0.1:${server.address().port}/` });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const id = await page.evaluate(tab => browserTabControllers.get(tab).webview.getWebContentsId(), opened.tabId);
  for (const [index, mode] of ['normal', 'full-chat', 'background-tab', 'closed-sidebar'].entries()) {
    await page.evaluate(({ mode, tab }) => {
      const app = document.querySelector('.app'), panel = browserTabControllers.get(tab).root;
      app.classList.toggle('full-agent-chat', mode === 'full-chat');
      app.classList.toggle('rs-hidden', mode === 'closed-sidebar');
      panel.classList.toggle('active', mode !== 'background-tab');
    }, { mode, tab: opened.tabId });
    const color = index % 2 ? '#159b45' : '#cf2640';
    await app.evaluate(async ({ webContents }, { id, color }) => {
      await webContents.fromId(id).executeJavaScript(`paint(${JSON.stringify(color)})`);
    }, { id, color });
    const before = await page.evaluate(() => ({ classes: document.querySelector('.app').className, active: activeRightSidebarTab }));
    const shot = await command('screenshot', { force: true });
    assert.equal(shot.ok, true, JSON.stringify({ mode, ...shot }));
    const pixel = await app.evaluate(({ nativeImage }, data) => {
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      const size = image.getSize(), bitmap = image.toBitmap();
      const offset = (Math.floor(size.height / 2) * size.width + Math.floor(size.width / 2)) * 4;
      return [...bitmap.subarray(offset, offset + 3)];
    }, shot.image.data);
    assert.deepEqual(pixel, index % 2 ? [69, 155, 21] : [64, 38, 207], `${mode}: fresh canvas pixels`);
    const after = await page.evaluate(() => ({ classes: document.querySelector('.app').className, active: activeRightSidebarTab,
      leases: document.querySelectorAll('.browser-background-render').length }));
    assert.deepEqual({ classes: after.classes, active: after.active }, before, 'capture must preserve UI selection');
    assert.equal(after.leases, 0);
    console.log(JSON.stringify({ mode, backend: shot.captureBackend, attempts: shot.captureAttempts, pixel }));
  }
  await command('release');
});
