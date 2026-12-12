const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),http=require('node:http');
const {_electron}=require('playwright');
const root=path.resolve(__dirname,'..'),profile=fs.mkdtempSync(path.join(os.tmpdir(),'yan-first-frame-'));
const server=http.createServer((req,res)=>res.end('<html style="background:rgb(23,123,83);height:100%"><title>First frame</title><button style="margin:40px;padding:20px">Agent target</button></html>'));
(async()=>{let app;try{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url=`http://127.0.0.1:${server.address().port}`;
 app=await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env:{...process.env,YAN_E2E_MODE:'1',YAN_E2E_USER_DATA_DIR:profile}});
 const page=await app.firstWindow();await page.waitForFunction(()=>window.__YAN_APP_READY__);
 await page.evaluate(async()=>{window.YanStartupHello?.skip();const s=await api.createSession(true,'');s.messages=[{role:'user',content:'first frame'}];await api.saveSession(s);await loadSession(s.id);closeRightSidebar();});
 for(const mode of ['manual-placeholder','hidden','open','fullscreen']){
  await page.evaluate(mode=>{state.config.browser.agentExposure=mode==='manual-placeholder'?'manual':'always';if(mode==='manual-placeholder')openRightSidebarTool('browser');if(mode==='hidden')closeRightSidebar();if(mode==='fullscreen'){setBrowserFocusMode(true);fullChatSelected=true;syncFullChatTab();}},mode);
  const run='frame-'+mode;
  const opened=await page.evaluate(({url,run})=>executeBrowserAgentCommand({action:'open',params:{yan_run_id:run,url_or_path:url}}),{url,run});assert.equal(opened.ok,true,JSON.stringify(opened));
  await page.waitForTimeout(350);
  const rect=await page.evaluate(id=>{const c=browserTabControllers.get(id),r=c.webview.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),width:Math.floor(r.width),height:Math.floor(r.height),active:c.root.className,inert:c.root.inert};},opened.tabId);
  assert.ok(rect.width>0 && rect.height>0 && !rect.inert,JSON.stringify({mode,rect}));
  const pixel=await app.evaluate(async({BrowserWindow},r)=>{const win=BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/index.html'));const img=await win.webContents.capturePage({x:r.x+Math.floor(r.width/2),y:r.y+Math.floor(r.height/2),width:10,height:10});return [...img.toBitmap().subarray(0,4)];},rect);
  console.log(mode,rect,pixel);assert.deepEqual(pixel.slice(0,3),[83,123,23]);
  const snap=await page.evaluate(run=>executeBrowserAgentCommand({action:'snapshot',params:{yan_run_id:run}}),run);
  const ref=snap.items.find(x=>x.name==='Agent target').ref;
  const hover=await page.evaluate(({run,ref})=>executeBrowserAgentCommand({action:'hover',params:{yan_run_id:run,ref}}),{run,ref});assert.equal(hover.ok,true);
  await page.waitForFunction(id=>{const c=browserTabControllers.get(id);return getComputedStyle(c.agentCursor).opacity==='1'&&getComputedStyle(c.agentTakeover).visibility==='visible';},opened.tabId,{timeout:3000});
  const stableStrip=await page.evaluate(async({run,id})=>{
   const before=document.querySelector(`[data-rs-tab-unit="${id}"]`);
   await executeBrowserAgentCommand({action:'release',params:{yan_run_id:run}});
   const c=browserTabControllers.get(id);
   return {same:before===document.querySelector(`[data-rs-tab-unit="${id}"]`),cursorHidden:!c.agentCursor.classList.contains('visible'),active:c.root.classList.contains('active')};
  },{run,id:opened.tabId});
  assert.deepEqual(stableStrip,{same:true,cursorHidden:true,active:true});
 }
 await page.evaluate(()=>{setBrowserFocusMode(false);state.config.browser.agentExposure='manual';openRightSidebarTool('browser');closeRightSidebar();});
 const background=await page.evaluate(url=>executeBrowserAgentCommand({action:'open',params:{yan_run_id:'manual-hidden',url_or_path:url}}),url);
 assert.equal(background.ok,true);
 assert.equal(await page.evaluate(()=>document.getElementById('app').classList.contains('rs-hidden')),true,'manual mode must not open a closed sidebar');
 await page.evaluate(()=>setRightSidebarOpen(true));
 assert.equal(await page.evaluate(id=>browserTabControllers.get(id).root.classList.contains('active'),background.tabId),true);
 const selected=background.tabId;
 const other=await page.evaluate(url=>executeBrowserAgentCommand({action:'open',params:{yan_run_id:'manual-other',url_or_path:url}}),url);
 assert.equal(other.ok,true);
 assert.equal(await page.evaluate(()=>activeRightSidebarTab),selected,'a different live page must retain selection');
 console.log('PASS first host frame without tab click; Agent blue pointer visible on hover');
}finally{await app?.close();server.closeAllConnections();server.close();fs.rmSync(profile,{recursive:true,force:true});}})().catch(e=>{console.error(e);process.exitCode=1});
