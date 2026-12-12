'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const plugin = import('../lib/kernel-v2/plugin/rest.js');
const request = (depth, retain) => ({ depth, reason:'phase done', retain,
  checkpoint:{ completed:['inspected'], decisions:[], uncertainties:[], next:['verify'] } });
const call = (id, name='read', input={}) => ({ type:'tool-call', id, name, input });
const result = (id, value, name='read', type='text') => ({ role:'tool', content:[{ type:'tool-result', name, id, result:{ type, value } }] });
const assistant = (...content) => ({ role:'assistant', content });
const read = (id, value) => [assistant(call(id)), result(id, value)];
const receipt = 'Context cleanup requested at the next step.';
const text = message => message.content[0].result.value;
const event = (messages, sessionID='main') => ({ sessionID, messages, model:{providerID:'fixture',id:'x'}, tools:{ rest:{}, recall:{} } });

for (const depth of ['light','deep']) test(`rest ${depth}: projection preserves history, selected evidence, steering and parallel results`, async () => {
  const {projectRest,recall} = await plugin;
  const reports = [], slot = { report: e => reports.push(e) };
  const log = 'prefix password=hunter2\n' + 'x'.repeat(4000) + ' tail-data';
  const history = [...read('one',log), ...read('two','retain '.repeat(500))];
  projectRest(event(history),slot);
  const [keep] = recall(slot.refs,{ query:'retain' }).matches;
  const [archived] = recall(slot.refs,{ query:'tail-data' }).matches;
  history.push(assistant(call('r','rest',request(depth,[keep.id])),call('sibling')),
    result('sibling',log),result('r',receipt,'rest'), {role:'user',content:[{type:'text',text:'keep this too'}]});
  const copy = structuredClone(history), view = event(history);
  projectRest(view,slot);
  assert.deepEqual(history,copy);
  const projected = text(view.messages[1]);
  assert.ok(projected.includes(archived.id));
  assert.equal(projected.includes('prefix'),depth==='light');
  assert.doesNotMatch(projected,/hunter2|tail-data/);
  assert.deepEqual(view.messages.slice(2),copy.slice(2));
  assert.equal(slot.ready,false);
  assert.equal(reports.length,1);
  assert.ok(reports[0].before > reports[0].after);
  assert.equal(reports[0].depth,depth);
  assert.match(recall(slot.refs,{id:archived.id,limit:8192}).content,/tail-data/);
  projectRest(event(history),slot);
  projectRest(event(history),{report:()=>assert.fail('old rest must not report again')});
  assert.equal(reports.length,1);
});

test('only committed, successful rest receipts paired with a valid request take effect', async () => {
  const {projectRest} = await plugin;
  const history = read('one','evidence'.repeat(500));
  const action = assistant(call('r','rest',request('deep')));
  for (const partial of [[action], [action,result('r',receipt,'rest','error')], [action,result('r','denied','rest')],
    [action,result('other',receipt,'rest')], [assistant(call('r','rest',{})),result('r',receipt,'rest')]]) {
    const view = event([...history,...partial]), slot = {};
    projectRest(event(history),slot);
    projectRest(view,slot);
    assert.equal(text(view.messages[1]),text(history[1]));
    assert.equal(slot.ready,true);
  }
});

