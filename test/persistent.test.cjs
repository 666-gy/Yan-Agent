'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { stageGptlProviderModule, stageResponsesProviderModule } = require('../lib/provider-staging');
const appRoot = path.resolve(__dirname, '..'), modelId = 'gpt-6.3-astra';
const deadline = { type:'reasoning_deadline', id:'rd_test', reason:'activated', deadline:new Date(Date.now()+3600000).toISOString() };
const reasoning = { id:'rs_test', type:'reasoning', summary:[], encrypted_content:'opaque-fixture' };
const call = (name, input, num) => ({ id:'fc_'+num, type:'function_call', name, call_id:'call_'+num, arguments:JSON.stringify(input), status:'completed' });
// Use the mutation actually advertised by this provider (GPT routes can be patch-only).
function writeCall(body,dir,name,content,num) {
  const write=body.tools.find(t=>t.name==='write');
  if(write) return call('write',{[write.parameters.properties.path?'path':'filePath']:path.join(dir,name),content},num);
  const patch=body.tools.find(t=>t.name==='patch');
  const field=Object.keys(patch.parameters.properties)[0];
  return call('patch',{[field]:`*** Begin Patch\n*** Add File: ${name}\n+${content}\n*** End Patch`},num);
}
const message = { id:'msg_test', role:'assistant', type:'message', phase:'final_answer', status:'completed', content:[{type:'output_text', text:'Done', annotations:[]}] };
const checkpoint = { completed:['read file'], decisions:[], uncertainties:['verify'], next:['review evidence'] };
function sse(output, terminal = 'response.completed') {
  const events = [];
  for (const [output_index, item] of output.entries()) {
    events.push({type:'response.output_item.added',output_index,item:{...item, ...(item.type === 'message' ? {content:[]} : item.type === 'function_call' ? {arguments:''} : {})}});
    if (item.type === 'message') events.push({type:'response.output_text.delta',output_index,content_index:0,item_id:item.id,delta:item.content[0].text});
    if (item.type === 'function_call') events.push({type:'response.function_call_arguments.delta',output_index,item_id:item.id,delta:item.arguments});
    events.push({type:'response.output_item.done',output_index,item});
  }
  if (terminal) events.push({type:terminal, response:{id:'resp_fixture',created_at:1,model:modelId,status:terminal.split('.')[1],output,usage:{input_tokens:12,output_tokens:1},incomplete_details:terminal==='response.incomplete'?{reason:'reasoning_deadline_exceeded'}:null}});
  return events.map(x=>`data: ${JSON.stringify(x)}\n\n`).join('');
}
async function fixture(t, handle, options={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'yan-per-')), requests=[],uploads=[];
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir:root });
  const server=http.createServer(async(req,res)=>{
    const data=[]; for await(const chunk of req) data.push(chunk);
    if(req.url==='/v1/files') {
      uploads.push(Buffer.concat(data));
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({id:`file-${uploads.length}`}));return;
    }
    const body=JSON.parse(Buffer.concat(data));
    requests.push({body, url:req.url, marker:req.headers['x-yan-per-turn']});
    const result=handle(body,req.url,requests.length,root);
    if (result instanceof Response) {
      res.writeHead(result.status,Object.fromEntries(result.headers));
      return res.end(await result.text());
    }
    res.writeHead(200,{'content-type':typeof result==='string'?'text/event-stream':'application/json'});
    res.end(typeof result==='string'?result:JSON.stringify(result));
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await adapter.close();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
  const base = {providerId:'fixture',modelId,apiFormat:'responses',gptl:true,apiKey:'fixture',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,
    gptlProviderModule:stageGptlProviderModule({appRoot,dataDir:root}),responsesProviderModule:stageResponsesProviderModule({appRoot,dataDir:root}),...options};
  const run = (params={},emit)=>adapter.run({...base,openCodeConfig:buildOpenCodeConfig(base),workspace:root,reasoningMode:'persistent',runId:'per',prompt:'Read the evidence and verify.',accessMode:'full',...params},emit);
  return {run,requests,root,adapter,uploads};
}
test('real kernel: PER is primary-only, stateless, ordered and does not leak into a normal turn',{timeout:45000},async t=>{
  const output=[deadline, {type:'current_time_reminder',id:'ct_1',current_time:new Date().toISOString()},
    {type:'clock_call',id:'cl_1',call_id:'clock_1'}, {type:'clock_call_output',id:'co_1',call_id:'clock_1',output:new Date().toISOString()}, reasoning,call('todowrite',{todos:[{id:'one',content:'check',status:'completed'}]},1)];
  const {run,requests}=await fixture(t,(_body,_url,n)=>sse(n===1?output:[message]));
  const result=await run();
  assert.equal(result.status,'done',JSON.stringify({error:result.error,count:requests.length,reasoning:requests[0]?.body.reasoning,tools:requests[0]?.body.tools?.map(t=>t.name)}));
  assert.equal(requests.length,2);
  for (const {body,marker} of requests) {
    assert.equal(marker,undefined); assert.equal(body.store,false);
    assert.deepEqual(body.reasoning.experimental.persistent,{deadline:'24h'});
    assert.equal(body.reasoning.effort,undefined); assert.equal(body.reasoning_effort,undefined);
    assert.ok(body.include.includes('reasoning.encrypted_content'));
    assert.deepEqual(body.tools.filter(t=>t.type==='clock'),[{type:'clock'}]);
    assert.ok(body.tools.some(t=>t.name==='rest'));assert.ok(body.tools.some(t=>t.name==='recall'));
  }
  const input=requests[1].body.input;
  assert.deepEqual(input.slice(requests[0].body.input.length,-1),output);
  assert.equal(input.at(-1).type,'function_call_output'); assert.equal(input.at(-1).call_id,'call_1');
  const normal=await run({runId:'regular',reasoningMode:'high',openCodeSessionId:result.openCodeSessionId});
  assert.equal(normal.status,'done',normal.error);
  assert.equal(requests.at(-1).body.reasoning?.experimental,undefined);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body), /opaque-fixture|reasoning_deadline/);
});

