'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { stageGptlProviderModule } = require('../lib/provider-staging');
const { readSkill } = require('../lib/skill-registry');

const appRoot = path.resolve(__dirname, '..');
const id = 'design-taste-frontend';

for (const mode of ['instructions', 'legacy batch']) {
  test('GPTL Chat delivers complete Skill text through the V2 kernel: ' + mode, { timeout: 60000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-v2-skill-pages-'));
    const scope = { id, task_id: 'skill-pages' };
    const configPath = path.join(root, 'config.json');
    const skillConfig = { customSkills: [{ id, name: id, source: 'bundled' }] };
    fs.writeFileSync(configPath, JSON.stringify(skillConfig));
    const expected = readSkill(id, '', skillConfig, appRoot, root, () => {}).prompt;
    assert.ok(Buffer.byteLength(expected) > 65_536, 'bundled Skill exercises a multi-chunk read');
    const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
    const pageSizes = [];
    let assembled = '', plan, failure;
    const dispatch = (name, args) => ['yan_call_connected_tool', { name: 'yan_skills_' + name, arguments: args }];
    function nextCall(messages) {
      const last = messages.findLast(message => message.role === 'tool');
      if (!last) return ['yan_skills_connect', { select: ['yan_skills_read_skill', 'yan_skills_read_skill_resource', 'yan_skills_read_skill_resources'] }];
      if (last.tool_call_id === 'call_0') return dispatch('read_skill', scope);
      const raw = last.content;
      assert.ok(!raw.includes('full output saved to'), 'the kernel must deliver Skill text directly');
      assert.ok(Buffer.byteLength(raw) <= 50 * 1024);
      const page = JSON.parse(raw);
      assert.equal(page.ok, true, page.error);
      if (last.tool_call_id === 'call_1' && mode === 'legacy batch') {
        assert.ok(expected.startsWith(page.instructions) && page.instructions.length > 0);
        plan = Array.from({ length: page.chunkCount }, (_, chunk_index) => ({ path: '$instructions', chunk_index, chunk_bytes: page.chunkBytes }));
        return dispatch('read_skill_resources', { ...scope, chunks: plan });
      }
      const text = mode === 'legacy batch' ? page.chunks.map(chunk => chunk.content).join('') : page.instructions ?? page.content;
      assert.ok(text.length > 0);
      assembled += text;
      assert.ok(expected.startsWith(assembled), 'every visible page continues at the exact previous byte');
      pageSizes.push({ textBytes: Buffer.byteLength(text), wireBytes: Buffer.byteLength(raw) });
      if (page.complete) return null;
      assert.ok(page.next);
      return mode === 'legacy batch'
        ? dispatch('read_skill_resources', { ...scope, chunks: plan, ...page.next })
        : dispatch('read_skill_resource', { ...scope, ...page.next });
    }

    let requests = 0;
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      let call;
      try {
        assert.equal(req.url, '/v1/chat/completions');
        assert.ok(requests < 12, 'continuations must make progress');
        call = nextCall(body.messages);
      } catch (error) { failure = error; }
      const delta = call ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + requests, type: 'function',
        function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content: 'done' };
      requests++;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ id: 'fixture', model: body.model, choices: [{ index: 0, delta,
        finish_reason: call ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
      await adapter.close();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    const options = { providerId: 'fixture', modelId: 'gpt-6.2-astra', apiKey: 'local', gptl: true, adapter: 'gptl',
      apiFormat: 'openai', baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', accessMode: 'full',
      gptlProviderModule: stageGptlProviderModule({ appRoot, dataDir: root }) };
    const config = buildOpenCodeConfig(options);
    config.mcp = { yan_skills: { type: 'local', enabled: true,
      command: [process.execPath, path.join(appRoot, 'lib/yan-skills-mcp.js')],
      environment: { YAN_SKILLS_ROOT: path.join(root, 'skills'), YAN_SKILLS_DATA_DIR: root,
        YAN_SKILLS_CONFIG_PATH: configPath, YAN_SKILLS_APP_ROOT: appRoot, YAN_SKILLS_ALLOW_NETWORK: 'false' } } };
    const run = await adapter.run({ ...options, openCodeConfig: config, runId: scope.task_id, workspace: root,
      hasUserWorkspace: true, prompt: 'Read the complete installed Skill.' }, event => {
      if (event.type === 'permission.asked') void adapter.replyPermission({ runId: scope.task_id, requestID: event.properties.id, reply: 'once' });
    });
    if (failure) throw failure;
    assert.equal(run.status, 'done', run.error);
    assert.ok(assembled === expected, 'reassembled wire text equals the full runtime document');
    assert.ok(pageSizes.length >= 2);
    assert.equal(run.toolCalls.length, requests - 1);
    assert.ok(run.toolCalls.every(tool => tool.ok && tool.name.startsWith('yan_skills_')));
    const spill = path.join(root, 'opencode-runtime-v2', 'data', 'opencode', 'tool-output');
    assert.deepEqual(fs.existsSync(spill) ? fs.readdirSync(spill) : [], []);
    t.diagnostic(JSON.stringify({ pageSizes, sha256: crypto.createHash('sha256').update(assembled).digest('hex'),
      tools: run.toolCalls.map(tool => tool.name) }));
  });
}
