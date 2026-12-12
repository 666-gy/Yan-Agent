'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

function fixture() {
  const rows = [];
  const element = () => ({ dataset: {}, firstElementChild: {}, lastElementChild: {}, setAttribute() {}, addEventListener() {} });
  const context = vm.createContext({ window: {}, console,
    document: { getElementById: element, addEventListener() {}, querySelectorAll: () => rows },
    state: { currentSession: { id: 'parent' } }, api: { nestedNavigation: async () => ({ parentId: 'parent', activity: [] }) },
    parseToolIdentity: name => ({ action: name.replace(/^yan_session_/, '') }),
    toolResultCandidates: raw => { try { return [typeof raw === 'string' ? JSON.parse(raw) : raw].filter(Boolean); } catch { return []; } }
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../renderer/code-mode.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../renderer/nested-task-nav.js'), 'utf8'), context);
  const nav = context.window.YanNestedTaskNav;
  nav.sync();
  return { nav, context, rows, element };
}
const call = (key = 'one') => ({ type: 'tool_call', name: 'yan_session_nested_sessions', callId: key,
  args: { operation: 'dispatch', request_key: key, tasks: [{ title: '同名' }, { title: '同名' }] } });
const child = (id, key = 'one', status = 'draft') => ({ id, title: '同名', jobs: [{ requestKey: key, status }] });
const result = children => ({ type: 'tool_result', callId: 'one', ok: true,
  output: JSON.stringify({ group: { children }, created: children.map(c => c.id) }) });

test('pending duplicate names resolve to distinct children and update in place', () => {
  const { nav, rows, element } = fixture();
  assert.equal(nav.projectTimeline([call()])[0].type, 'tool_call');
  nav.changed({ parentId: 'parent', activity: [child('a'), child('b')] });
  const items = nav.projectTimeline([call()]);
  for (const item of items) { const row = element(); nav.updateRow(row, item); rows.push(row); }
  assert.ok(rows.every(row => row.dataset.nestedStatus === 'draft'));
  assert.deepEqual(rows.map(row => row.dataset.childSessionId), ['a', 'b']);
  assert.ok(rows.every(row => !row.disabled));
  nav.changed({ parentId: 'parent', activity: [child('a', 'one', 'running'), child('b', 'one', 'done')] });
  assert.deepEqual(rows.map(row => row.dataset.nestedStatus), ['started', 'done']);
});

test('saved dispatch filters prior children and leaves raw transcripts intact', () => {
  const { nav } = fixture();
  const previous = child('old', 'old');
  nav.changed({ parentId: 'parent', activity: [previous, child('new')] });
  const output = result([previous, child('new')]);
  output.output = JSON.stringify({ group: { children: [previous, child('new')] }, created: ['new'] });
  const timeline = [call(), output];
  const original = JSON.stringify(timeline);
  const projected = nav.projectTimeline(timeline);
  assert.equal(projected.filter(i => i.type === 'nested_session_status').length, 1);
  assert.equal(projected[0].childId, 'new');
  assert.equal(JSON.stringify(timeline), original);
});

test('current lifecycle uses the latest follow-up, terminal rows never masquerade as success', () => {
  const { nav, rows, element } = fixture();
  nav.changed({ parentId: 'parent', activity: [child('a')] });
  const item = nav.projectTimeline([call(), result([child('a')])])[0];
  const row = element(); nav.updateRow(row, item); rows.push(row);
  for (const [status, hasUpdate, expected] of [['running', false, 'started'], ['running', true, 'updated'], ['done', true, 'done'], ['failed', true, 'failed'], ['interrupted', true, 'interrupted'], ['cancelled', true, 'cancelled']]) {
    nav.changed({ parentId: 'parent', activity: [{ ...child('a'), jobs: [{ requestKey: 'one', status: 'done' }, { requestKey: 'followup', status, hasUpdate }] }] });
    assert.equal(row.dataset.nestedStatus, expected);
  }
});

test('unknown and failed dispatches remain tool rows with no invented target', () => {
  const { nav } = fixture();
  assert.equal(nav.projectTimeline([call(), result([child('phantom', 'one', 'done')])])[0].type, 'tool_call');
  nav.changed({ parentId: 'parent', activity: [child('existing')] });
  const failed = { type: 'tool_result', callId: 'one', ok: false, output: 'workspace failed' };
  assert.equal(nav.projectTimeline([call(), failed])[0].type, 'tool_call');
  assert.equal(nav.projectTimeline([{ ...call(), args: { operation: 'list' } }])[0].type, 'tool_call');
  assert.equal(nav.projectTimeline([{ ...call(), args: { operation: 'dispatch', tasks: [] } }])[0].type, 'tool_call');
});

test('code mode child calls use the same inline projection', () => {
  const { nav } = fixture();
  nav.changed({ parentId: 'parent', activity: [child('a')] });
  const timeline = [{ type: 'tool_call', callId: 'code', name: 'yan_code_mode', codeModeTrace: { calls: [{
    id: 'one', tool: 'yan_session_nested_sessions', input: call().args, status: 'completed', output: result([child('a')]).output
  }] } }];
  const projected = nav.projectTimeline(timeline);
  assert.equal(projected.filter(i => i.type === 'nested_session_status').length, 1);
  assert.equal(projected.find(i => i.type === 'nested_session_status').childId, 'a');
});

test('late or unrelated snapshots cannot change another session’s rows', async () => {
  const { nav, context, rows, element } = fixture();
  nav.changed({ parentId: 'parent', activity: [child('a')] });
  const item = nav.projectTimeline([call(), result([child('a')])])[0];
  const row = element(); nav.updateRow(row, item); rows.push(row);
  nav.changed({ parentId: 'other', activity: [child('a', 'one', 'done')] });
  assert.equal(row.dataset.nestedStatus, 'draft');
  context.state.currentSession = { id: 'other' };
  nav.changed({ parentId: 'parent', activity: [child('a', 'one', 'failed')] });
  await Promise.resolve();
  assert.equal(row.dataset.nestedStatus, 'draft');
});