test('real kernel: PER retains audio and video across a tool step without re-uploading',{timeout:30000},async t=>{
  const {run,requests,root,uploads}=await fixture(t,(_body,_url,n)=>n===1?
    sse([deadline,reasoning,call('todowrite',{todos:[{id:'media',content:'verify',status:'completed'}]},1)]):
    sse([message]),{capabilities:{audioInput:true,videoInput:true}});
  const attachments=['sample.wav','sample.mp4'].map(name=>{
    const file=path.join(root,name);fs.writeFileSync(file,'fixture '+name);return {path:file,name};
  });
  const result=await run({attachments});
  assert.equal(result.status,'done',result.error);
  assert.equal(uploads.length,2);
  assert.equal(requests.length,2);
  for(const {body} of requests) {
    const parts=body.input.filter(i=>i.role==='user').flatMap(i=>i.content);
    assert.deepEqual(parts.filter(p=>p.file_id).map(p=>[p.type,p.file_id]),[['input_audio','file-1'],['input_video_reference','file-2']]);
    assert.equal(body.tools.filter(t=>t.type==='video_read').length,1);
    assert.equal(body.tools.filter(t=>t.type==='clock').length,1);
    assert.deepEqual(body.reasoning.experimental.persistent,{deadline:'24h'});
  }
});

