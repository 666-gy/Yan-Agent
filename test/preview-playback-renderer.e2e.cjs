'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron } = require('playwright');
const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.yanagent');
fs.mkdirSync(scratch, {recursive:true});
const profile = fs.mkdtempSync(path.join(scratch, 'playback-e2e-'));

(async () => {
  let app;
  try {
    // The worktree directory may have a sibling <worktree>.json. Give
    // Electron the exact JS entry so it cannot resolve that JSON as the app.
    app = await _electron.launch({executablePath:require('electron'), args:[path.join(root,'main.js')], cwd:root,
      env:{...process.env, YAN_E2E_MODE:'1', YAN_DISABLE_SINGLE_INSTANCE:'1', YAN_E2E_USER_DATA_DIR:profile}});
    // Exercise the actual preload and IPC serialization; only the peer under
    // separate development is replaced. Keep every receipt for ownership checks.
    await app.evaluate(({ipcMain}) => {
      globalThis.playbackCalls = [];
      ipcMain.removeHandler('preview:playback');
      ipcMain.handle('preview:playback', async (_, payload) => {
        playbackCalls.push(payload);
        if (payload.entry === 'reject.html') return {ok:false, reason:'host dependency'};
        if (payload.action === 'inspect' && globalThis.failNextInspection) {
          globalThis.failNextInspection = false;
          throw Error('预览服务连接中断');
        }
        if (payload.action === globalThis.pausePlayback) await new Promise(r => { globalThis.releasePlayback = r; });
        if (payload.action === 'start') return {ok:true, url:'http://127.0.0.1:12345/test/index.html', jobId:'job-' + playbackCalls.length};
        if (payload.links) return {ok:true, root:'.', entry:'index.htm'};
        return {ok:true};
      });
    });
    const page = await app.firstWindow();
    page.setDefaultTimeout(10000);
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    const final = '[页面](<C:/work/site/index.html>)\n<!-- yan-preview {"root":"site","entry":"site/index.html"} -->';
    const receipts = () => app.evaluate(() => playbackCalls);
    const actions = async () => (await receipts()).map(p => p.action);
    // The rejected page now also renders a card; keep targeting the delivered one.
    const row = page.locator('#messages .preview-playback').filter({hasText:'index.html'});
    await page.evaluate(final => {
      state.currentSession = {id:'preview-A', workspace:'C:/work', messages:[]};
      window.openPlaybackPreviewTab = async url => {
        (window.openedPlayback ||= []).push(url);
        return window.openedPlayback.length === 1 ? {ok:false, reason:'测试页面加载失败'} : {ok:true};
      };
      const older = [
        {role:'user', content:final},
        {role:'assistant', content:'```html\n' + final + '\n```'},
        {role:'assistant', content:final, agentRun:{status:'interrupted', timeline:[]}},
        {role:'assistant', content:'完成', agentRun:{status:'done', timeline:[{type:'text', stage:'work', content:final}]}},
        {role:'assistant', content:final, agentRun:{status:'done', summaryStarted:false, timeline:[]}},
        {role:'assistant', content:'链接\n<!-- yan-preview {"root":".","entry":"reject.html"} -->'},
        {role:'assistant', content:final, mediaAssets:[{type:'image', assetId:'preview-test'}]}
      ];
      state.currentSession.messages = older;
      renderMessages(older);
      setEmptyState(false);
    }, final);
    await row.waitFor();
    // The playable card is unchanged: no pill, no system-browser opener.
    assert.equal(await row.locator('.playback-actions').count(), 0);
    assert.equal(await row.locator('.playback-external').count(), 0);
    assert.match(await row.locator('.playback-header > svg path').getAttribute('d'), /^M12 2a14\.5/);
    const delivered = page.locator('#messages .msg.assistant')
      .filter({has:page.locator('.preview-playback')}).filter({has:page.locator('a.agent-output-link')});
    assert.equal(await delivered.count(), 1);
    assert.equal(await delivered.locator('a.agent-output-link').count(), 1, await delivered.innerHTML());
    assert.doesNotMatch(await delivered.textContent(), /yan-preview/);
    // A page rejected by the host keeps only the title bar, still rounded, with
    // both openers; there is no play area and no diagnosis.
    const rejected = page.locator('#messages .preview-playback').filter({hasText:'reject.html'});
    await rejected.waitFor();
    assert.equal(await rejected.locator('.playback-cover').count(), 0);
    assert.equal(await rejected.locator('[role=status]').count(), 0);
    assert.equal(await rejected.locator('.playback-external').count(), 1);
    // The header keeps the globe; only the system-browser button is globe-cursor.
    assert.match(await rejected.locator('.playback-header > svg path').getAttribute('d'), /^M12 2a14\.5/);
    assert.match(await rejected.locator('.playback-external svg path').getAttribute('d'), /^M12 22C6\.47715/);
    assert.equal(await page.locator('.preview-playback-note').count(), 0);
    assert.doesNotMatch(await page.locator('#messages').innerText(), /host dependency|无法预览/);
    assert.deepEqual(await actions(), ['inspect','inspect']);
    await row.getByRole('button',{name:'在资源管理器中打开'}).evaluate(b => b.click());
    await page.waitForFunction(() => !document.querySelector('.preview-playback button').disabled);
    await row.locator('.playback-cover').evaluate(b => { b.click(); b.click(); });
    await row.locator('[role=status]').filter({hasText:'暂时无法打开'}).waitFor();
    assert.doesNotMatch(await page.locator('#messages').innerText(), /测试页面加载失败/);
    const evidence = path.join(scratch, 'evidence', 'preview-playback-failure.png');
    fs.mkdirSync(path.dirname(evidence), { recursive:true });
    await rejected.scrollIntoViewIfNeeded();
    await page.screenshot({ path: evidence });
    assert.deepEqual(await actions(), ['inspect','inspect','reveal','start','discard']);
    const discarded = (await receipts()).at(-1);
    assert.deepEqual(discarded, {action:'discard', sessionId:'preview-A', root:'site', entry:'site/index.html', jobId:'job-4'});
    await row.locator('.playback-cover').evaluate(b => b.click());
    await page.waitForFunction(() => window.openedPlayback?.length === 2);

    // Live ask creates synthetic done segments; on settlement it merges them
    // into the original body. Neither the work nor the user's answer authorizes inspection.
    await page.evaluate(final => {
      renderMessages([]);
      const el = appendMessage('assistant', '');
      const body = el.querySelector('.msg-body');
      const work = {openCodeKey:'work', type:'text', stage:'work', content:final};
      const run = {status:'working', timeline:[work], questionTurns:[{requestId:'q', beforeKeys:['work'], beforeTimeline:[work], entries:[{question:'?', answer:final}]}]};
      renderAgentRunBody(body, run, final);
      window.settlePlayback = () => {
        run.status = 'done'; run.summaryStarted = true;
        run.timeline.push({type:'text', stage:'summary', content:final});
        renderAgentRunBody(body, run, final);
        renderAgentRunBody(body, run, final);
      };
    }, final);
    assert.equal(await row.count(), 0);
    assert.equal(await page.locator('.question-completed-segment').count(), 1);
    const inspectedBeforeSettle = (await actions()).filter(x => x === 'inspect').length;
    await page.evaluate(() => settlePlayback());
    await row.waitFor();
    assert.equal(await page.locator('.question-completed-segment').count(), 0);
    const summary = page.locator('#messages .msg-round[data-agent-stage=summary]');
    assert.equal(await summary.locator('a').count(), 1);
    assert.doesNotMatch(await summary.textContent(), /yan-preview/);
    assert.equal((await actions()).filter(x => x === 'inspect').length, inspectedBeforeSettle+1);

    await app.evaluate(() => { globalThis.pausePlayback = 'start'; });
    await row.locator('.playback-cover').evaluate(b => b.click());
    await app.evaluate(async () => {
      for (let i=0; i<100 && !globalThis.releasePlayback; i++) await new Promise(r => setTimeout(r,10));
      if (!globalThis.releasePlayback) throw new Error('pending start did not reach IPC');
    });
    await page.evaluate(() => { state.currentSession = {id:'preview-B', messages:[]}; renderMessages([]); });
    await app.evaluate(() => releasePlayback());
    await app.evaluate(async () => {
      for (let i=0; i<100 && playbackCalls.at(-1)?.action !== 'discard'; i++) await new Promise(r => setTimeout(r,10));
    });
    const last = (await receipts()).at(-1);
    assert.equal(last.action, 'discard');
    assert.equal(last.sessionId, 'preview-A');
    assert.equal(await page.evaluate(() => openedPlayback.length), 2);
    assert.equal(await row.count(), 0);

    const plainLink = '[打开鹈鹕](<C:/work/index.htm>)';
    await app.evaluate(() => { globalThis.pausePlayback = ''; globalThis.failNextInspection = true; });
    await page.evaluate(link => {
      const finalRun = {status:'done', summaryStarted:true, timeline:[
        {type:'text', stage:'work', content:'[参考](work-only.html)'}, {type:'text', stage:'summary', content:link}
      ]};
      renderMessages([{role:'assistant', agentRun:finalRun}]);
      window.redrawPlayback = () => {
        const body = document.querySelector('#messages .msg.assistant .msg-body');
        body.querySelector('.preview-playback').remove();
        renderAgentRunBody(body, finalRun);
        renderAgentRunBody(body, finalRun);
      };
    }, plainLink);
    const card = page.locator('#messages .preview-playback').filter({hasText:'index.htm'});
    await card.waitFor();
    assert.equal(await card.locator('.playback-cover').count(), 0);
    assert.equal(await card.locator('.playback-external').count(), 1);
    assert.equal(await page.locator('.preview-playback-note').count(), 0);
    assert.doesNotMatch(await page.locator('#messages').innerText(), /预览服务连接中断/);
    const failedChecks = (await receipts()).length;
    await page.evaluate(() => redrawPlayback());
    assert.equal(await card.count(), 1);
    assert.equal((await receipts()).length, failedChecks);
    // The compact card still hands the file to the system browser, even though
    // the page cannot be previewed inside Yan.
    await card.locator('.playback-external').evaluate(b => b.click());
    await app.evaluate(async () => {
      for (let i=0; i<100 && playbackCalls.at(-1)?.action !== 'external'; i++) await new Promise(r => setTimeout(r,10));
      if (playbackCalls.at(-1)?.action !== 'external') throw new Error('external open did not reach IPC');
    });
    const recovered = (await receipts()).length;
    assert.deepEqual((await receipts()).at(-1), {action:'external', sessionId:'preview-B', links:['C:/work/index.htm']});
    await page.evaluate(() => redrawPlayback());
    assert.equal(await card.count(), 1);
    assert.equal((await receipts()).length, recovered);
    // A reply that cannot name one page shows no card at all.
    await page.evaluate(link => renderMessages([{role:'assistant', content:link + '\n<!-- yan-preview {oops'}]), plainLink);
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 100)));
    assert.equal(await page.locator('#messages .preview-playback').count(), 0);
    assert.equal(await page.locator('.preview-playback-note').count(), 0);
    assert.equal(await page.locator('#messages a.agent-output-link').count(), 1);
    assert.equal((await receipts()).length, recovered);
    const bridgeProbe = await page.evaluate(async (final) => {
      const frame = document.createElement('iframe');
      const loaded = new Promise(resolve => { frame.onload = resolve; });
      frame.src = 'about:blank'; document.body.appendChild(frame); await loaded;
      try {
        const script = frame.contentDocument.createElement('script');
        script.src = new URL('preview-playback.js', location.href).href;
        await new Promise((resolve, reject) => { script.onload = resolve; script.onerror = reject; frame.contentDocument.head.appendChild(script); });
        const body = frame.contentDocument.body;
        frame.contentWindow.YanPreviewPlayback.bind(body, final, 'preview-B', () => 'preview-B');
        await new Promise(resolve => setTimeout(resolve, 0));
        return { name: body.querySelector('.playback-name')?.textContent,
          covers: body.querySelectorAll('.playback-cover').length,
          status: body.querySelectorAll('[role=status]').length,
          external: body.querySelectorAll('.playback-external').length };
      } finally { frame.remove(); }
    }, final);
    assert.deepEqual(bridgeProbe, {name:'index.html', covers:0, status:0, external:1});
    console.log('PASS renderer: historical delivery links, final-only scope, IPC failure/retry, redraw, malformed declaration, ask merge and session ownership');
  } finally {
    try { await app?.close(); } finally { fs.rmSync(profile,{recursive:true,force:true,maxRetries:6,retryDelay:200}); }
  }
})().catch(error => {console.error(error); process.exitCode=1;});
