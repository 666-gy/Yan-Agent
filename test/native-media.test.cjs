'use strict';
const { test } = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { stageGptlProviderModule } = require('../lib/provider-staging');
const { inputsFor, uploadNative } = require('../lib/native-media');
test('media requires a supported model AND an implemented wire protocol', () => {
  const config = { modelID:'gpt-6.3-astra', baseURL:'https://api.openai.com/v1', responses:true };
  assert.deepEqual(inputsFor(config), ['audio','video']);
  for (const change of [{ modelID:'gpt-6.3-sol' }, { modelID:'gpt-6.2-astra' }, { responses:false }, { baseURL:'https://my-relay.example/v1' }]) assert.deepEqual(inputsFor({ ...config, ...change }), []);
  assert.deepEqual(inputsFor({ ...config, capabilities:{ audioInput:false } }), ['video']);
});
test('real kernel uploads files once and sends native parts; a media 400 retries without media', {timeout:60000}, async t => {
  const appRoot = path.resolve(__dirname,'..'), root = fs.mkdtempSync(path.join(os.tmpdir(),'yan-omni-'));
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir:root }), uploads = [], requests = [];
  const server = http.createServer(async (req,res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk); const raw = Buffer.concat(chunks);
    if (req.url === '/v1/files') { uploads.push(raw); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({id:`file-${uploads.length}`})); return; }
    const body = JSON.parse(raw); requests.push(body);
    if (requests.length === 1) { res.writeHead(400,{'content-type':'application/json'}); res.end(JSON.stringify({error:{message:'unsupported input_video_reference',type:'invalid_request_error'}})); return; }
    res.writeHead(200,{'content-type':'text/event-stream'});
    const msg={id:'msg_fixture',type:'message',role:'assistant',content:[]};
    const send = event => res.write(`data: ${JSON.stringify(event)}\n\n`);
    send({type:'response.output_item.added',output_index:0,item:msg});
    send({type:'response.output_text.delta',output_index:0,content_index:0,item_id:msg.id,delta:'Done'});
    send({type:'response.output_item.done',output_index:0,item:{...msg,content:[{type:'output_text',text:'Done',annotations:[]}]}});
    send({type:'response.completed',response:{id:'resp_fixture',created_at:1,model:body.model,status:'completed',output:[],usage:{input_tokens:12,output_tokens:1}}});res.end();
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await adapter.close(); server.closeAllConnections(); await new Promise(r=>server.close(r)); fs.rmSync(root,{recursive:true,force:true});});
  const { normalizeModelFlags, applyConnectionModelFlags } = require('../lib/connection-presets');
  const id = 'gpt-6.3-astra', catalog = [{ id, name:id }]; // relay returns no input modalities
  const manual = normalizeModelFlags({ [id]: { multimodal:true, audioInput:true, videoInput:true } });
  const [{ capabilities }] = applyConnectionModelFlags(manual, catalog, 'openai');
  const options={providerId:'fixture',modelId:id,apiFormat:'responses',gptl:true,apiKey:'fixture',baseUrl:`http://127.0.0.1:${server.address().port}/v1`, capabilities,gptlProviderModule:stageGptlProviderModule({appRoot,dataDir:root})};
  const attachments = ['a.mp3','b.mp4'].map(name=>{const file=path.join(root,name);fs.writeFileSync(file,`fixture content ${name}`);return {path:file,name};});
  const stages = [];
  const run = await adapter.run({...options,openCodeConfig:buildOpenCodeConfig(options),workspace:root,runId:'media',prompt:'Inspect attachments',attachments}, event => { if (event.type === 'yan.media.upload') stages.push([event.data.name, event.data.state]); });
  assert.deepEqual(stages,[['a.mp3','uploading'],['a.mp3','uploaded'],['b.mp4','uploading'],['b.mp4','uploaded']]);
  assert.equal(uploads.length,2,JSON.stringify(run));
  assert.match(uploads[0].toString(), /fixture content a.mp3/);
  assert.match(JSON.stringify(requests[0]), /"type":"input_audio","file_id":"file-1"/);
  assert.match(JSON.stringify(requests[0]), /"type":"input_video_reference","execution":"server","file_id":"file-2"/);
  assert.equal(requests[0].tools.filter(t=>t.type==='video_read').length,1);
  assert.doesNotMatch(JSON.stringify(requests[1]),/input_video_reference|video_read|\[Yan native attachment\]/);
  assert.match(JSON.stringify(requests[1]), /"type":"input_audio"/);
  assert.equal(run.status,'done',JSON.stringify(run));
});
test('Chat audio: actual kernel emits SDK input_audio for declared support and only a path for unknown models', {timeout:60000}, async t => {
  const appRoot=path.resolve(__dirname,'..'), root=fs.mkdtempSync(path.join(os.tmpdir(),'yan-audio-'));
  const adapter=new OpenCodeV2Adapter({appRoot,dataDir:root}), requests=[];
  const server=http.createServer(async (req,res)=>{
    let text=''; for await (const chunk of req) text+=chunk; const b=JSON.parse(text);requests.push(b);
    res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({id:'fixture',model:b.model,choices:[{index:0,delta:{role:'assistant',content:'Done'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
  });await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(async()=>{await adapter.close();server.closeAllConnections();await new Promise(r=>server.close(r));fs.rmSync(root,{recursive:true,force:true});});
  const file=path.join(root,'audio.wav');fs.writeFileSync(file,'audio-fixture');
  for (const audioInput of [true,false]) {
    const options={providerId:'fixture',modelId:'fixture',apiFormat:'openai',apiKey:'fixture',baseUrl:`http://127.0.0.1:${server.address().port}/v1`,capabilities:{audioInput},deepSeekProviderModule:require('../lib/provider-staging').stageDeepSeekProviderModule({appRoot,dataDir:root})};
    const run=await adapter.run({...options,openCodeConfig:buildOpenCodeConfig(options),workspace:root,runId:'chat-'+audioInput,prompt:'Inspect audio',attachments:[{path:file,name:'audio.wav'}]},()=>{});
    assert.equal(run.status,'done',JSON.stringify(run));
    const wire=JSON.stringify(requests.at(-1));
    if(audioInput) assert.match(wire,/"input_audio":\{"data":"YXVkaW8tZml4dHVyZQ==","format":"wav"\}/);
    else { assert.doesNotMatch(wire,/YXVkaW8tZml4dHVyZQ==|"input_audio"/);assert.match(wire,/audio.wav/); }
  }
});
test('catalog preserves explicit input capability flags; an explicit denial wins', () => {
  const { parseRemoteModelCatalog } = require('../lib/model-catalog');
  const { decorateModels } = require('../lib/model-capabilities');
  const [model] = decorateModels('relay', parseRemoteModelCatalog({data:[{id:'fixture', input_modalities:['Audio','video'],capabilities:{videoInput:false}}]}));
  assert.equal(model.capabilities.audioInput,true);
  assert.equal(model.capabilities.videoInput,false);
});
test('signed attachment stays on its own connection and non-media errors are not retried', async () => {
  const { scopeFor } = require('../lib/native-media');
  const { projectMedia, mediaFetch } = await import('../lib/kernel-v2/plugin/native-input.js');
  const settings = {baseURL:'https://fixture.example/v1', apiKey:'first'}, model = {id:'fixture',providerID:'relay'};
  const provider = {settings,models:{fixture:{capabilities:{input:['audio']}}}};
  const metadata = {yanNativeMedia:[{scope:scopeFor('relay','fixture',settings),kind:'audio',id:'file-test',expires:Date.now()+30000}]};
  const event = {model,sessionID:'session',messages:[{role:'user',content:[],metadata}]};
  await projectMedia(event,{...provider,settings:{...settings,apiKey:'second'}});
  assert.deepEqual(event.messages[0].content,[]);
  await projectMedia(event,provider);
  const [p] = event.messages[0].content; assert.ok(p);
  for (const [status,message] of [[400,'invalid reasoning effort'],[401,'invalid api key']]) {
    let sends = 0;
    const send = mediaFetch(async (_url,init) => {
      assert.match(init.body,/"type":"input_audio"/); sends++;
      return Response.json({error:{message}},{status});
    },'relay',provider);
    const result = await send(settings.baseURL+'/responses',{headers:{'x-opencode-session-id':'session'},body:JSON.stringify({model:'fixture',input:[{role:'user',content:[{type:'input_text',text:p.text}]}]})});
    assert.equal(result.status,status); assert.equal(sends,1);
  }
});
test('relay input overrides are tri-state; vision and video generation never enable uploads', () => {
  const { normalizeModelFlags, applyConnectionModelFlags } = require('../lib/connection-presets');
  const id = 'gpt-6.3-astra';
  const route = {modelID:id,baseURL:'https://relay.example/v1',responses:true};
  for (const [flag,catalog,expected] of [
    [{multimodal:true}, {}, []], [{video:true}, {}, []],
    [{videoInput:true}, {}, ['video']], [{videoInput:false}, {videoInput:true}, []],
    [{multimodal:true}, {audioInput:true}, ['audio']]
  ]) {
    const [m] = applyConnectionModelFlags(normalizeModelFlags({[id]:flag}),[{id,capabilities:catalog}],'openai');
    assert.deepEqual(inputsFor({...route,capabilities:m.capabilities}),expected);
    if (flag.videoInput === true) assert.deepEqual(inputsFor({...route,responses:false,chat:true,capabilities:m.capabilities}),[]);
  }
});

function videoFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-files-test-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const name = 'clip.mp4', file = path.join(dir, name), payload = Buffer.from([0,1,2,3,255,254,8]);
  fs.writeFileSync(file, payload);
  return { item:{ path:file, name }, payload };
}

test('Files multipart upload reaches an otherwise unreachable origin via the configured CONNECT proxy', { timeout:10000 }, async t => {
  const { item, payload } = videoFixture(t);
  const tunnels = [], received = [], sockets = new Set();
  // After CONNECT, the local socket impersonates the origin. No public DNS or API is involved.
  const origin = http.createServer(async (req,res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    received.push({ url:req.url, body:Buffer.concat(chunks) });
    res.writeHead(200, { 'content-type':'application/json' }); res.end('{"id":"file-demo"}');
  });
  const proxy = http.createServer();
  proxy.on('connect', (req, socket, head) => {
    tunnels.push(req.url); sockets.add(socket); socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) socket.unshift(head);
    origin.emit('connection', socket); socket.resume();
  });
  await new Promise(resolve => proxy.listen(0,'127.0.0.1',resolve));
  const target = `http://127.0.0.1:${proxy.address().port}`;
  // Both spellings matter on case-sensitive platforms. Snapshot all before editing on Windows.
  const keys = ['https_proxy','http_proxy','HTTPS_PROXY','HTTP_PROXY','no_proxy','NO_PROXY'];
  const saved = keys.map(key => process.env[key]);
  t.after(async () => {
    keys.forEach((key,i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
    for (const socket of sockets) socket.destroy(); await new Promise(resolve => proxy.close(resolve));
  });
  for (const key of keys) process.env[key] = key.toLowerCase() === 'no_proxy' ? '' : target;
  const result = await uploadNative(item, payload.length, { inputs:['video'], options:{ baseURL:'http://native-upload-fixture.invalid/v1' }, signal:AbortSignal.timeout(5000) });
  assert.equal(result.id,'file-demo'); assert.deepEqual(tunnels,['native-upload-fixture.invalid:80']);
  assert.equal(received.length,1); assert.equal(received[0].url,'/v1/files');
  assert.ok(received[0].body.includes(payload)); assert.ok(received[0].body.includes('filename="clip.mp4"'));
});

test('Files errors distinguish transport failure, authorization, media rejection and user cancellation', async t => {
  const { item,payload } = videoFixture(t);
  const events = [], route = { inputs:['video'], options:{baseURL:'http://localhost/v1'}, onUpload:e=>events.push([e.state,e.detail]) };
  let attempts = 0;
  const send = fetch => uploadNative(item,payload.length,{...route,fetch:async (...args) => { ++attempts; return fetch(...args); }});
  await assert.rejects(send(() => { throw new TypeError('fetch failed',{cause:{code:'ECONNRESET'}}); }), /clip\.mp4.*ECONNRESET.*本轮尚未发送给模型/);
  assert.deepEqual(events.splice(0),[['uploading',''],['failed','ECONNRESET']]); assert.equal(attempts,1);
  await assert.rejects(send(() => new Response(null,{status:401})), /HTTP 401/);
  assert.deepEqual(events.splice(0),[['uploading',''],['failed','HTTP 401']]);
  assert.equal(await send(() => new Response(null,{status:413})),undefined);
  assert.deepEqual(events.splice(0),[['uploading',''],['unavailable','HTTP 413']]);
  const ctl = new AbortController(); route.signal=ctl.signal;
  await assert.rejects(send((url,{signal}) => { ctl.abort(); signal.throwIfAborted(); }), {name:'AbortError'});
  assert.deepEqual(events.splice(0),[['uploading','']]); assert.equal(attempts,4);
});