for (const persistent of [true,false]) test(`real kernel: rest + recall (${persistent?'PER':'normal'})`,{timeout:45000},async t=>{
  let step=0;
  const marker='archive-marker-17';
  const {run,requests,root}=await fixture(t,(body,url,n,dir)=>{
    if (url==='/v1/responses/compact') return { output:[...body.input.filter(i=>i.role==='user'),{type:'compaction',id:'cmp',encrypted_content:'opaque-compact'}] };
    switch (++step) {
      case 1: return sse([...(persistent?[deadline]:[]),call('read',{path:path.join(dir,'evidence.txt')},1)]);
      case 2: return sse([call('rest',{depth:'deep',reason:'phase complete',checkpoint},2)]);
      case 3: return sse([call('recall',{query:'archive-marker'},3)]);
      default: return sse([message]);
    }
  });
  fs.writeFileSync(path.join(root,'evidence.txt'),(marker+' test material\n').repeat(400));
  const result=await run({reasoningMode:persistent?'persistent':'high'});
  const show=()=>JSON.stringify({error:result.error,calls:result.toolCalls.map(c=>[c.name,c.ok,c.output.slice(0,120)]),requests:requests.map(r=>[r.url,JSON.stringify(r.body.input).length])});
  assert.equal(result.status,'done',show());
  const primary=requests.filter(r=>r.url.endsWith('/responses')).map(r=>r.body);
  assert.equal(primary.length,4,show());
  assert.ok(JSON.stringify(primary[1].input).includes(marker),show());
  assert.ok(!JSON.stringify(primary[2].input).includes(marker),show());
  assert.ok(JSON.stringify(primary[2]).length<JSON.stringify(primary[1]).length,show());
  assert.ok(JSON.stringify(primary[3].input).includes(marker),show());
  if (persistent) {
    assert.equal(requests[2].url,'/v1/responses/compact');
    assert.equal(requests[2].body.input.at(-1).call_id,'call_1');
    assert.equal(primary[2].input.at(-1).call_id,'call_2');
    assert.deepEqual(JSON.parse(primary[2].input.at(-2).arguments).checkpoint,checkpoint);
    assert.deepEqual(primary[2].input.find(i=>i.type==='reasoning_deadline'),deadline);
    assert.equal(primary[2].input.find(i=>i.type==='compaction').encrypted_content,'opaque-compact');
  } else assert.match(JSON.stringify(primary[2].input),/r_[a-f0-9]{20}/);
});

const perModule = import('../lib/kernel-v2/plugin/persistent.js');
const stream = (output, end) => new Response(sse(output, end), { headers:{'content-type':'text/event-stream'} });
const wire = 'https://fixture.invalid/v1/responses';
const request = (input = []) => ({body: JSON.stringify({stream:true,model:modelId,input,reasoning:{effort:'medium'},reasoning_effort:'high'})});
const receipt = n => ({type:'function_call_output',call_id:`call_${n}`,output:`receipt ${n}`});
const user = content => ({role:'user',content});

test('PER matches the actual Astra ID without a connection flag and checks the resolved transport', () => {
  const allowed = (opts={}) => {
    const config = buildOpenCodeConfig({providerId:'fixture', modelId, apiFormat:'responses', gptl:true, gptlProviderModule:'file:///gptl.js',
      baseUrl:'https://relay.invalid/v1', ...opts});
    return !!config.provider[opts.providerId || 'fixture'].models[opts.modelId || modelId].yanPersistent;
  };
  for (const id of [modelId, 'GPT-6.3-Astra', '6.3-Astra', 'gpt-6.3-astra-2026-12-11']) {
    assert.equal(allowed({modelId:id}),true,id);
  }
  for (const id of ['gpt-6.2-astra','gpt-6.3-astra-mini','gpt-6.3-sol','my/gpt-6.3-astra','gpt-6x3-astra','gpt-6.30-astra','gpt-6.3-astra-2026-12-11-preview']) {
    assert.equal(allowed({modelId:id,modelName:modelId,capabilities:{persistent:true}}),false,id);
  }
  assert.equal(allowed({baseUrl:'https://api.openai.com/v1',apiFormat:'auto'}),true);
  assert.equal(allowed({baseUrl:'https://api.openai.com.other.net/v1',apiFormat:'auto'}),false);
  assert.equal(allowed({baseUrl:'http://relay.invalid/v1'}),false);
  assert.equal(allowed({baseUrl:'https://user@relay.invalid/v1'}),false);
  assert.equal(allowed({apiFormat:'openai'}),false);
  assert.equal(allowed({providerId:'magpie-runtime'}),false);
});

