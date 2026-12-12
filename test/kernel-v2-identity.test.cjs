const { test } = require('node:test');
const assert = require('node:assert/strict');

test('Yan identity replaces only upstream opening identity on generation and compaction hooks', async () => {
  const { yanIdentity, installIdentity } = await import('../lib/kernel-v2/plugin/identity.js');
  const upstream = 'You are an AI agent running in OpenCode, a coding agent harness. Help the user.\n# Rules\nUse tools.';
  assert.equal(yanIdentity(upstream), 'You are Yan Agent. Help the user.\n# Rules\nUse tools.');
  assert.equal(yanIdentity('You are opencode, a coding agent.'), 'You are Yan Agent, a coding agent.');
  for (const text of ['Custom persona', 'Quoted: '+upstream, 'You are Yan Agent.']) assert.equal(yanIdentity(text),text);
  const hooks = new Map();
  await installIdentity({session:{hook:async (name,fn)=>hooks.set(name,fn)}});
  assert.deepEqual([...hooks.keys()],['context','compaction','generate']);
  for (const hook of hooks.values()) {
    const event={system:[{type:'text',text:upstream,cache:{type:'ephemeral'}}],messages:[{role:'user',content:upstream}]};
    const messages=structuredClone(event.messages);
    hook(event);hook(event);
    assert.equal(event.system[0].text,yanIdentity(upstream));
    assert.deepEqual(event.system[0].cache,{type:'ephemeral'});
    assert.deepEqual(event.messages,messages);
  }
});

test('legacy environment deferral recognizes the corrected Yan identity', async () => {
 const {deferKernelEnvironment}=await import('../lib/provider-cache-prefix.mjs');
 const env='You are powered by the model named fixture\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: A\n  Workspace root folder: /\n  Is directory a git repo: no\n  Platform: win32\n  Today\'s date: today\n</env>';
 const body={messages:[{role:'system',content:'You are Yan Agent, baseline\n\n'+env},{role:'system',content:'Rules'}]};
 const shaped=deferKernelEnvironment(body);
 assert.equal(shaped.messages[0].content,'You are Yan Agent, baseline');
 assert.equal(shaped.messages[1].content,'Rules\n\n'+env);
});
