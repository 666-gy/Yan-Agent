'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');

const user = (id, text, task = {}) => ({ role: 'user', id, content: [{ type: 'text', text }],
  metadata: { yanCodeModeTask: task } });
const call = (id, name, input = {}) => ({ type: 'tool-call', id, name, input });
const assistant = (...content) => ({ role: 'assistant', content });
const reply = (part, result, steps) => ({ role: 'tool', content: [{ type: 'tool-result', id: part.id, name: part.name,
  result, ...(steps ? { metadata: { yanCodeModeSteps: steps } } : {}) }] });
const text = value => ({ type: 'text', value });
const setup = async (messages, tools = { yan_code_mode: {}, edit: {}, yan_browser_browser_click: {} }) => {
  const { applyCodeModeWorkflow } = await import('../lib/kernel-v2/plugin/code-mode-workflow.js');
  const event = { messages: [...messages], system: [], tools };
  applyCodeModeWorkflow(event);
  return event;
};
const notes = event => event.messages.filter(m => m.metadata?.yanCodeModeGuidance).map(m => m.content[0].text);

test('enabled catalog receives stable selection guidance; absent or empty tool catalogs do not', async () => {
  const msgs = [user('u1', 'Answer briefly.')];
  const active = await setup(msgs);
  assert.match(active.system[0].text, /主动用 yan_code_mode/);
  assert.deepEqual(active.messages, msgs);
  for (const tools of [{}, { read: {} }, { yan_code_mode: {} }]) {
    assert.deepEqual((await setup(msgs, tools)).system, []);
  }
});

test('context follows a real connection, checkpoint deviation and repair in the current turn', async () => {
  const connect = call('one', 'yan_browser_connect'), other = call('two', 'glob');
  const u = user('u1', '验收候补席', { verify: true });
  const contract = { type: 'text', text: '<yan-delivery-contract>\nartifact: frontend\nacceptance: 释放席位后总数保持 2。\n</yan-delivery-contract>' };
  const history = [u, assistant(contract, connect, other), reply(connect, text('connected')), reply(other, text('[]'))];
  const entry = await setup(history);
  assert.equal(notes(entry).length, 1);
  assert.match(notes(entry)[0], /浏览器工具已就绪.*总数保持 2/);
  assert.deepEqual(entry.messages.slice(0, history.length), history, 'place the hint after all parallel results');
  const js = call('batch', 'yan_code_mode', { code: '/* unexecuted branches are not receipts */' });
  const steps = [{ name: 'yan_browser_browser_click', status: 'completed', acceptance: true }];
  const observation = { type: 'content', value: [{ type: 'text', text: '{"checkpoint":"释放席位","expected":2,"actual":3}' },
    { type: 'file', mime: 'image/png', uri: 'data:image/png;base64,AA==' }] };
  history.push(assistant(js), reply(js, observation, steps));
  const withFailure = await setup(history);
  assert.deepEqual(withFailure.messages.slice(0, entry.messages.length), entry.messages, 'historical hint is prefix stable');
  assert.match(notes(withFailure).at(-1), /检查点偏差.*定点修改和原路径复验/);
  assert.doesNotMatch(notes(withFailure).at(-1), /释放席位/, 'keep script data in its own tool result');
  const edit = call('repair', 'yan_code_mode', { code: '...' });
  history.push(assistant(edit), reply(edit, text('done'), [{ name:'edit', status:'completed' }]));
  const repaired = await setup(history);
  assert.match(notes(repaired).at(-1), /文件已变更.*缺少原检查点的实测.*总数保持 2/);
  assert.deepEqual(repaired.system, entry.system);
  const { applyCodeModeWorkflow } = await import('../lib/kernel-v2/plugin/code-mode-workflow.js');
  applyCodeModeWorkflow(repaired);
  assert.equal(notes(repaired).length, 3);
});

test('single direct actions, ordinary browsing and current tool permissions retain their scope', async () => {
  const c = call('c', 'yan_browser_connect');
  const browsing = [user('u', 'Read an article.'), assistant(c), reply(c, text('connected'))];
  assert.deepEqual(notes(await setup(browsing)), []);
  const missingTools = { yan_code_mode: {}, yan_browser_connect: {} };
  assert.deepEqual(notes(await setup([user('u','test',{verify:true}), ...browsing.slice(1)], missingTools)), []);
  const optOut = user('u','无需浏览器验收',{skipBrowser:true});
  const contract = {type:'text',text:'<yan-delivery-contract>\nartifact: frontend\n</yan-delivery-contract>'};
  assert.deepEqual(notes(await setup([optOut,assistant(contract,c),reply(c,text('ok'))])), []);
  const oneEdit = call('only', 'edit');
  assert.deepEqual(notes(await setup([user('u', 'Rename the heading.'), assistant(oneEdit), reply(oneEdit, text('done'))])), []);
  const skill = call('skill', 'yan_skills_read_skill');
  const readSkill = [assistant(skill), reply(skill, text('Instructions'))];
  assert.deepEqual(notes(await setup([user('u', 'Read the skill.'), ...readSkill])), []);
  assert.match(notes(await setup([user('u', 'Implement the control.', { implement: true }), ...readSkill]))[0], /已收到技能说明/);
});