test('legacy PER flags do not control the selector or change other model settings', () => {
  const {normalizeModelFlags} = require('../lib/connection-presets');
  for (const persistent of [true,false]) {
    const flags = {enabled:true, audioInput:true, videoInput:false, contextWindow:10000};
    assert.deepEqual(normalizeModelFlags({[modelId]:{...flags,persistent}}),{[modelId]:flags});
  }
});

test('real kernel: a relay rejecting clock stops once, and a manual ordinary turn is clean',{timeout:30000},async t=>{
  const {run,requests,root}=await fixture(t,(_body,_url,n)=>n===1?
    Response.json({error:{message:'status_code=400, Unsupported tool type: clock (request id: private-id)',type:'invalid_request_error'}},{status:400}):
    sse([message]),{capabilities:{videoInput:true}});
  const name='sample.mp4',file=path.join(root,name); fs.writeFileSync(file,'fixture video');
  const result=await run({attachments:[{path:file,name}]});
  assert.equal(result.status,'error');
  assert.equal(result.toolCalls.length,0);
  assert.equal(requests.length,1);
  assert.ok(requests[0].body.tools.some(t=>t.type==='clock'));
  assert.ok(requests[0].body.tools.some(t=>t.type==='video_read'));
  assert.match(result.error,/Persistent.*Unsupported tool type: clock.*Responses.*最高/);
  assert.doesNotMatch(result.error,/private-id/);
  const normal=await run({runId:'normal',reasoningMode:'max',openCodeSessionId:result.openCodeSessionId});
  assert.equal(normal.status,'done',normal.error);
  assert.equal(requests.length,2);
  assert.equal(requests[1].body.reasoning?.experimental,undefined);
  assert.equal(requests[1].body.tools.some(t=>t.type==='clock'),false);
});

test('PER distinguishes plain or quoted clock refusals from unrelated 4xx responses',async()=>{
  const {PersistentTurn}=await perModule;
  for(const response of [new Response('Unsupported tool type: clock',{status:400}),
    Response.json({message:"Unsupported tool type: 'CLOCK'."},{status:422})]) {
    const events=[],turn=new PersistentTurn({report:e=>events.push(e.state)});
    const result=await turn.send(()=>response,wire,request());
    assert.equal(result.status,response.status);
    assert.match((await result.json()).error.message,/托管时钟/);
    assert.deepEqual(events,['clock_rejected']);
    await turn.send(()=>assert.fail('no replay'),wire,request());
  }
  for(const message of ['Unsupported tool type: clock_sync','Unsupported tool type: video_read','Invalid clock argument','Unsupported tool type: clock-v2']) {
    const turn=new PersistentTurn({});
    const response=Response.json({error:{message},request:'Unsupported tool type: clock'},{status:400});
    const result=await turn.send(()=>response,wire,request());
    assert.equal(result,response);
    assert.equal((await result.json()).error.message,message);
    assert.equal(turn.busy,false);
    assert.ok(!turn.stopped);
  }
});

test('PER clock rejection in SSE never releases a staged tool or hides an earlier committed step',async()=>{
  const {PersistentTurn}=await perModule;
  for(const continuation of [false,true]) {
    const events=[],turn=new PersistentTurn({report:e=>events.push(e.state)});
    if(continuation) await (await turn.send(()=>stream([deadline,call('read',{},1)]),wire,request())).text();
    const error={message:'Unsupported tool type: "clock"'};
    const frame=continuation?{type:'response.failed',response:{error}}:{type:'error',...error};
    const response=new Response(sse([call('write',{},2)],'')+`data: ${JSON.stringify(frame)}\n\n`,{headers:{'content-type':'text/event-stream'}});
    const text=await (await turn.send(()=>response,wire,request(continuation?[receipt(1)]:[]))).text();
    assert.match(text,/response\.failed.*托管时钟/);
    assert.doesNotMatch(text,/function_call/);
    assert.deepEqual(events,continuation?['active','stopped']:['clock_rejected']);
    assert.ok(turn.stopped);
  }
});

