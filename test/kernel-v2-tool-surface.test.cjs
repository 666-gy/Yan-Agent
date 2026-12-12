'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const readline = require('node:readline');
const os = require('node:os');
const path = require('node:path');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const staging = require('../lib/provider-staging');
const appRoot = path.resolve(__dirname, '..');

const routes = [
  ['gptl', 'gpt-6.2-astra', 'gptl', 'gptlProviderModule', staging.stageGptlProviderModule],
  ['deepseek', 'gpt-6.2-astra', 'dsml', 'deepSeekProviderModule', staging.stageDeepSeekProviderModule],
  ['glm', 'glm-5.3-flash', 'glmm', 'glmmProviderModule', staging.stageGlmmProviderModule]
];

for (const [route, model, flag, moduleKey, stage] of routes) {
  test(route + ' exposes and executes the current tool surface through Chat Completions', { timeout: 60000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-tool-surface-'));
    const fixture = path.join(root, 'server.cjs');
    fs.writeFileSync(fixture, `
const mode = process.argv[2];
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  let result = {};
  if (request.method === 'initialize') {
    require('node:fs').appendFileSync(__dirname + '/starts', mode + '\\n');
    result = { protocolVersion: request.params.protocolVersion, capabilities: { tools: {}, resources: {} },
      serverInfo: { name: mode, version: '1' } };
  }
  if (request.method === 'tools/list') result = { tools: mode === 'echo' ? [{
    name: 'status', description: 'Echo the external task id.',
    inputSchema: { type: 'object', properties: { task_id: { type: 'string' } }, required: ['task_id'] }
  }] : [] };
  if (request.method === 'tools/call') result = { content: [{ type: 'text', text: request.params.arguments.task_id }] };
  if (request.method === 'resources/list') result = { resources: mode === 'resources' ? [{ name: 'fixture', uri: 'fixture://doc' }] : [] };
  if (request.method === 'resources/templates/list') result = { resourceTemplates: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
});`);
    const configPath = path.join(root, 'config.json');
    const external = ['echo', 'empty', 'resources'].map(mode => ({ id: 'probe.' + mode, name: mode,
      type: 'local', command: process.execPath, args: [fixture, mode], enabled: true }));
    fs.writeFileSync(configPath, JSON.stringify({ mcpServers: external, customSkills: [] }));
    const skill = path.join(root, 'skills', 'fixture');
    fs.mkdirSync(skill, { recursive: true });
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\nname: fixture\ndescription: Integration fixture\n---\nSKILL_OK');
    // Harness advertises task_id only with the desktop runtime context enabled.
    const harness = path.join(root, 'harness');
    fs.mkdirSync(harness);
    const contextKey = createHash('sha256').update('first-run').digest('hex');
    const requestPath = path.join(harness, 'pending.json');
    fs.writeFileSync(requestPath, JSON.stringify({ runId: 'first-run', marker: 'HARNESS_OK' }));
    fs.writeFileSync(path.join(harness, contextKey + '.json'), JSON.stringify({ runId: 'first-run', requestPath }));
    const gptl = route === 'gptl';
    const call = (name, args) => gptl ? ['yan_call_connected_tool', { name, arguments: args }] : [name, args];
    const activate = id => call('yan_mcp_activate_mcp_server', { id });
    let steps = [
      [['yan_browser_connect', {}], ['yan_skills_connect', {}], ['yan_mcp_connect', {}], ['yan_harness_connect', {}],
        ['yan_session_connect', {}]],
      [call('yan_skills_find_skill', {}), call('yan_skills_read_skill', { id: 'fixture' }),
        call('yan_skills_read_skill', { id: 'fixture', task_id: 'other-task' }),
        call('yan_harness_get_refinement_status', {}), call('yan_skills_read_skill', { id: 'fixture', task_id: 'first-run' }),
        call('yan_session_read_source_context', {})],
      [activate('probe.echo')],
      [['probe_echo_status', { task_id: 'external-task' }], ...(gptl ? [['yan_browser_connect', {
        select: ['browser_observe', 'browser_obserbe'] }]] : [])]
    ];
    let packets = [];
    // Keep assertions outside the HTTP handler so failures also clean up the kernel.
    const provider = http.createServer(async (req, res) => {
      let raw = ''; for await (const part of req) raw += part;
      const body = JSON.parse(raw);
      const index = packets.length, calls = steps[index];
      packets.push({ body, url: req.url });
      const delta = calls ? { role: 'assistant', tool_calls: calls.map(([name, args], j) => ({
        index: j, id: 'call_' + index + '_' + j, type: 'function', function: { name, arguments: JSON.stringify(args) }
      })) } : { role: 'assistant', content: 'done' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'fixture', model, choices: [{ index: 0, delta,
        finish_reason: calls ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
    const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
    const desktop = net.createServer(socket => {
      readline.createInterface({ input: socket }).once('line', line => {
        const { action, params } = JSON.parse(line);
        socket.end(JSON.stringify({ ok: true, result: { action, owner: params.task_id } }) + '\n');
      });
    });
    await new Promise(resolve => desktop.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => desktop.close(resolve)));
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await adapter.close(); provider.closeAllConnections(); await new Promise(resolve => provider.close(resolve));
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    const options = { providerId: 'fixture', modelId: model, apiKey: 'local', adapter: route, [flag]: true,
      apiFormat: 'openai', baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, [moduleKey]: stage({ appRoot, dataDir: root }),
      accessMode: 'full', yanBrowserAvailable: true, enableSubagents: false, mcpServers: external };
    const config = buildOpenCodeConfig(options);
    config.mcp = Object.fromEntries(['yan_browser', 'yan_skills', 'yan_mcp', 'yan_harness', 'yan_session'].map(name => [name, { type: 'local', enabled: true,
      command: [process.execPath, path.join(appRoot, 'lib', name.replace('_', '-') + '-mcp.js')],
      environment: { YAN_HARNESS_CONTEXT_DIR: harness, YAN_HARNESS_GLOBAL_STATE_PATH: path.join(harness, 'global.json'),
        YAN_SESSION_BRIDGE_PORT: String(desktop.address().port), YAN_SESSION_BRIDGE_TOKEN: 'fixture',
        YAN_SKILLS_ROOT: path.dirname(skill), YAN_SKILLS_DATA_DIR: root, YAN_SKILLS_APP_ROOT: appRoot,
        YAN_SKILLS_CONFIG_PATH: configPath, YAN_SKILLS_ALLOW_NETWORK: 'false', YAN_MCP_CONFIG_PATH: configPath, YAN_MCP_ALLOW_NETWORK: 'false' }
    }]));
    const run = (runId, extra = {}) => adapter.run({ ...options, runId, workspace: root, hasUserWorkspace: true,
      prompt: 'Inspect the fixture.', openCodeConfig: config, ...extra }, e => {
      if (e.type === 'permission.asked') void adapter.replyPermission({ runId, requestID: e.properties.id, reply: 'once' });
    });
    const result = await run('first-run');
    assert.equal(result.status, 'done', result.error);
    assert.equal(packets.length, steps.length + 1);
    assert.ok(packets.every(p => p.url === '/v1/chat/completions' && p.body.model === model));
    const functions = i => packets[i].body.tools.map(t => t.function);
    const output = id => packets.at(-1).body.messages.findLast(m => m.role === 'tool' && m.tool_call_id === id)?.content;
    const json = id => JSON.parse(output(id));
    const system = packets[0].body.messages.filter(m => ['system','developer'].includes(m.role)).map(m => m.content).join('\n');
    assert.doesNotMatch(system, /\bapply_patch\b/);
    const editing = functions(0).map(f => f.name).filter(n => ['patch', 'edit', 'write'].includes(n));
    assert.deepEqual(editing.sort(), route === 'glm' ? ['edit', 'write'] : ['patch']);
    for (const name of editing) assert.match(system, new RegExp('Use ' + name + ' '));
    assert.match(json('call_1_0').error.message, /yan_skills_find_skill/);
    assert.match(json('call_1_1').instructions, /SKILL_OK/);
    assert.match(json('call_1_2').error.message, /does not match/);
    assert.equal(json('call_1_3').pending.marker, 'HARNESS_OK');
    assert.match(json('call_1_4').instructions, /SKILL_OK/);
    assert.deepEqual(json('call_1_5'), { action: 'read_source_context', owner: 'first-run' });
    if (gptl) {
      assert.match(json('call_1_0').error.message, /yan_skills_find_skills/);
      const observe = json('call_0_0').tools.find(tool => tool.name === 'yan_browser_browser_observe');
      assert.match(observe.description, /interactive returns fresh element refs/);
      assert.deepEqual(observe.parameters.mode.enum, ['interactive', 'text', 'status']);
      assert.deepEqual(json('call_3_1').missing, ['browser_obserbe']);
      assert.doesNotMatch(JSON.stringify(json('call_0_3').tools), /"task_id"/);
      assert.deepEqual(packets[0].body.tools, packets[2].body.tools);
    } else {
      const observe = functions(1).find(f => f.name === 'yan_browser_browser_observe');
      assert.ok(!Object.hasOwn(observe.parameters.properties, 'task_id'));
      const harnessStatus = functions(1).find(f => f.name === 'yan_harness_get_refinement_status');
      assert.ok(!Object.hasOwn(harnessStatus.parameters.properties, 'task_id'));
    }
    assert.deepEqual(json('call_2_0').tools, ['probe_echo_status']);
    assert.equal(json('call_2_0').toolsReady, true);
    assert.ok(functions(3).some(f => f.name === 'probe_echo_status' && f.parameters.required.includes('task_id')));
    assert.equal(output('call_3_0'), 'external-task');
    if (!gptl) return;

    packets = [];
    steps = [[activate('probe.echo'), activate('probe.empty'), activate('probe.resources')],
      [call('yan_skills_read_skill', { id: 'fixture', task_id: 'first-run' }), call('yan_skills_read_skill', { id: 'fixture' })]];
    const resumed = await run('second-run', { openCodeSessionId: result.openCodeSessionId, customAgent: {
      id: 'restricted', name: 'Restricted', tools: ['yan_mcp_activate_mcp_server', 'yan_skills_read_skill'], systemPrompt: 'Use the permitted tools.' } });
    assert.equal(resumed.status, 'done', resumed.error);
    assert.equal(json('call_0_0').status, 'filtered');
    assert.equal(json('call_0_1').status, 'no_tools');
    assert.equal(json('call_0_2').status, 'resources_only');
    for (const id of ['call_0_0', 'call_0_1', 'call_0_2']) {
      assert.equal(json(id).ok, false);
      assert.deepEqual(json(id).tools, []);
    }
    assert.match(json('call_1_0').error.message, /does not match/);
    assert.match(json('call_1_1').instructions, /SKILL_OK/);
    assert.ok(!functions(1).some(f => f.name === 'probe_echo_status'));
    assert.deepEqual(fs.readFileSync(path.join(root, 'starts'), 'utf8').trim().split(/\r?\n/).sort(), ['echo', 'empty', 'resources']);

    // GPTL keeps connected schemas in discovery results. The batch uses those same names and session permissions.
    packets = [];
    steps = [[['yan_code_mode', { code: 'const skill = await tools.yan_skills_read_skill({id:"fixture"}); return skill.instructions;' }]],
      [['yan_code_mode', { code: 'return await tools.probe_echo_status({task_id:"external-task"});' }]]];
    const batched = await run('gptl-batch', { openCodeSessionId: resumed.openCodeSessionId, codeModeEnabled: true,
      customAgent: { id: 'restricted', name: 'Restricted', tools: ['yan_skills_read_skill'], systemPrompt: 'Read the selected skill.' } });
    assert.ok(functions(0).some(f => f.name === 'yan_code_mode'));
    assert.match(JSON.stringify(packets[0].body.messages), /主动用 yan_code_mode/);
    assert.doesNotMatch(JSON.stringify(packets[1].body.messages), /已收到技能说明/, 'a read-only skill task ends with its receipt');
    assert.match(JSON.stringify(packets[2].body.messages), /工具未完成 yan_code_mode/);
    assert.doesNotMatch(JSON.stringify(packets[1].body.messages), /yanCodeModeSteps|yanCodeModeGuidance/);
    const [allowed, hidden] = batched.toolCalls;
    assert.equal(allowed.ok, true, allowed.output);
    assert.match(allowed.output, /SKILL_OK/);
    assert.equal(allowed.metadata.yanCodeMode.calls[0].input.task_id, 'gptl-batch');
    assert.equal(hidden.ok, false);
    assert.equal(hidden.metadata.yanCodeMode.calls.length, 0);
  });
}