test('failed batch names only executed child, and steering supersedes prior checkpoints', async () => {
  const js = call('b','yan_code_mode',{code:'if (false) await tools.edit({});'});
  const u = user('u','verify animation',{verify:true});
  const result = reply(js,{type:'error', value:{error:{message:'BROWSER_USER_ACTIVE'}}},[
    {name:'yan_browser_browser_click',status:'completed'}, {name:'yan_browser_browser_eval',status:'error'}]);
  const earlier=[u,assistant(js),result];
  assert.match(notes(await setup(earlier))[0], /用户正在操作浏览器.*已经生效.*重新观察/);
  const switched = user('s', '只读标题。');
  const now = await setup([...earlier,switched]);
  assert.deepEqual(notes(now), []);
  const unknown = reply(js,text('{}'),[]);
  assert.deepEqual(notes(await setup([u,assistant(js),unknown])), []);
  const generic = reply(js, { type: 'error', value: { error: { message: 'File not found' } } }, [{ name: 'read', status: 'error' }]);
  const regexError = reply(js, { type: 'error', value: { error: { message: '[stdin]:1\r\nSyntaxError: Invalid regular expression flags' } } }, [{ name: 'bash', status: 'error' }]);
  assert.match(notes(await setup([u, assistant(js), regexError]))[0], /String\.raw/);
  const edit = call('edit', 'edit');
  const afterFileError = notes(await setup([u, assistant(js), generic, assistant(edit), reply(edit, text('done'))]));
  assert.match(afterFileError[0], /工具未完成 read/);
  assert.doesNotMatch(afterFileError.join('\n'), /用户正在操作浏览器|原检查点/);
  const open = call('open', 'yan_browser_open_builtin_browser', { purpose: 'frontend_acceptance' });
  const resumed = await setup([user('r', '继续验收'), assistant(open), reply(open, text('ready'))]);
  assert.match(notes(resumed)[0], /浏览器工具已就绪/);
});

test('two isolated acceptance actions prompt once; images and ordinary browsing mark legitimate boundaries', async () => {
  const u = user('u', 'Test the page', { verify: true });
  const action = (id, name, acceptance = true, result = text('ok')) => {
    const js = call(id, 'yan_code_mode');
    return [assistant(js), reply(js, result, [{ name, status: 'completed', acceptance }])];
  };
  const clicked = action('first', 'yan_browser_browser_click');
  const observed = action('second', 'yan_browser_browser_observe');
  const filled = action('third', 'yan_browser_browser_fill');
  assert.equal(notes(await setup([u, ...clicked, ...observed, ...filled])).length, 1);
  assert.match(notes(await setup([u, ...clicked, ...observed]))[0], /各执行了一个浏览器动作/);
  const screenshot = action('image', 'yan_browser_browser_screenshot', true,
    { type: 'content', value: [{ type: 'file', mime: 'image/png', uri: 'data:image/png;base64,AA==' }] });
  assert.deepEqual(notes(await setup([u, ...clicked, ...screenshot, ...observed])), []);
  assert.deepEqual(notes(await setup([u, ...clicked, ...action('browse', 'yan_browser_browser_click', false)])), []);
});

test('structured checks support lists, empty values and intervening synthetic user-role context', async () => {
  const u = user('u', 'Verify the roster', { verify: true });
  const batch = call('check', 'yan_code_mode'), repair = call('repair', 'yan_code_mode');
  const expected = ['林舟', '陆遥'];
  const response = actual => text(JSON.stringify({ checkpoint: '候补', expected, actual }));
  const read = { name: 'yan_browser_browser_observe', status: 'completed', acceptance: true };
  const history = [u, assistant(batch), reply(batch, response([]), [read])];
  const synthetic = { role: 'user', id: 'instructions', content: [{ type: 'text', text: 'Attached project instructions.' }] };
  const fixed = await setup([...history, synthetic, assistant(repair),
    reply(repair, response(expected), [{ name: 'edit', status: 'completed' }, read])]);
  assert.equal(notes(fixed).length, 1);
  assert.match(notes(fixed)[0], /检查点偏差/);
  assert.deepEqual(notes(await setup([u, assistant(batch), reply(batch, response([]), [])])), []);
});