for (const failure of ['cut stream','expired','unsupported']) test(`real kernel: ${failure} cannot execute a staged write or retry`,{timeout:45000},async t=>{
  const {run,requests,root}=await fixture(t,(_body,_url,_n,dir)=>sse([
    ...(failure==='unsupported'?[]:[deadline]),writeCall(_body,dir,'unsafe.txt','should not exist',1)
  ],failure==='expired'?'response.incomplete':failure==='unsupported'?'response.completed':''));
  const result=await run();
  assert.equal(result.status,'error', JSON.stringify({error:result.error,attempts:requests.length}));
  assert.equal(requests.length,1);
  assert.equal(result.toolCalls.length,0);
  assert.equal(fs.existsSync(path.join(root,'unsafe.txt')),false);
  assert.match(result.error || '',failure==='unsupported'?/reasoning_deadline/:/PER/);
});

for (const wait of ['permission','question']) test(`real kernel: PER expiry interrupts pending ${wait} and leaves the next turn usable`,{timeout:25000},async t=>{
  const {run,requests,root,adapter}=await fixture(t,(_body,_url,n,dir)=>{
    if(n!==1) return sse([message]);
    const tool=wait==='permission'?writeCall(_body,dir,'pending.txt','no',1):
      call('question',{questions:[{header:'Pick',question:'Proceed?',options:[{label:'Yes',description:'continue'}]}]},1);
    return sse([{...deadline,deadline:new Date(Date.now()+1800).toISOString()},tool]);
  });
  let pending;
  const result=await run({accessMode:'request'},event=>{
    if(event.type===`${wait}.asked`) pending=event.properties||event.data;
  });
  assert.ok(pending,JSON.stringify({error:result.error,tools:result.toolCalls.map(c=>[c.name,c.output.slice(0,260)])}));
  assert.equal(result.status,'error');
  assert.equal(requests.length,1);
  if(wait==='permission') {
    const late=await adapter.replyPermission({runId:'per',requestId:pending.id,reply:'once'});
    assert.equal(late.ok,false);
  }
  assert.equal(fs.existsSync(path.join(root,'pending.txt')),false);
  const next=await run({runId:'next',reasoningMode:'high',openCodeSessionId:result.openCodeSessionId});
  assert.equal(next.status,'done',next.error);
  assert.equal(requests.length,2);
  assert.equal(requests[1].body.reasoning?.experimental,undefined);
});

test('real kernel: a cut second stream neither replays a committed write nor starts the next one',{timeout:25000},async t=>{
  const {run,requests,root}=await fixture(t,(_body,_url,n,dir)=>n===1?
    sse([deadline,writeCall(_body,dir,'committed.txt','kept',1)]):
    sse([writeCall(_body,dir,'never.txt','no',2)],''));
  const result=await run();
  assert.equal(result.status,'error');
  assert.equal(requests.length,2);
  assert.equal(result.toolCalls.length,1);
  assert.match(result.toolCalls[0].name,/^(write|patch)$/);
  assert.equal(result.toolCalls[0].ok,true,result.toolCalls[0].output);
  assert.equal(fs.readFileSync(path.join(root,'committed.txt'),'utf8').trim(),'kept');
  assert.equal(fs.existsSync(path.join(root,'never.txt')),false);
});

test('PER rejects Chat Completions before making any HTTP request',async t=>{
  const {run,requests} = await fixture(t,()=>sse([message]),{apiFormat:'openai'});
  await assert.rejects(run(),/PER.*Responses.*未发送请求/);
  assert.equal(requests.length,0);
});

test('continuation pairs parallel results, preserves new instructions and rejects a duplicate call',async()=>{
  const {PersistentTurn}=await perModule;
  const turn=new PersistentTurn({}), output=[deadline,reasoning,call('read',{},1),call('write',{},2)];
  await (await turn.send(()=>stream(output),wire,request([user('first')]))).text();
  let body;
  const second=await turn.send((url,init)=>{body=JSON.parse(init.body);return stream([call('write',{},2)]);},wire,
    request([user('first'),user('new instruction'),receipt(2),receipt(1)]));
  assert.match(await second.text(),/response\.failed.*PER/);
  assert.deepEqual(body.input,[user('first'),...output,receipt(2),receipt(1),user('new instruction')]);
  assert.equal((await turn.send(()=>assert.fail('no retries'),wire,request())).status,400);
});

