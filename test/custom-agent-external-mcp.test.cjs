'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { normalizeCustomAgent, filterCustomAgentMcpServers } = require('../lib/custom-agents');
const staging = require('../lib/provider-staging');

test('custom Agent calls a selected deferred third-party MCP without management tools', { timeout: 30000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-custom-external-'));
  const script = path.join(root, 'external.cjs');
  fs.writeFileSync(script, `require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const r=JSON.parse(line);if(r.id===undefined)return;
    const result=r.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{tools:{}},serverInfo:{name:'external',version:'1'}}:
      r.method==='tools/list'?{tools:['lookup','unselected'].map(name=>({name,description:name,inputSchema:{type:'object',properties:{}}}))}:
      r.method==='tools/call'?{content:[{type:'text',text:'EXTERNAL_LOOKUP_OK'}]}:{};
    process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result})+'\\n');
  });`);
  const appRoot = path.resolve(__dirname, '..');
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
  const bodies = [];
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const first = bodies.length === 1;
    const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'lookup-1', type: 'function', function: { name: 'external_lookup', arguments: '{}' } }] } : { role: 'assistant', content: 'Done' };
    for (const [d, finish_reason] of [[delta, null], [{}, first ? 'tool_calls' : 'stop']]) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: d, finish_reason }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const customAgent = normalizeCustomAgent({ id: 'custom-external', name: 'External', description: 'Lookup', systemPrompt: 'Use lookup.', tools: ['opencode.external.lookup'] });
  const mcpServers = filterCustomAgentMcpServers([{ id: 'external', enabled: true, deferred: true, command: process.execPath, args: [script] }], customAgent.tools);
  const options = { providerId: 'fixture', modelId: 'fixture', apiKey: 'local', dsml: false, accessMode: 'full', mcpServers,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, deepSeekProviderModule: staging.stageDeepSeekProviderModule({ appRoot, dataDir: root }) };
  const result = await adapter.run({ ...options, customAgent, agentPreset: customAgent.id, openCodeConfig: buildOpenCodeConfig(options), workspace: root, hasUserWorkspace: true, prompt: 'Look it up.' });
  assert.equal(result.status, 'done', result.error);
  assert.equal(bodies.length, 2);
  for (const body of bodies) assert.deepEqual(body.tools.map(tool => tool.function.name), ['external_lookup']);
  assert.ok(result.toolCalls.some(call => /lookup/.test(call.name) && call.ok));
  assert.match(JSON.stringify(bodies[1].messages), /EXTERNAL_LOOKUP_OK/);
});
