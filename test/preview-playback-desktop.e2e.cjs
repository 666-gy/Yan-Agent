'use strict';
// Run from the workspace: node test/preview-playback-desktop.e2e.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright');
const root = path.resolve(__dirname, '..');

(async () => {
  const scratch = path.join(root, '.yanagent'); fs.mkdirSync(scratch, { recursive: true });
  const temp = fs.mkdtempSync(path.join(scratch, 'playback-e2e-'));
  const workspace = path.join(temp, '页面 & files'); fs.mkdirSync(workspace);
  const entry = 'hello world.html', title = '自行车轮数';
  // A tall, narrow page like a real generated site: the card must scale it
  // down instead of cropping to the first band of the document.
  fs.writeFileSync(path.join(workspace, entry), `<meta charset=utf-8><title>${title}</title><style>body{font:16px/1.5 system-ui;margin:0;display:grid;gap:10px;padding:24px}section{height:140px;border-radius:10px;background:#eef2f0;padding:12px}</style>`+
    `<h1>${title}</h1><button onclick="this.textContent='2'">转动</button>`+
    Array.from({length:8},(_,i)=>`<section>第 ${i+1} 段内容</section>`).join('')+
    `<script type="module" src="./wheels.js"></script>`);
  fs.writeFileSync(path.join(workspace, 'wheels.js'), 'document.querySelector("h1").dataset.loaded = "yes";');
  // Optional real local distribution, never downloaded by a test or preview.
  if (process.env.YAN_TEST_THREE_MODULE) {
    fs.copyFileSync(process.env.YAN_TEST_THREE_MODULE, path.join(workspace, 'three.js'));
    fs.appendFileSync(path.join(workspace, 'wheels.js'), `
      import {WebGLRenderer,Scene,PerspectiveCamera,Mesh,BoxGeometry,MeshBasicMaterial} from './three.js';
      const r=new WebGLRenderer({preserveDrawingBuffer:true}); r.setSize(120,120); document.body.append(r.domElement);
      const scene=new Scene(), camera=new PerspectiveCamera(55,1,0.1,10); camera.position.z=3;
      scene.add(new Mesh(new BoxGeometry(),new MeshBasicMaterial({color:0xff0000}))); r.render(scene,camera);
      const pixel=new Uint8Array(4), gl=r.getContext(); gl.readPixels(60,60,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
      document.body.dataset.pixel=pixel.join(',');`);
  }
  const env = { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: path.join(temp, 'profile'), YAN_DISABLE_SINGLE_INSTANCE: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  let app, page, sessionId;
  const open = async () => {
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
    page = await app.firstWindow(); await page.waitForFunction(() => window.__YAN_APP_READY__, null, { timeout: 60000 });
    await page.evaluate(() => window.YanStartupHello?.skip());
  };
  const jobs = () => page.evaluate(id => window.yan.bashList(id), sessionId);
  const call = (action, more) => page.evaluate(payload => window.yan.previewPlayback(payload), { action, root: '.', entry, sessionId, ...more });
  const active = id => spawnSync(path.join(root, 'lib/native/yan-shell-job.exe'), ['--job-active', `Local\\YanShell-${id}`], { windowsHide: true }).status;
  async function assertStopped({ jobId, url }) {
    for (let i = 0; i < 80 && active(jobId) === 1; ++i) await delay(50);
    assert.equal(active(jobId), 0, 'named job retains a process or cannot be queried');
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }), 'preview listener must be gone');
  }
  try {
    await open();
    sessionId = await page.evaluate(async ws => { const session = await api.createSession(true, ws); await loadSession(session.id); return session.id; }, workspace);
    assert.equal((await call('inspect')).ok, true);
    // Inspection may build a cover, but never leaves a server behind.
    await page.waitForFunction(async id => (await window.yan.bashList(id)).every(j => j.status !== 'running'), sessionId, { timeout: 25000 });
    await page.evaluate(({entry, workspace}) => {
      const content = `[自行车](<${workspace.replaceAll('\\','/')}/${entry}>)\n<!-- yan-preview ${JSON.stringify({root:'.',entry})} -->`;
      renderMessages([{role:'assistant',content}]); setEmptyState(false);
    }, { entry, workspace });
    const card = page.locator('#messages .preview-playback');
    const play = card.locator('.playback-cover'); await play.waitFor();
    assert.equal(await card.locator('.playback-name').textContent(),entry);
    // No click yet: the cover must arrive on its own from a real page load.
    await page.waitForFunction(()=>document.querySelector('.playback-cover img')?.naturalWidth>0,null,{timeout:25000});
    const coverBeforeClick = await page.evaluate(()=>{const i=document.querySelector('.playback-cover img');return {w:i.naturalWidth,h:i.naturalHeight,src:i.src.slice(0,23)};});
    assert.ok(coverBeforeClick.w>2 && coverBeforeClick.h>2, JSON.stringify(coverBeforeClick));
    assert.equal(coverBeforeClick.src,'data:image/jpeg;base64,');
    // The cover pass must be over before the user's own click starts a job.
    await page.waitForFunction(async id => (await window.yan.bashList(id)).every(j => j.status !== 'running'), sessionId, { timeout: 25000 });
    await app.evaluate(({shell})=>{ globalThis.playbackRevealOriginal=shell.showItemInFolder; shell.showItemInFolder=p=>{ globalThis.playbackRevealed=p; }; });
    await card.getByRole('button',{name:'在资源管理器中打开'}).click();
    await page.waitForFunction(()=>!document.querySelector('.playback-explorer').disabled);
    assert.equal(await app.evaluate(({shell})=>{shell.showItemInFolder=globalThis.playbackRevealOriginal;return globalThis.playbackRevealed;}),path.join(workspace,entry));
    // The cover job is short-lived and must not linger.
    await page.waitForFunction(async id => (await window.yan.bashList(id)).every(j=>j.status!=='running'), sessionId, {timeout:20000});
    const openCard = async card => {
      await card.locator('.playback-cover').click();
      await page.waitForFunction(() => [...document.querySelectorAll('#messages .preview-playback button')].every(b => !b.disabled));
      assert.equal(await card.locator('[role=status]').innerText(), '');
    };
    const openFromMessage = () => openCard(page.locator('#messages .preview-playback').first());
    await openFromMessage();
    const [first, repeated] = await Promise.all([call('start'), call('start')]);
    assert.equal(first.ok, true, first.reason); assert.equal(first.jobId, repeated.jobId);
    assert.equal((await jobs()).filter(j => j.background && j.status === 'running').length, 1);
    assert.equal(active(first.jobId), 1, 'must find live named job before using absence as evidence');
    const guest = await app.evaluate(async ({ webContents }, url) => {
      const target = webContents.getAllWebContents().find(wc => wc.getURL() === url);
      if (!target) throw Error('missing real preview guest');
      return target.executeJavaScript(`document.querySelector('button').click(); ({title:document.querySelector('h1').textContent, loaded:document.querySelector('h1').dataset.loaded, wheels:document.querySelector('button').textContent, bridge:typeof window.yan})`);
    }, first.url);
    assert.deepEqual(guest, { title, loaded: 'yes', wheels: '2', bridge: 'undefined' });
    const evidence = path.join(scratch, 'evidence', 'preview-playback-desktop.png');
    fs.mkdirSync(path.dirname(evidence), { recursive:true }); await page.screenshot({path:evidence});
    if (process.env.YAN_TEST_THREE_MODULE) {
      assert.equal(await app.evaluate(async ({webContents}, url) => webContents.getAllWebContents().find(w => w.getURL()===url).executeJavaScript('document.body.dataset.pixel'), first.url), '255,0,0,255');
      console.log('PASS local Three.js: projected mesh painted red at the center of WebGL canvas');
    }
    await page.evaluate(({ sessionId, id }) => api.bashControl({ action:'cancel', id, sessionId }), { sessionId, id:first.jobId });
    await assertStopped(first);
    await openFromMessage();
    const last = await call('start'); assert.equal(last.ok, true, last.reason); assert.notEqual(first.jobId, last.jobId);
    await app.close(); app = null; await assertStopped(last);
    await open();
    assert.equal((await jobs()).some(j => j.status === 'running'), false);
    // A restart must show the stored frame without loading the page again.
    await page.evaluate(async ws => { const session = await api.createSession(true, ws); await loadSession(session.id); return session.id; }, workspace).then(id=>{sessionId=id});
    await page.evaluate(({entry, workspace}) => {
      const base = workspace.replaceAll(String.fromCharCode(92), '/');
      const content = `[自行车](<${base}/${entry}>)` + String.fromCharCode(10) + `<!-- yan-preview ${JSON.stringify({root:'.',entry})} -->`;
      renderMessages([{role:'assistant',content}]); setEmptyState(true);
    }, { entry, workspace });
    await page.waitForFunction(()=>document.querySelector('.playback-cover img')?.naturalWidth>0,null,{timeout:8000});
    assert.equal((await jobs()).length, 0, 'a stored cover must not start a service');
    assert.equal(active(last.jobId), 0);

    // Reopen a saved blank task through session:get with no workspace in the
    // record and no footer in its reply, just like a historical HTML delivery.
    const blank = await page.evaluate(async () => {
      const record = await api.createSession(true, '');
      return { record, directory: await api.getSessionDirectory(record.id) };
    });
    assert.ok(!blank.record.workspace);
    const blankEntry = '骑行 海报.htm';
    fs.writeFileSync(path.join(blank.directory, blankEntry), '<meta charset="utf-8"><title>骑行海报</title><h1>骑行海报</h1>');
    await page.evaluate(async ({blank, blankEntry, workspace, entry}) => {
      const content = `[打开海报](<${blank.directory.replaceAll('\\','/')}/${blankEntry}>)`;
      blank.record.messages = [
        {role:'assistant', content:'[遗失的文件](missing.html)'},
        {role:'assistant', content:`[别的任务](<${workspace.replaceAll('\\','/')}/${entry}>)`},
        {role:'assistant', content:'[首页](a.html) [另一个页面](b.html)'},
        {role:'assistant', content, agentRun:{status:'done', summaryStarted:true, timeline:[{type:'text', stage:'summary', content}]}}
      ];
      await api.saveSession(blank.record);
      await loadSession(blank.record.id);
    }, {blank, blankEntry, workspace, entry});
    const blankCards = page.locator('#messages .preview-playback');
    await blankCards.locator('.playback-name', {hasText:blankEntry}).waitFor();
    // A missing entry keeps only the title bar: no cover, no play area, no
    // diagnosis. Replies that cannot name one page get no card at all.
    const missing = blankCards.filter({hasText:'missing.html'});
    await missing.waitFor();
    assert.equal(await missing.locator('.playback-cover').count(), 0);
    assert.equal(await missing.locator('[role=status]').count(), 0);
    assert.equal(await missing.locator('.playback-external').count(), 1);
    assert.equal(await page.locator('.preview-playback-note').count(), 0);
    assert.equal(await blankCards.count(), 2);
    await openCard(blankCards.filter({hasText:blankEntry}));
    const guestId = await page.evaluate(() => getBrowserTabController().webview.getWebContentsId());
    assert.equal(await app.evaluate(({webContents}, id) => webContents.fromId(id).executeJavaScript('document.title'), guestId), '骑行海报');
    // Only the compact failure bar carries the system-browser opener; the
    // playable card keeps its original single explorer action.
    assert.equal(await blankCards.filter({hasText:blankEntry}).locator('.playback-external').count(), 0);
    await app.evaluate(({shell}) => {
      globalThis.externalOriginal = shell.openExternal;
      globalThis.externalOpened = null;
      shell.openExternal = url => { globalThis.externalOpened = url; return Promise.resolve(); };
    });
    const openExternally = async card => {
      await app.evaluate(() => { globalThis.externalOpened = null; });
      await card.locator('.playback-external').click();
      return app.evaluate(async () => {
        for (let i=0; i<100 && !globalThis.externalOpened; i++) await new Promise(r => setTimeout(r,10));
        return globalThis.externalOpened;
      });
    };
    fs.writeFileSync(path.join(blank.directory, 'missing.html'), '<title>已恢复</title><h1>已恢复</h1>');
    assert.equal(await openExternally(missing), pathToFileURL(path.join(blank.directory, 'missing.html')).href);
    await app.evaluate(({shell}) => { shell.openExternal = globalThis.externalOriginal; });
    assert.equal(await blankCards.count(), 2);
    await page.evaluate(id => loadSession(id), sessionId);

    const crash = await call('start'); assert.ok(crash.ok, crash.reason); assert.equal(active(crash.jobId),1);
    const mainPid = await app.evaluate(() => process.pid);
    process.kill(mainPid, 'SIGKILL'); app = null;
    await assertStopped(crash);
    console.log('PASS desktop: saved blank task with link-only HTML, compact failure bars, system-browser open, real playback/cover, concurrent starts, Bash stop, restart and forced exit cleanup');
  } finally { await app?.close(); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 12, retryDelay: 150 }); }
})().catch(e => { console.error(e); process.exitCode = 1; });
