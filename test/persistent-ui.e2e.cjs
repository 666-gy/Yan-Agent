'use strict';
// No desktop config, private workspace, credentials or external model endpoint.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { _electron } = require('playwright');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-per-ui-'));
const workspace = path.join(profile, 'workspace');
fs.mkdirSync(workspace);
const model = 'gpt-6.3-astra', other = 'gpt-6.2-astra', requests = [];
let rejectClock = false;
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({object:'list', data:[model,other].map(id => ({id,object:'model'}))}));
  }
  const chunks = []; for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks));
  const per = body.reasoning?.experimental?.persistent;
  requests.push({ url:req.url, model:body.model, per, effort:body.reasoning?.effort, clock:body.tools?.some(t => t.type === 'clock') });
  if (per && rejectClock) {
    res.writeHead(400, {'content-type':'application/json'});
    return res.end(JSON.stringify({error:{message:'status_code=400, Unsupported tool type: clock',type:'invalid_request_error'}}));
  }
  const output = per ? [{type:'reasoning_deadline',id:'rd_local',reason:'activated',deadline:new Date(Date.now()+3600000).toISOString()}] : [];
  const item = {type:'message',role:'assistant',id:'msg_local',status:'completed',phase:'final_answer',content:[{type:'output_text',text:'PER_UI_OK',annotations:[]}]};
  const output_index = output.length;
  output.push(item);
  res.writeHead(200, {'content-type':'text/event-stream'});
  const frame = event => res.write(`data: ${JSON.stringify(event)}\n\n`);
  frame({type:'response.output_item.added',output_index,item:{...item,content:[]}});
  frame({type:'response.output_text.delta',output_index,item_id:item.id,content_index:0,delta:'PER_UI_OK'});
  frame({type:'response.output_item.done',output_index,item});
  frame({type:'response.completed',response:{id:'resp_local',model,created_at:1,status:'completed',output,usage:{input_tokens:12,output_tokens:1}}});
  res.end();
});
(async () => {
  let app;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = {...process.env, YAN_E2E_MODE:'1',YAN_E2E_USER_DATA_DIR:profile,YAN_DISABLE_SINGLE_INSTANCE:'1'};
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({executablePath:require('electron'),args:[root],cwd:root,env});
    const page = await app.firstWindow(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(12000);
    await page.waitForFunction(() => window.__YAN_APP_READY__ && state.currentSession, null, {timeout:60000});
    await page.evaluate(async ({baseUrl,model,other}) => {
      const result = await api.connectionsSave({name:'PER fixture',preset:'gptl',apiFormat:'responses',baseUrl,apiKey:'fixture-only',manualModelId:model,customModels:[model,other],modelFlags:{[model]:{enabled:true,audioInput:true,videoInput:true},[other]:{enabled:true}}});
      if (!result.ok) throw new Error(result.error);
      await api.setConnectionEnabled(result.connection.id,true);
      state.config = await api.getConfig();
    },{baseUrl:`http://127.0.0.1:${server.address().port}/v1`,model,other});
    // No settings dialog or connection-level opt-in. Start at the ordinary max slider.
    const info = await page.evaluate(async ({model,workspace}) => {
      const session = await api.createSession(true,workspace);
      await loadSession(session.id);
      const {models} = await api.listQuickModels();
      if (!models.some(m=>m.id===model)) throw new Error('fixture not found: '+JSON.stringify(models.map(m=>m.id)));
      await selectTaskModel(models.find(m=>m.id===model));
      await selectReasoningSpeed('max',{notify:false});
      window.__per = {events:[],completed:null};
      api.onOpenCodeEvent(({event}) => { if (event.type==='yan.work.state') window.__per.events.push(event.data.state); });
      api.onOpenCodeCompleted(detail => { window.__per.completed = {status:detail.result?.status,error:detail.result?.error}; });
      return {global:state.config.api.reasoningSpeed,eligible:canUsePersistent(),selection:getAgentModelSelection(),preset:state.currentSession.agentPreset};
    },{model,workspace});
    assert.equal(info.eligible,true,JSON.stringify(info));
    const pill = page.locator('#modelPill'), slider = page.locator('#reasoningSpeedSlider');
    const dots = page.locator('#reasoningSpeedSliderShell .reasoning-speed-dots i');
    const route = page.locator('#modelQuickRouteReasoning');
    await page.emulateMedia({reducedMotion:'no-preference'});
    await pill.click();
    await slider.waitFor();
    await page.locator('#modelQuickMenu[aria-busy="false"]').waitFor();
    await page.locator('#modelQuickMenu').evaluate(el => el.getAnimations().forEach(animation => animation.finish()));
    assert.equal(await page.locator('#persistentReasoningToggle').count(),0);
    assert.equal(await dots.count(),6);
    assert.equal(await slider.inputValue(),'80');
    assert.equal(await page.evaluate(() => connectionModelCapsMarkup({}).includes('data-model-cap="persistent"')),false);
    assert.equal(await page.evaluate(() => canUsePersistent({modelId:'6.3-Astra'})),true);
    assert.equal(await page.evaluate(() => canUsePersistent({modelId:'gpt-6.3-astra-mini',name:'gpt-6.3-astra'})),false);
    assert.equal(await page.evaluate(() => canUsePersistent(getAgentModelSelection(),{agentPreset:'minimal'})),false);
    const waitForMode = mode => page.waitForFunction(mode => !modelQuickSaving && getReasoningSpeedMode() === mode, mode);
    async function dragTo(value, mode) {
      const box = await slider.boundingBox();
      // Follow the 24px thumb, including the two endpoints of the usable track.
      const x = percent => box.x + 12 + (box.width - 24) * percent / 100;
      const y = box.y + box.height / 2;
      await page.mouse.move(x(Number(await slider.inputValue())), y);
      await page.mouse.down();
      await page.mouse.move(x(value), y, {steps:8});
      assert.equal(await page.locator('#reasoningSpeedSliderShell').getAttribute('data-mode'),mode);
      assert.equal((await slider.boundingBox()).y,box.y,'the slider should not jump during preview');
      await page.mouse.up();
      await waitForMode(mode);
      assert.equal(await slider.inputValue(),String(value));
      assert.equal(await slider.isVisible(),true);
    }
    const effect = () => page.locator('#reasoningSpeedSliderShell .reasoning-speed-fluid').evaluate(el => {
      const layer = pseudo => {
        const style = getComputedStyle(el,pseudo);
        return [style.animationName, style.animationDuration, style.backgroundImage, style.filter];
      };
      return [layer('::before'), layer('::after'), getComputedStyle(el.parentElement).boxShadow];
    });
    const maxEffect = await effect();
    assert.deepEqual(maxEffect[0].slice(0,2),['modelReasoningNebulaFlow','1.8s']);
    assert.deepEqual(maxEffect[1].slice(0,2),['modelReasoningStardust','2.6s']);
    await dragTo(100,'persistent');
    assert.deepEqual(await effect(),maxEffect);
    assert.equal(await slider.getAttribute('aria-valuetext'),'Persistent');
    for (const label of [route, page.locator('#modelPillSpeed')]) {
      assert.equal(await label.innerText(),'Persistent');
      assert.equal(await label.evaluate(el => el.scrollWidth <= el.clientWidth),true,'show the full mode name');
    }
    await dragTo(80,'max');
    await dragTo(100,'persistent');
    await slider.press('ArrowLeft');
    await waitForMode('max');
    assert.equal(await slider.inputValue(),'80');
    await slider.press('ArrowRight');
    await waitForMode('persistent');
    assert.equal(await slider.inputValue(),'100');
    assert.equal(await page.evaluate(() => {
      mountSideChatComposer();
      renderSideChatControls();
      return sideChatElement('reasoningSpeedSliderShell').querySelectorAll('.reasoning-speed-dots i').length;
    }),5);
    assert.notEqual(await page.evaluate(() => getSideChatReasoningMode()),'persistent');
    assert.equal(await page.evaluate(() => reasoningModeFromProgress(1)), 'max');
    assert.equal(await page.evaluate(async () => (await api.getConfig()).api.reasoningSpeed),info.global);
    assert.equal(requests.length,0);
    await pill.click();
    await page.locator('#composerInput').fill('Local fixture check');
    await page.locator('#sendBtn').click();
    try { await page.waitForFunction(()=>window.__per.completed, null, {timeout:30000}); }
    catch (e) { console.log(await page.evaluate(()=>({events:window.__per.events,tail:document.body.innerText.slice(-400)})), errors); throw e; }
    const run = await page.evaluate(()=>window.__per);
    assert.equal(run.completed.status,'done',JSON.stringify(run));
    assert.deepEqual(requests.filter(r=>r.per),[{url:'/v1/responses',model,per:{deadline:'24h'},effort:undefined,clock:true}]);
    assert.deepEqual(run.events,['active']);
    rejectClock = true;
    await page.waitForFunction(() => !isCurrentSessionExecutionActive());
    await page.evaluate(() => {window.__per = {events:[],completed:null};});
    await page.locator('#composerInput').fill('Local clock rejection check');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(()=>window.__per.completed,null,{timeout:30000});
    const failed = await page.evaluate(()=>window.__per);
    assert.equal(failed.completed.status,'error',JSON.stringify(failed));
    assert.match(failed.completed.error,/托管时钟.*最高/);
    assert.deepEqual(failed.events,['clock_rejected']);
    assert.equal(requests.filter(r=>r.per).length,2);
    assert.equal(await page.evaluate(()=>getReasoningSpeedMode()),'persistent');
    await page.waitForFunction(() => !isCurrentSessionExecutionActive());
    await page.getByText(/托管时钟.*最高/).first().waitFor({state:'visible'});
    await pill.click();
    await page.locator('#modelQuickModelRoute').click();
    await page.locator(`#modelQuickList [data-model-picker-model="${other}"]`).click();
    await page.waitForFunction(id => !modelPickerSaving && getAgentModelSelection().modelId === id,other);
    await slider.waitFor();
    assert.equal(await dots.count(),5);
    assert.equal(await slider.inputValue(),'25');
    assert.equal(await page.evaluate(()=>getReasoningSpeedMode()),'medium');
    await dragTo(100,'max');
    await page.locator('#modelQuickModelRoute').click();
    await page.locator(`#modelQuickList [data-model-picker-model="${model}"]`).click();
    await page.waitForFunction(id => !modelPickerSaving && getAgentModelSelection().modelId === id,model);
    await slider.waitFor();
    assert.equal(await dots.count(),6);
    assert.equal(await slider.inputValue(),'80');
    assert.equal(await page.evaluate(()=>getReasoningSpeedMode()),'max');
    assert.deepEqual(errors,[]);
    console.log('PASS: Electron Astra selector without settings, six-stop Persistent drag, purple animation, keyboard, side chat isolation, local Responses + deadline, clock rejection without silent downgrade, model switch and reset');
  } catch (error) { console.error(requests); throw error; }
  finally {
    await app?.close(); server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
    fs.rmSync(profile,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