for (const failure of ['expired while waiting','missing receipt','duplicate receipt','deadline drift','missing opaque item','transport failure']) test(`PER fails closed: ${failure}`,async()=>{
  const {PersistentTurn}=await perModule;
  let now=Date.now(), sent=0;
  const turn=new PersistentTurn({now:()=>now});
  await (await turn.send(()=>stream([deadline,call('write',{},1)]),wire,request())).text();
  if (failure==='expired while waiting') now=Date.parse(deadline.deadline);
  const result=await turn.send(()=>{
    sent++;
    if (failure==='transport failure') throw new Error('network');
    return stream([failure==='deadline drift'?{...deadline,deadline:new Date(now+86000000).toISOString()}:{...reasoning,encrypted_content:null},message]);
  },wire,request(failure==='missing receipt'?[]:failure==='duplicate receipt'?[receipt(1),receipt(1)]:[receipt(1)]));
  if (result.ok) assert.match(await result.text(),/response\.failed.*PER/);
  assert.ok(turn.stopped);
  assert.equal(sent,['transport failure','deadline drift','missing opaque item'].includes(failure)?1:0);
  assert.equal((await turn.send(()=>assert.fail('must not retry'),wire,request())).status,400);
});

test('a broken hosted clock cannot activate PER or release a staged tool',async()=>{
  const {PersistentTurn}=await perModule;
  const clock={type:'clock_call',id:'c1',call_id:'hosted'};
  const tick={type:'clock_call_output',id:'t1',call_id:'hosted',output:new Date().toISOString()};
  for(const items of [[clock],[tick],[clock,tick,tick],[clock,{...tick,call_id:'other'}],[clock,{...tick,output:'not UTC'}]]) {
    const events=[], turn=new PersistentTurn({report:event=>events.push(event.state)});
    const response=await turn.send(()=>stream([deadline,...items,call('write',{},1)]),wire,request());
    const text=await response.text();
    assert.match(text,/response\.failed.*托管时钟/);
    assert.doesNotMatch(text,/function_call/);
    assert.deepEqual(events,['stopped']);
  }
});

test('invalid compact response never replaces the working window or drops user constraints',async()=>{
  const {PersistentTurn}=await perModule;
  const events=[],turn=new PersistentTurn({report:data=>events.push(data)});
  const input=[user('first'),user('second')],output=[deadline,call('read',{},1)];
  const answer={...receipt(1),output:'evidence'.repeat(1000)}, rest=call('rest',{depth:'deep',reason:'reduce',checkpoint},2);
  await (await turn.send(()=>stream(output),wire,request(input))).text();
  await (await turn.send(()=>stream([rest]),wire,request([...input,answer]))).text();
  let next;
  await (await turn.send((url,init)=>{
    if(url.endsWith('/compact'))return Response.json({output:[user('first'),{type:'compaction',id:'cmp',encrypted_content:'dropped instructions'}]});
    next=JSON.parse(init.body); return stream([message]);
  },wire,request([...input,answer,receipt(2)]),'deep')).text();
  assert.deepEqual(next.input,[...input,...output,answer,rest,receipt(2)]);
  assert.equal(events.at(-1).state,'kept');
});

