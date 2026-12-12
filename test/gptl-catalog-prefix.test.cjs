'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

for (const route of ['chat/completions', 'responses']) test(`GPTL lazy catalog prefix on the ${route} wire`, async t => {
  const { makeGptlFetch } = await import('../lib/opencode-gptl-provider.bundle.mjs');
  const { stableToolBody } = await import('../lib/relay-compatible-fetch.mjs');
  const bodies = [];
  const transport = makeGptlFetch(async (_url, init) => {
    bodies.push(JSON.parse(init.body)); return Response.json({ choices: [] });
  }, { apiKey: 'fixture' });
  const chat = route === 'chat/completions';
  const tool = (name, description = 'unchanged description '.repeat(10)) => {
    const fn = { name, description, parameters: { type: 'object', properties: { path: { type: 'string' } } } };
    return chat ? { type: 'function', function: fn } : { type: 'function', ...fn };
  };
  const fn = t => t.function || t;
  const names = ts => ts.map(t => fn(t).name);
  const send = async (tools, first = 'thread A', extra = []) => {
    const history = [{ role: 'user', content: first }, ...extra];
    await transport('https://relay.invalid/v1/' + route, { body: JSON.stringify({ model: 'gpt-6.2-astra', tools, [chat ? 'messages' : 'input']: history }) });
    const wire = bodies.at(-1);
    assert.deepEqual(wire[chat ? 'messages' : 'input'], history);
    return wire;
  };
  const base = ['bash', 'glob', 'patch', 'read', ...Array.from({ length: 38 }, (_, n) => `yan_tool_${n}`)].map(n => tool(n));
  const lazy = Array.from({ length: 12 }, (_, n) => tool(`yan_browser_${n}`));
  const first = await send(base);
  const growth = await send([...lazy, ...base].reverse(), 'thread A', [{ role: 'assistant', content: 'continuation' }]);
  const common = (left, right) => {
    const a = Buffer.from(JSON.stringify(left)), b = Buffer.from(JSON.stringify(right));
    let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  const oldBytes = common(first.tools, stableToolBody({ tools: [...base, ...lazy] }).tools);
  const newBytes = common(first.tools, growth.tools);
  t.diagnostic(`42→54 synthetic tools, identical initial tool-array bytes: alphabetical=${oldBytes}, outbound=${newBytes}`);
  assert.equal(newBytes, Buffer.byteLength(JSON.stringify(first.tools)) - 1);
  assert.ok(newBytes > oldBytes);
  assert.equal(first.prompt_cache_key, growth.prompt_cache_key);
  assert.deepEqual(growth.tools.slice(0, base.length), first.tools);
  const other = await send([...base, ...lazy], 'thread B');
  assert.notEqual(other.prompt_cache_key, first.prompt_cache_key);
  assert.deepEqual(names(other.tools), names(other.tools).sort());
  const narrowed = await send([lazy[0], tool('read', 'updated schema contract')]);
  assert.deepEqual(names(narrowed.tools), ['read', 'yan_browser_0']);
  assert.equal(fn(narrowed.tools[0]).description, 'updated schema contract');
});
