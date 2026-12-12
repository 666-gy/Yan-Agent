'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
process.env.PW_CHROMIUM_ATTACH_TO_OTHER = '1';
const { _electron: electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  fs.mkdirSync(path.join(root, '.yanagent', 'evidence'), { recursive: true });
  const temp = fs.mkdtempSync(path.join(root, '.yanagent', 'nested-nav-'));
  let app;
  const errors = [];
  try {
    const data = path.join(temp, 'YanData');
    fs.mkdirSync(path.join(data, 'sessions'), { recursive: true });
    const parent = 'sess_nav_parent', other = 'sess_nav_other';
    const titles = ['检查首包状态', '验证独立子会话标签'];
    const children = titles.map((title, i) => ({ title, id: `sess_nav_child${i}`, status: 'ready' }));
    const jobs = children.map(({ id }, i) => ({ id: `job${i}`, sessionId: id, groupId: 'nav', kind: 'child', status: 'draft', requestKey: 'dispatch-nav', prompt: '待用户确认' }));
    const group = { id: 'nav', parentId: parent, children };
    fs.writeFileSync(path.join(data, 'nested-sessions.json'), JSON.stringify({ version: 1, groups: [group], jobs }));
    const timeline = [
      { type: 'tool_call', callId: 'dispatch-nav', name: 'yan_session_nested_sessions', args: { operation: 'dispatch', request_key: 'dispatch-nav', tasks: titles.map(title => ({ title, prompt: title })) } },
      { type: 'tool_result', callId: 'dispatch-nav', name: 'yan_session_nested_sessions', ok: true,
        output: JSON.stringify({ group: { ...group, children: children.map(c => ({ ...c, jobs: jobs.filter(j => j.sessionId === c.id) })) }, created: children.map(c => c.id) }) },
      { type: 'text', stage: 'summary', content: '已经派发子会话，请确认模型后开始。' }
    ];
    for (const [id, title, nested] of [[parent, '源任务'], [other, '无关任务'], ...children.map(c => [c.id, c.title, { parentId: parent, groupId: 'nav' }])]) {
      const messages = nested ? [] : [{ role: 'user', content: title, ts: 1 }];
      if (id === parent) messages.push({ role: 'assistant', content: '已经派发子会话，请确认模型后开始。', ts: 2,
        agentRun: { runId: 'parent-run', status: 'done', timeline, todos: [], startedAt: 1, completedAt: 2 } });
      fs.writeFileSync(path.join(data, 'sessions', `${id}.json`), JSON.stringify({ id, title, workspace: temp, createdAt: 1, updatedAt: 2, nested, messages }));
    }
    const env = { ...process.env, YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: temp };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
    const page = await app.firstWindow();
    page.on('pageerror', error => { errors.push(error.message); console.error('RENDERER:', error.message); });
    page.on('console', msg => { if (msg.type() === 'error') console.error('CONSOLE:', msg.text()); });
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(async id => { window.YanStartupHello?.skip(); await loadSession(id); }, parent);
    const rows = page.locator('#messages .agent-nested-session-status');
    await rows.first().waitFor({ state: 'visible' });
    assert.equal(await page.locator('#nestedTaskNav, #nestedTaskList').count(), 0, 'old shortcut and picker are removed');
    assert.equal(await page.locator('#nestedReturnParent, [name="nestedSessionsStyle"]').count(), 0);
    assert.equal(await page.locator('#sessionList .nested-session-child').count(), 0);
    for (const child of children) assert.equal(await page.locator('#sessionList [data-id="' + child.id + '"]').count(), 0);
    assert.deepEqual(await rows.allTextContents(), titles.map(title => `${title} 子会话 已发出 · 待开始`));
    assert.equal(await rows.locator('svg').count(), 2);
    assert.equal(await page.locator('#messages .agent-work-batch:visible').count(), 0, 'entries remain outside collapsed work history');
    const guestEval = (id, expression) => app.evaluate(async ({ webContents }, { id, expression }) => {
      let guest;
      for (const w of webContents.getAllWebContents().filter(w => w.getType() === 'webview')) {
        if (await w.executeJavaScript('window.yan?.nestedPanelSessionId').catch(() => '')) {
          if (await w.executeJavaScript('window.yan.nestedPanelSessionId') === id) { guest = w; break; }
        }
      }
      return guest ? guest.executeJavaScript(expression) : null;
    }, { id, expression });
    const ready = async id => {
      for (let i = 0; i < 150; i++) {
        if (await guestEval(id, 'window.__YAN_APP_READY__ === true')) return;
        await new Promise(r => setTimeout(r, 100));
      }
      console.error(await app.evaluate(async ({webContents}) => Promise.all(webContents.getAllWebContents().map(async w => ({id:w.id,type:w.getType(),url:w.getURL(),args:w.getLastWebPreferences().additionalArguments,preload:w.getLastWebPreferences().preload,body:await w.executeJavaScript('JSON.stringify({id:window.yan?.nestedPanelSessionId,ready:window.__YAN_APP_READY__,body:document.body?.innerText.slice(-6000)})').catch(e=>e.message)})))));
      throw Error('Child did not boot: ' + id);
    };
    await rows.first().focus(); await page.keyboard.press('Enter');
    await ready(children[0].id);
    assert.equal(await page.evaluate(() => state.currentSession.id), parent);
    assert.equal(await page.locator('[data-rs-tab-type="nested-session"]').count(), 1);
    assert.equal(await guestEval(children[0].id, 'state.currentSession.id'), children[0].id);
    const visible = selector => '(function(){ const e=document.querySelector(' + JSON.stringify(selector) + '); return !!e && e.getBoundingClientRect().height > 0 && getComputedStyle(e).visibility !== "hidden"; })()';
    for (const selector of ['#taskBar', '#sidebar', '#rightSidebar', '.titlebar']) assert.equal(await guestEval(children[0].id, visible(selector)), false, selector);
    for (let i=0; i<50 && !await guestEval(children[0].id, visible('#nestedStartGate')); i++) await new Promise(r=>setTimeout(r,100));
    for (const selector of ['#composerInput', '#nestedStartGate']) assert.equal(await guestEval(children[0].id, visible(selector)), true, selector);
    await rows.first().click();
    assert.equal(await page.locator('[data-rs-tab-type="nested-session"]').count(), 1, 'deduplicated');
    await page.evaluate(async () => { state.config.nestedSessions = await api.nestedPreferences({ enabled: true, style: 'grid' }); });
    await rows.last().click(); await ready(children[1].id);
    assert.equal(await page.locator('[data-rs-tab-type="nested-session"]').count(), 2);
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => w.webContents.getURL().includes('index.html')).length), 1, 'no child BrowserWindows');
    assert.equal(await page.evaluate(() => state.config.nestedSessions.style), 'panel');
    await guestEval(children[0].id, 'window.__panelMarker = "first"');
    assert.equal(await guestEval(children[1].id, 'window.__panelMarker || ""'), '', 'independent renderer state');
    await page.evaluate(id => loadSession(id), other);
    assert.equal(await rows.count(), 0);
    assert.equal(await page.locator('[data-rs-tab-type="nested-session"]').count(), 0);
    await page.evaluate(id => loadSession(id), parent);
    assert.equal(await page.locator('[data-rs-tab-type="nested-session"]').count(), 2, 'tabs restored per parent');

    const notify = async (status, hasUpdate = false, target = parent) => {
      await app.evaluate(({ BrowserWindow }, navigation) => {
        const main = BrowserWindow.getAllWindows().find(w => !w.webContents.getURL().includes('nestedSession='));
        main.webContents.send('nested:changed', { id: 'sess_nav_child0', live: true, navigation });
      }, { parentId: target, activity: children.map(c => ({ ...c, jobs: [{ requestKey: 'dispatch-nav', status, hasUpdate }] })) });
    };
    for (const [status, hasUpdate, label] of [['running', false, '已开始'], ['running', true, '有了更新'], ['done', false, '已完成'], ['failed', false, '失败'], ['interrupted', false, '已中断'], ['cancelled', false, '已取消']]) {
      await notify(status, hasUpdate);
      await rows.first().getByText(`${titles[0]} 子会话 ${label}`, { exact: true }).waitFor();
      assert.equal(await rows.count(), 2, 'lifecycle updates do not duplicate entries');
    }
    await notify('running', true, other);
    assert.ok((await rows.first().textContent()).endsWith('已取消'), 'ignores another parent’s snapshot');
    await notify('done');
    await rows.first().getByText(`${titles[0]} 子会话 已完成`, { exact: true }).waitFor();
    fs.writeFileSync('.yanagent/evidence/nested-sessions-inline.png', Buffer.from(await app.evaluate(async ({BrowserWindow}) => { const w=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('index.html')); return (await w.webContents.capturePage()).toPNG().toString('base64'); }), 'base64'));
    await rows.first().click();
    assert.equal(await rows.count(), 2, 'finished entries persist');
    assert.equal(await guestEval(children[0].id, 'window.__panelMarker'), 'first');
    await page.locator('[data-rs-close-tab="nested-' + children[0].id + '"]').click();
    assert.equal(await page.locator('[data-rs-tab-type="nested-session"]').count(), 1);
    await rows.first().click(); await ready(children[0].id);
    assert.equal(await guestEval(children[0].id, 'state.currentSession.id'), children[0].id);
    // Reload must rebuild entries from the saved tool transcript, without a live parent run.
    await page.reload(); await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(id => loadSession(id), parent);
    await rows.first().waitFor({ state: 'visible' });
    assert.deepEqual(await rows.allTextContents(), titles.map(title => `${title} 子会话 已发出 · 待开始`));
    assert.deepEqual(errors, []);
    console.log('PASS inline lifecycle, panel tabs, chat-only layout, legacy migration, scoped navigation, close/reopen and history');
  } finally {
    await app?.close(); fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
