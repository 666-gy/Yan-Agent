'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { _electron } = require('playwright');
const root = path.resolve(__dirname, '..');
const evidence=path.join(root,'output/playwright/browser-collaboration');
fs.mkdirSync(evidence,{recursive:true});
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-collaboration-'));
const fixture = pathToFileURL(path.join(__dirname, 'fixtures/browser-agent.html')).href;
const icon = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="red"/></svg>');
let app, page, tab, guestId;
const command = (action, params = {}, runId = 'collaboration') => page.evaluate(({action,params,runId}) =>
  executeBrowserAgentCommand({action,params:{...params,yan_run_id:runId}}), {action,params,runId});
const guest = expression => page.evaluate(({tab,expression}) => browserTabControllers.get(tab).webview.executeJavaScript(expression), {tab,expression});
const native = inputs => app.evaluate(({webContents, BrowserWindow},{guestId,inputs}) => {
  const wc = webContents.fromId(guestId);
  const win = BrowserWindow.fromWebContents(wc.hostWebContents);
  win.show(); win.focus(); wc.focus();
  for (const input of inputs) wc.sendInputEvent(input);
}, {guestId,inputs});
const quiet = async () => {
  const deadline=Date.now()+5000;
  while ((await page.evaluate(id=>window.yan.browserCollaboration(id),guestId)).busy) {
    assert.ok(Date.now()<deadline,'user input should settle');
    await new Promise(resolve=>setTimeout(resolve,50));
  }
};
const observe = async () => { await quiet(); const result = await command('snapshot'); assert.equal(result.ok,true,JSON.stringify(result)); return result; };
const find = (snapshot, name) => { const item = snapshot.items.find(x => x.name === name); assert.ok(item, name); return item.ref; };
const pin = () => page.evaluate(tab => {
  const unit = document.querySelector(`[data-rs-tab-unit="${tab}"]`);
  return !!unit?.querySelector('[data-keyline-icon="cursor-click"]');
}, tab);
(async () => {
  try {
    app = await _electron.launch({ executablePath: require('electron'), args:[root], cwd:root,
      env:{...process.env,YAN_E2E_MODE:'1',YAN_E2E_USER_DATA_DIR:userData} });
    page = await app.firstWindow();
    await page.waitForFunction(() => typeof executeBrowserAgentCommand === 'function');
    if (await page.locator('#yanStartupHello').count()) {
      await page.locator('#yanStartupHello .hello-enter').click();
      await page.locator('#yanStartupHello').waitFor({state:'detached'});
    }
    const opened = await command('open',{target_type:'url',url_or_path:fixture});
    assert.equal(opened.ok,true); tab=opened.tabId;
    guestId = await page.evaluate(tab => browserTabControllers.get(tab).webview.getWebContentsId(),tab);
    const initial = await observe();
    const nameRef = find(initial,'Name');
    const state = await page.evaluate(({tab,icon}) => {
      const c=browserTabControllers.get(tab);
      const before=getComputedStyle(c.root.querySelector('[data-browser-action="reload"]')).color;
      updateBrowserTabFavicon(tab,[icon]); renderRightSidebarTabs();
      const overlay=getComputedStyle(c.agentTakeover,'::before');
      return {border:overlay.content, shield:!!c.root.querySelector('.browser-agent-input-shield'),
        label:!!c.root.querySelector('.browser-agent-control-label'), urlDisabled:c.urlInput.disabled,
        color:before, normalColor:getComputedStyle(c.root.querySelector('[data-browser-action="back"]')).color};
    },{tab,icon});
    assert.ok(['none','normal'].includes(state.border));
    assert.equal(state.shield,false); assert.equal(state.label,false); assert.equal(state.urlDisabled,false);
    assert.equal(state.color,state.normalColor); assert.equal(await pin(),true);
    await page.screenshot({path:path.join(evidence,'agent-controlled.png')});
    // User pointer hits the guest, not a transparent overlay; native guest input
    // exercises Chromium's actual trusted input path and the main-process guard.
    const point=await page.evaluate(async tab => {
      const c=browserTabControllers.get(tab);
      const p=await c.webview.executeJavaScript(`(() => {const r=document.getElementById('nameInput').getBoundingClientRect();return {x:r.x+20,y:r.y+12};})()`);
      const r=c.webview.getBoundingClientRect(); const zoom=c.webview.getZoomFactor();
      return {x:Math.round(p.x*zoom),y:Math.round(p.y*zoom),hit:document.elementFromPoint(r.x+p.x*zoom,r.y+p.y*zoom)?.tagName};
    },tab);
    assert.equal(point.hit,'WEBVIEW');
    await native([{type:'mouseDown',x:point.x,y:point.y,button:'left',clickCount:1},{type:'mouseUp',x:point.x,y:point.y,button:'left',clickCount:1}]);
    await native([{type:'keyDown',keyCode:'H'},{type:'char',keyCode:'H'},{type:'keyUp',keyCode:'H'}]);
    await page.waitForFunction(async tab => (await browserTabControllers.get(tab).webview.executeJavaScript('document.getElementById("nameInput").value'))==='H',tab);
    assert.equal((await command('type',{ref:nameRef,text:'Overwrite'})).code,'BROWSER_USER_ACTIVE');
    await quiet();
    const stale=await command('type',{ref:nameRef,text:'Overwrite'});
    assert.equal(stale.code,'BROWSER_USER_CHANGED_PAGE',JSON.stringify({stale,state:await page.evaluate(id=>window.yan.browserCollaboration(id),guestId),editing:await page.evaluate(tab=>browserTabControllers.get(tab).addressEditing,tab)}));
    assert.equal(await guest('document.getElementById("nameInput").value'),'H');
    const updated=await observe();
    assert.equal((await command('type',{ref:find(updated,'Name'),text:'Agent after observing'})).ok,true);
    assert.equal(await guest('document.getElementById("nameInput").value'),'Agent after observing');
    assert.equal((await page.evaluate(id=>window.yan.browserCollaboration(id),guestId)).busy,false,'Agent input is not classified as human');
    // Interrupt a held Agent key. The user wins and cleanup releases the key.
    const held=command('press',{key:'ArrowRight',duration_ms:5000});
    await page.waitForFunction(tab=>browserTabControllers.get(tab).agent.heldKeys.size>0,tab);
    const queued=command('type',{ref:find(updated,'Name'),text:'Must not overwrite human'});
    const interruptedAt=Date.now();
    await native([{type:'keyDown',keyCode:'Z'},{type:'char',keyCode:'Z'},{type:'keyUp',keyCode:'Z'}]);
    const interrupted=await held;
    assert.ok(Date.now()-interruptedAt<1500,'human input interrupts a five-second key hold promptly');
    assert.ok(['BROWSER_USER_ACTIVE','BROWSER_USER_CHANGED_PAGE'].includes(interrupted.code),JSON.stringify(interrupted));
    assert.equal(await page.evaluate(tab=>browserTabControllers.get(tab).agent.heldKeys.size,tab),0);
    assert.equal((await queued).code,'BROWSER_USER_ACTIVE');
    assert.notEqual(await guest('document.getElementById("nameInput").value'),'Must not overwrite human');
    await quiet();
    const revisionBeforeScroll=(await page.evaluate(id=>window.yan.browserCollaboration(id),guestId)).revision;
    await native([{type:'mouseWheel',x:point.x,y:point.y,deltaX:0,deltaY:100,canScroll:true}]);
    const scrollDeadline=Date.now()+3000;
    while ((await page.evaluate(id=>window.yan.browserCollaboration(id),guestId)).revision<=revisionBeforeScroll) {
      assert.ok(Date.now()<scrollDeadline,'physical scrolling invalidates the observation');
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    await quiet();
    await observe();
    // A human gesture also interrupts a drag and releases the synthetic button.
    const dragging=command('pointer',{action:'drag',x:30,y:30,to_x:220,to_y:120});
    await page.waitForFunction(tab=>!!browserTabControllers.get(tab).agent.heldMouse,tab);
    await native([{type:'keyDown',keyCode:'Shift'},{type:'keyUp',keyCode:'Shift'}]);
    const dragInterrupted=await dragging;
    assert.ok(['BROWSER_USER_ACTIVE','BROWSER_USER_CHANGED_PAGE'].includes(dragInterrupted.code),JSON.stringify(dragInterrupted));
    assert.equal(await page.evaluate(tab=>browserTabControllers.get(tab).agent.heldMouse,tab),null);
    // Address editing retains focus across Agent observations and blocks writes.
    await quiet();
    const address=page.locator(`[data-browser-tab-id="${tab}"] [data-browser-role="url"]`);
    await address.fill(fixture+'?human=1');
    await quiet(); await command('snapshot');
    assert.equal(await address.evaluate(el=>document.activeElement===el),true);
    assert.equal((await command('reload')).code,'BROWSER_USER_ACTIVE');
    await address.press('Enter');
    await page.waitForFunction(tab=>browserTabControllers.get(tab).currentUrl.includes('human=1'),tab);
    const navigationDeadline=Date.now()+8000;
    while (!(await guest('location.search === "?human=1" && document.readyState === "complete" && !!document.getElementById("nameInput")'))) {
      assert.ok(Date.now()<navigationDeadline,JSON.stringify(await page.evaluate(tab=>({url:browserTabControllers.get(tab).currentUrl,error:browserTabControllers.get(tab).errorInfo}),tab)));
      await new Promise(resolve=>setTimeout(resolve,50));
    }
    assert.equal(await page.evaluate(tab=>!!browserTabControllers.get(tab).errorInfo,tab),false);
    assert.equal(await pin(),true);
    // Navigation invalidates old refs; user may continue and Agent can reobserve.
    await observe();
    assert.equal((await command('reload')).ok,true);
    assert.equal(await guest('!!document.getElementById("nameInput")'),true);
    assert.equal(await page.evaluate(tab=>!!browserTabControllers.get(tab).errorInfo,tab),false);
    assert.equal(await pin(),true);
    await page.evaluate(({tab,icon})=>updateBrowserTabFavicon(tab,[icon]),{tab,icon});
    // Escape from inside the guest releases control, without a bottom overlay.
    await native([{type:'keyDown',keyCode:'Escape'},{type:'keyUp',keyCode:'Escape'}]);
    await page.waitForFunction(tab=>!browserTabControllers.get(tab).agentControlActive,tab);
    assert.equal(await pin(),false);
    assert.equal(await page.locator(`[data-rs-tab-unit="${tab}"] img.rs-tab-favicon`).getAttribute('src'),icon);
    assert.equal((await command('status')).code,'BROWSER_AGENT_CONTROL_RELEASED');
    await page.screenshot({path:path.join(evidence,'released.png')});
    // A subsequent task can explicitly reuse the same page after cleanup.
    await page.waitForFunction(tab=>!browserTabControllers.get(tab).agentReleasePromise,tab);
    const reused=await command('open',{tab_id:tab},'collaboration-next');
    assert.equal(reused.ok,true); assert.equal(reused.attached,true); assert.equal(await pin(),true);
    await address.focus();
    await address.press('Escape');
    await page.waitForFunction(tab=>!browserTabControllers.get(tab).agentControlActive,tab);
    assert.equal(await page.evaluate(tab=>browserTabControllers.get(tab).addressEditing,tab),false);
    assert.equal(await pin(),false);
    // Empty site favicon restores the default browser icon as well.
    const blank=await command('open',{target_type:'url',url_or_path:fixture},'collaboration-fallback');
    assert.equal(blank.ok,true);
    await page.evaluate(tab=>updateBrowserTabFavicon(tab,[]),blank.tabId);
    await command('release',{},'collaboration-fallback');
    assert.equal(await page.evaluate(tab=>rightSidebarTabIconMarkup(openRightSidebarTabs.find(t=>t.id===tab))===RIGHT_SIDEBAR_TOOLS.browser.icon,blank.tabId),true);
    console.log('PASS browser collaboration: real input, user priority, stale observation rejection, held-key cleanup, URL editing/navigation, icon pin/restore, guest Escape, reuse');
  } finally { await app?.close().catch(()=>{}); fs.rmSync(userData,{recursive:true,force:true}); }
})().catch(e=>{console.error(e);process.exitCode=1;});
