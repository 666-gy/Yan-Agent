'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {_electron}=require('playwright');
const {createIntelligentUi}=require('../lib/intelligent-ui-creator');
const code=`root = Stack([TextContent("选择方案"), Select("plan", [SelectItem("basic", "基础"), SelectItem("pro", "专业"), SelectItem("team", "团队")], "请选择", null, $plan), TextContent("当前：" + $plan)])
$plan = "basic"`;
(async()=>{
 const profile=fs.mkdtempSync(path.join(os.tmpdir(),'yan-iu-menu-'));let app;
 try{
  require('./helpers/intelligent-ui-profile.cjs')(profile);
  app=await _electron.launch({executablePath:require('electron'),args:[process.cwd()],env:{...process.env,YAN_E2E_MODE:'1',YAN_E2E_USER_DATA_DIR:profile}});
  const page=await app.firstWindow();
  await page.setViewportSize({width:1100,height:900});
  await page.waitForFunction(()=>window.__YAN_APP_READY__&&window.YanIntelligentUi);
  const active={intelligentUiAllowed:true},task_id='menu-test';
  createIntelligentUi(active,task_id,{task_id,action:'start',title:'菜单回归',purpose:'选择方案',placement:'final'});
  const args={task_id,action:'render',format:'openui',code};
  const result=createIntelligentUi(active,task_id,args);
  await page.evaluate(async({args,result})=>{
   if(!state.currentSession)await newSession();setEmptyState(false);
   const body=appendMessage('assistant','').querySelector('.msg-body');body.id='menu-test';
   window.menuTimeline=[{type:'tool_call',callId:'menu-render',name:'yan_session_intelligent_ui_creator',args},{type:'tool_result',callId:'menu-render',ok:true,output:JSON.stringify(result)}];
   window.menuBody=body;
   window.menuItem=YanIntelligentUi.fromCall({args},{ok:true,output:JSON.stringify(result)},'done');
   renderAgentRunBody(body,{status:'done',summaryStarted:true,timeline:menuTimeline,modelId:'deepseek-v4'});
  },{args,result});
  const ui=page.frameLocator('#menu-test .intelligent-ui-frame').frameLocator('iframe');
  const trigger=ui.getByRole('combobox',{includeHidden:true});
  await trigger.waitFor({timeout:20000});
  await ui.locator('body').evaluate(()=>{
   window.menuEvents=[];
   for(const type of ['resize','blur'])addEventListener(type,()=>menuEvents.push({type,height:innerHeight,body:document.body.offsetHeight,scroll:document.body.scrollHeight}));
  });
  await trigger.click();
  // Allow the host's resize messages and the component's effects to settle.
  await page.waitForTimeout(600);
  assert.equal(await trigger.getAttribute('aria-expanded'),'true','menu stays open after host sizing');
  assert.deepEqual(await ui.locator('body').evaluate(()=>window.menuEvents),[],'opening a menu does not resize or blur the sandbox');
  await page.evaluate(()=>renderAgentRunBody(menuBody,{status:'done',summaryStarted:true,timeline:menuTimeline,modelId:'deepseek-v4'}));
  assert.equal(await trigger.getAttribute('aria-expanded'),'true','timeline refresh preserves the open menu');
  await ui.getByRole('option',{name:'专业',exact:true}).click();
  await ui.getByText('当前：pro',{exact:true}).waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'),'false');
  await page.waitForFunction(()=>JSON.parse(localStorage.getItem('yan.intelligent-ui.state.v1')||'[]').some(record=>JSON.parse(record.json).values?.$plan==='pro'));
  // Reopen history and exercise the same popup at narrow and wide sizes in both themes.
  await page.evaluate(()=>{const panel=YanIntelligentUi.create();menuBody.replaceChildren(panel);YanIntelligentUi.update(panel,menuItem);});
  await ui.getByText('当前：pro',{exact:true}).waitFor();
  const panel=page.locator('#menu-test .intelligent-ui-output');
  for(const theme of ['light','dark']){
   await page.evaluate(theme=>{document.documentElement.dataset.theme=theme;YanIntelligentUi.update(document.querySelector('#menu-test .intelligent-ui-output'),menuItem);},theme);
   await ui.getByText('当前：pro',{exact:true}).waitFor();
   for(const width of [320,760]){
    await panel.evaluate((el,width)=>el.style.width=width+'px',width);
    await trigger.focus();await trigger.press('ArrowDown');
    await page.waitForTimeout(300);
    assert.equal(await trigger.getAttribute('aria-expanded'),'true',theme+' '+width+'px keyboard menu stays open');
    assert.ok(await ui.getByRole('listbox').evaluate(el=>{const box=el.getBoundingClientRect();return box.top>=0&&box.bottom<=innerHeight+1;}),'options remain inside the iframe');
    await ui.getByRole('listbox').press('Escape');
    assert.equal(await trigger.getAttribute('aria-expanded'),'false','Escape closes normally');
    await trigger.press('ArrowDown');
    await ui.getByRole('option',{name:'专业',exact:true}).waitFor();
    await ui.locator(':focus').press('Home');
    await ui.locator(':focus').press('ArrowDown');
    await ui.locator(':focus').press('Enter');
    await ui.getByText('当前：pro',{exact:true}).waitFor();
    assert.equal(await trigger.getAttribute('aria-expanded'),'false','keyboard selection closes normally');
   }
  }
  console.log('PASS menu opening, mouse/keyboard selection, Escape, timeline refresh, persistence, light/dark and 320/760px.');
 }finally{
  await app?.close();await fs.promises.rm(profile,{recursive:true,force:true,maxRetries:30,retryDelay:200}).catch(()=>{});
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