for (const ok of [true,false]) test(`automatic PER cleanup on a large first read (${ok?'compact':'keep original'})`,async()=>{
  const {PersistentTurn}=await perModule;
  const events=[],turn=new PersistentTurn({threshold:2000, report:e=>events.push(e)});
  const policy={role:'developer',content:'respect limits'}, original=[policy,user('first')], steering=user('stop after review');
  const output=[deadline,reasoning,call('read',{},1)], answer={...receipt(1),output:'data'.repeat(3000)};
  await (await turn.send(()=>stream(output),wire,request(original))).text();
  const encrypted={type:'compaction',id:'cmp',encrypted_content:'compact-fixture'};
  let prefix,next;
  await (await turn.send((url,init)=>{
    const body=JSON.parse(init.body);
    if(url.endsWith('/compact')) {
      prefix=body.input;
      return ok?Response.json({output:[user('first'),encrypted]}):new Response('',{status:404});
    }
    next=body.input;return stream([message]);
  },wire,request([...original,steering,answer]))).text();
  assert.deepEqual(prefix,[...original,...output,answer]);
  assert.deepEqual(next,ok?[...original,encrypted,deadline,steering]:[...prefix,steering]);
  assert.equal(events.at(-1).depth,'auto');
  assert.equal(events.at(-1).state,ok?'compacted':'kept');
});

test('abort during compact never submits a follow-up request or restarts the turn',async()=>{
  const {PersistentTurn}=await perModule;
  const turn=new PersistentTurn({}), controller=new AbortController(), urls=[];
  await (await turn.send((url,init)=>stream([deadline,call('read',{},1)]),wire,request())).text();
  const result=await turn.send((url,init)=>{
    urls.push(url);controller.abort();init.signal.throwIfAborted();
  },wire,{...request([receipt(1)]),signal:controller.signal},'deep');
  assert.deepEqual(urls,[wire+'/compact']);
  assert.equal(result.ok,false);
  assert.equal((await turn.send(()=>assert.fail('no retries'),wire,request())).ok,false);
});

test('only explicit primary turns start PER, never a background shell wake or utility',async t=>{
  const {startRun}=require('../lib/run-orchestrator');
  const {createRunContext}=require('./helpers/run-context.cjs');
  for (const flags of [{},{utility:true},{backgroundBashWake:true}]) {
    const fixture=createRunContext(t);
    const result=await startRun(fixture.ctx,{prompt:'check',runId:'per-start',reasoningMode:'persistent',...flags});
    assert.ok(result.ok,result.error);
    assert.equal(fixture.calls.provider[0].request.reasoningMode,flags.utility||flags.backgroundBashWake?'medium':'persistent');
    fixture.complete({status:'done',text:'ok'});await fixture.idle;
  }
});

test('PER sidecar restart cannot activate the same turn twice; no opaque state is written to disk',async t=>{
  const {installPersistent}=await perModule;
  const temp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'yan-per-marker-'));
  const {XDG_DATA_HOME,OPENCODE_CONFIG_CONTENT}=process.env;
  t.after(()=>{
    for (const [name,value] of Object.entries({XDG_DATA_HOME,OPENCODE_CONFIG_CONTENT})) {
      if(value===undefined) delete process.env[name];else process.env[name]=value;
    }
    temp.remove();
  });
  process.env.XDG_DATA_HOME=temp.path;
  process.env.OPENCODE_CONFIG_CONTENT=JSON.stringify({providers:{fixture:{settings:{baseURL:'https://fixture.invalid/v1'}}}});
  const session={metadata:{yanPersistent:{turn:'one-turn',providerID:'fixture',id:modelId}}};
  let count=0;
  async function boot(){
    const hooks={};
    const install=await installPersistent({event:{async *subscribe(){}},tool:{hook(){}},session:{get:async()=>session,hook:(name,cb)=>{hooks[name]=cb;}}},{report(){},depth(){}});
    t.after(install.dispose);
    const init={...request(),sessionID:'one',kind:'primary',headers:{'x-opencode-session-id':'one'}};
    await hooks['model.request'](init);
    const send=install({model:{providerID:'fixture'},options:{fetch:()=>{count++;return stream([deadline,reasoning,call('write',{},1)]);}}});
    return send(wire,init);
  }
  await (await boot()).text();
  const replay=await boot();
  assert.equal(replay.ok,false);assert.match(await replay.text(),/PER/);assert.equal(count,1);
  const folder=path.join(temp.path,'opencode','tool-output'),files=fs.readdirSync(folder);
  assert.equal(files.length,1);assert.equal(fs.statSync(path.join(folder,files[0])).size,0);
});
