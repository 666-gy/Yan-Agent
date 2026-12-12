'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { _electron } = require('playwright');
const root = path.resolve(__dirname, '..');
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const stop = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });

(async () => {
  const tmp = path.join(root, '.yanagent');
  await fs.mkdir(tmp, { recursive: true });
  const profile = await fs.mkdtemp(path.join(tmp, 'playback-test-'));
  const prefix = `/${randomUUID()}/`, hits = [];
  const other = http.createServer((req, res) => { hits.push('other'); res.end('other'); });
  const remote = await listen(other);
  const server = http.createServer((req, res) => {
    hits.push([req.method, req.url, req.headers.cookie || '']);
    if (req.url === prefix + 'index.html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<link rel="stylesheet" href="a.css"><script type="module" src="a.js"></script><h1>隔离预览</h1>
        <img src="/outside.png"><img src="${remote}/blocked"><img src="https://playback.invalid/image">`);
    } else if (req.url === prefix + 'a.js') {
      res.setHeader('Content-Type', 'application/javascript'); res.end("document.documentElement.dataset.module = 'loaded'");
    } else if (req.url === prefix + 'a.css') {
      res.setHeader('Content-Type', 'text/css'); res.end('html{background:rgb(31,99,77)}h1{color:rgb(12,34,56)}');
    } else if (req.url === prefix + 'broken.html') {
      res.setHeader('Content-Type', 'text/html'); res.end('<script src="missing.js"></script>');
    } else if (req.url === prefix + 'throws.html') {
      res.setHeader('Content-Type', 'text/html'); res.end('<script>throw new Error("fixture")</script>');
    } else if (req.url === prefix + 'redirect') { res.writeHead(302, { Location: remote }); res.end(); }
    else { res.writeHead(404); res.end('missing'); }
  });
  const origin = await listen(server), url = origin + prefix + 'index.html';
  let app;
  try {
    app = await _electron.launch({ executablePath: require('electron'), args: [path.join(root, 'main.js')], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    const sessionId = await page.evaluate(async () => { if (!state.currentSession) await newSession(); return state.currentSession.id; });
    await assert.rejects(page.evaluate(url => window.openPlaybackPreviewTab(url), url), /未授权/);
    const authorize = (target, id = sessionId) => app.evaluate(({ app }, { target, id }) => {
      process.mainModule.require(app.getAppPath() + '/lib/main/playback-browser').authorizePreview(target, id, () => !global.playbackTestExpired);
    }, { target, id });
    await authorize(url, 'other-task');
    await assert.rejects(page.evaluate(url => window.openPlaybackPreviewTab(url), url), /未授权/);
    await authorize(url);
    await app.evaluate(({ session }, url) => session.fromPartition('persist:yan-browser').cookies.set({ url, name: 'ordinary', value: 'private' }), url);
    await page.evaluate(url => window.openPlaybackPreviewTab(url), url);
    const first = await page.evaluate(() => {
      const c = getBrowserTabController(), scope = currentBrowserScope();
      return { id: c.webview.getWebContentsId(), tab: c.id, active: c.root.classList.contains('active'), partition: c.webview.partition,
        agent: !!c.agent, listed: listAgentBrowserTabs(scope).some(t => t.tabId === c.id), attach: !agentBrowserTabReuseError(c, scope, 'run'),
        address: c.urlInput.value, log: c.consoleEntries, rect: c.webview.getBoundingClientRect().toJSON() };
    });
    assert.ok(first.active && first.rect.height > 10); assert.match(first.partition, /^yan-playback-/);
    assert.deepEqual([first.agent, first.listed, first.attach, first.address, first.log], [false, false, false, 'index.html', []]);
    const inspect = (id, script) => app.evaluate(({ webContents }, { id, script }) => webContents.fromId(id).executeJavaScript(script), { id, script });
    const rendered = await inspect(first.id, `({text:document.querySelector('h1').textContent, css:getComputedStyle(document.querySelector('h1')).color,
      module:document.documentElement.dataset.module, cookie:document.cookie, host:typeof window.yan, node:typeof require})`);
    assert.deepEqual(rendered, { text: '隔离预览', css: 'rgb(12, 34, 56)', module: 'loaded', cookie: '', host: 'undefined', node: 'undefined' });
    // Prove the artifact is painted inside the existing sidebar, not merely a hidden guest.
    const pixel = () => app.evaluate(async ({ BrowserWindow }, rect) => {
      const host = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/renderer/index.html'));
      const img = await host.webContents.capturePage({ x: Math.floor(rect.x + rect.width / 2), y: Math.floor(rect.y + rect.height / 2), width: 4, height: 4 });
      return [...img.toBitmap().subarray(0, 3)];
    }, first.rect);
    let color;
    for (let i = 0; i < 20; i++) {
      color = await pixel(); if (String(color) === '77,99,31') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.deepEqual(color, [77,99,31]);
    const toolbar = await page.evaluate(() => {
      const c = getBrowserTabController();
      const nav = [...c.root.querySelectorAll('[data-browser-action]')].map(b => b.dataset.browserAction);
      return { value: c.urlInput.value, title: c.urlInput.title, nav };
    });
    assert.equal(toolbar.value, 'index.html');
    assert.ok(!toolbar.title.includes(prefix.slice(1, 20)), 'capability token must stay out of the address bar');
    assert.ok(toolbar.nav.length > 0, 'preview keeps the ordinary toolbar controls');
    const guestPolicy = await app.evaluate(({ webContents }, id) => {
      const g = webContents.fromId(id), p = g.getLastWebPreferences();
      g.openDevTools({ mode: 'detach' });
      return [p.sandbox, p.contextIsolation, p.nodeIntegration, p.webviewTag, g.isDevToolsOpened(), !!p.preload, g.session.getPreloadScripts().length];
    }, first.id);
    assert.deepEqual(guestPolicy, [true, true, false, false, false, false, 0]);
    await inspect(first.id, `document.cookie='preview=only'; window.open('${remote}'); void 0`);
    const blocked = await inspect(first.id, `fetch('a.js',{method:'POST'}).then(()=>false,()=>true)`);
    assert.equal(blocked, true);
    await inspect(first.id, `location.assign('a.js'); void 0`);
    await page.evaluate(url => window.openPlaybackPreviewTab(url), url);
    const second = await page.evaluate(() => getBrowserTabController().webview.getWebContentsId());
    assert.equal(await inspect(second, 'document.cookie'), '');
    assert.equal(await inspect(first.id, 'location.href'), url);
    assert.equal(await page.evaluate(() => [...browserTabControllers.values()].filter(c => !c.playback).length), 0);
    assert.deepEqual(await app.evaluate(({ session }, url) => session.fromPartition('persist:yan-browser').cookies.get({ url }).then(list => list.map(c => c.name)), url), ['ordinary']);
    // Direct loadURL bypasses the renderer address-bar guard: the partition itself must deny it.
    const ordinaryId = await page.evaluate(async () => {
      const t = createRightSidebarTab('browser'); const c = getBrowserTabController(t.id); await waitForBrowserDomReady(c); return c.webview.getWebContentsId();
    });
    await assert.rejects(page.evaluate(({ id, url }) => [...browserTabControllers.values()].find(c => c.webview.getWebContentsId() === id).navigate(url), { id: ordinaryId, url }), /普通浏览器标签/);
    for (const target of [url, url.replace('127.0.0.1', 'localhost')]) {
      assert.equal(await app.evaluate(({ webContents }, { id, target }) => webContents.fromId(id).loadURL(target).then(() => false, () => true), { id: ordinaryId, target }), true);
    }
    assert.equal(hits.filter(h => h[1] === prefix + 'index.html').length, 2);
    assert.ok(hits.every(h => h[0] === 'GET' && h[1].startsWith(prefix) && !h[2]), 'only preview reads reached the server');
    for (const name of ['missing', 'redirect', 'broken.html', 'throws.html']) {
      const target = origin + prefix + name;
      await authorize(target);
      await assert.rejects(page.evaluate(url => window.openPlaybackPreviewTab(url), target), /加载失败/);
    }
    await app.evaluate(() => { global.playbackTestExpired = true; });
    await assert.rejects(page.evaluate(url => window.openPlaybackPreviewTab(url), url), /未授权/);
    assert.equal(await page.evaluate(async url => {
      const c = getBrowserTabController(createRightSidebarTab('browser').id); await waitForBrowserDomReady(c);
      return c.webview.loadURL(url).then(() => false, () => true);
    }, url), true);
    assert.equal(await inspect(first.id, `new Promise(r=>{const i=new Image;i.onload=()=>r(false);i.onerror=()=>r(true);i.src='expired.png'})`), true);
    assert.ok(!hits.includes('other') && !hits.some(h => h[1]?.endsWith('expired.png')));
    const normal = await page.evaluate(async remote => {
      const c = getBrowserTabController(createRightSidebarTab('browser').id);
      await c.navigate(remote + '/', { waitForLoad: true });
      return c.webview.getURL();
    }, remote);
    assert.equal(normal, remote + '/');
    console.log('PASS: painted sidebar, HTML/CSS/module, separate cookies and preloads, ownership/expiry, ordinary profile and stale URL denial, blocked requests/navigation/popups, automation exclusion, missing document/asset and redirect rejection');
  } finally {
    try { if (app) await app.close(); } finally {
      await Promise.all([stop(server), stop(other)]);
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