test('recall is session-local, redacted and paged; it excludes user text, calls, errors and its own output', async () => {
  const {projectRest,recall} = await plugin;
  const history = [{role:'user',content:[{type:'text',text:'not indexed'}]},assistant(call('a','read',{path:'not indexed'})),
    result('a','api_key=abcdef\n熊猫🐼 verified\nBearer token-xyz'),result('b','not indexed','read','error'),result('c','not indexed','recall')];
  const a={},b={};
  projectRest(event(history),a); projectRest(event(history,'second'),b);
  const {matches:[{id}]}=recall(a.refs,{query:'verified'});
  assert.equal(a.refs.size,1);
  assert.throws(()=>recall(b.refs,{id}),/No such/);
  for (const query of ['not indexed','abcdef','token-xyz']) assert.deepEqual(recall(a.refs,{query}).matches,[]);
  assert.throws(()=>recall(a.refs,{id,line:1,offset:1}));
  assert.throws(()=>recall(a.refs,{id:'../file'}));
  assert.throws(()=>recall(a.refs,{id,line:5}));
  let page=recall(a.refs,{id,line:2,limit:6});
  assert.equal(page.content,'熊猫');
  let all=page.content;
  while(page.nextOffset!==null) {
    page=recall(a.refs,{id,offset:page.nextOffset,limit:6});
    assert.ok(Buffer.byteLength(page.content)<=6);
    all+=page.content;
  }
  assert.equal(all,'熊猫🐼 verified\n[redacted]');
});

test('automatic projection preserves newest batch; bounded archive prioritizes retained evidence',async()=>{
  const {projectRest,recall} = await plugin;
  const slot={}, history=read('one','rare data '.repeat(400));
  projectRest(event(history),slot);
  const [keep]=slot.refs.keys();
  history.push(assistant(call('r','rest',request('deep',[keep]))),result('r',receipt,'rest'));
  for (let i=0;i<260;i++) history.push(...read(String(i),'recent'.repeat(500)));
  const view=event(history);
  projectRest(view,slot);
  assert.equal(slot.refs.size,256);
  assert.match(recall(slot.refs,{id:keep}).content,/rare data/);
  assert.equal(text(view.messages[1]),text(history[1]));
  assert.match(text(view.messages.at(-3)),/Yan archived/);
  assert.equal(text(view.messages.at(-1)),text(history.at(-1)));
});

for (const depth of ['light','deep']) test(`PER ${depth}: stage bounded evidence, activate only after commit, deny stale and child access`,async()=>{
  const {installRest} = await plugin;
  const session={metadata:{yanTaskId:'t',yanPersistent:{}},permissions:['rest','recall'].map(action=>({action,effect:'allow'}))};
  let context;
  const tools={};
  const hooks = await installRest({session:{get:async()=>session,hook:(name,cb)=>{if(name==='context')context=cb;}},
    tool:{transform:cb=>cb({add:def=>{tools[def.name]=def;}})}});
  const history=[...read('a','password=hunter2 selected'.repeat(80)),...read('b','unselected log'.repeat(90))];
  const view = event(history);
  await context(view);
  const ctx={sessionID:view.sessionID};
  const search=JSON.parse((await tools.recall.execute({query:'password'},ctx)).content);
  assert.deepEqual(search.matches,[]);
  const id=JSON.parse((await tools.recall.execute({query:'[redacted]'},ctx)).content).matches[0].id;
  await assert.rejects(tools.rest.execute(request(depth,['r_00000000000000000000']),ctx),/Unknown/);
  const input=request(depth,[id]);
  const response=await tools.rest.execute(input,ctx);
  assert.match(response.content,/\[redacted\]/);
  assert.doesNotMatch(response.content,/hunter2/);
  assert.equal(response.content.includes('unselected log'),depth==='light');
  assert.equal(hooks.depth(ctx.sessionID),undefined);
  await assert.rejects(tools.rest.execute(input,ctx),/No new observations/);
  history.push(assistant(call('r','rest',input)),result('r',response.content,'rest'));
  await context(view);
  assert.equal(hooks.depth(ctx.sessionID),depth);
  assert.equal(view.messages,history);
  await context(view);
  assert.equal(hooks.depth(ctx.sessionID),undefined);
  const denied=()=>assert.rejects(tools.recall.execute({id},ctx),/No active/);
  session.metadata.yanTaskId='other';await denied();
  session.metadata.yanTaskId='t';session.parentID='parent';await denied();
  await context(view);assert.deepEqual(view.tools,{});
  delete session.parentID;session.permissions.push({action:'*',effect:'deny'});await denied();
});
