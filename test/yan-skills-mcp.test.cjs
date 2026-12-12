'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const test = require('node:test');

const appRoot = path.resolve(__dirname, '..');

test('find_skills searches the local enabled catalog without network and replaces listing', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-local-skill-find-'));
  const client = createClient(dataDir);
  t.after(() => { client.child.kill(); fs.rmSync(dataDir, {recursive:true,force:true}); });
  const dir = path.join(dataDir,'skills','local-needle'); fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'SKILL.md'),'---\nname: local-needle\ndescription: uniquevisualneedle workflow\n---\nLocal instructions.');
  const call = async args => (await client.request('tools/call',{name:'find_skills',arguments:args})).result;
  const all = await call({}); assert.equal(all.isError,false);
  assert.ok(all.structuredContent.skills.some(skill=>skill.id==='local-needle'));
  const found = await call({query:'uniquevisualneedle'});
  assert.equal(found.structuredContent.count,1);
  assert.equal(found.structuredContent.skills[0].id,'local-needle');
  assert.equal((await call({query:'no-such-skill-unique'})).structuredContent.count,0);
  fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({customSkills:[],disabledSkills:['local-needle']}));
  assert.equal((await call({query:'uniquevisualneedle'})).structuredContent.count,0);
  assert.ok(!(await client.request('tools/list')).result.tools.some(tool=>tool.name==='list_installed_skills'));
});



function createClient(dataDir, extraEnv = {}) {
  const skillsRoot = path.join(dataDir, 'skills');
  fs.mkdirSync(skillsRoot, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ customSkills: [] }), 'utf8');
  const child = spawn(process.execPath, [path.join(appRoot, 'lib', 'yan-skills-mcp.js')], {
    cwd: appRoot,
    env: {
      ...process.env,
      YAN_SKILLS_ROOT: skillsRoot,
      YAN_SKILLS_DATA_DIR: dataDir,
      YAN_SKILLS_CONFIG_PATH: path.join(dataDir, 'config.json'),
      YAN_SKILLS_APP_ROOT: appRoot,
      YAN_SKILLS_CLI: path.join(appRoot, 'node_modules', 'skills', 'bin', 'cli.mjs'),
      YAN_SKILLS_ALLOW_NETWORK: 'false',
      ...extraEnv
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let buffer = '';
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        const message = JSON.parse(line);
        pending.get(message.id)?.(message);
        pending.delete(message.id);
      }
      newline = buffer.indexOf('\n');
    }
  });
  let id = 0;
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => reject(new Error(`MCP timeout: ${method}`)), 10_000);
    pending.set(requestId, message => {
      clearTimeout(timer);
      resolve(message);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params })}\n`);
  });
  return { child, request };
}

async function readPage(client, name, args) {
  const { result } = await client.request('tools/call', { name, arguments: args });
  assert.equal(result.isError, false, result.structuredContent?.error);
  assert.equal(result.content.length, 1);
  const wire = result.content[0].text;
  assert.ok(Buffer.byteLength(wire) <= 50 * 1024, 'MCP text fits the V2 byte limit');
  assert.equal(wire.split('\n').length, 1, 'document newlines stay inside the JSON string');
  const page = JSON.parse(wire);
  assert.deepEqual(page, result.structuredContent);
  return page;
}

test('custom agents survive stale settings saves, concurrent creators and a restarted MCP', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-agent-create-'));
  const clients = [createClient(dir), createClient(dir)];
  t.after(() => { for (const client of clients) client.child.kill(); fs.rmSync(dir, { recursive: true, force: true }); });
  const configPath = path.join(dir, 'config.json');
  const agent = { id: 'custom-whale', name: '大肥鱼', description: 'Q 版梗图', systemPrompt: '完整原稿', tools: ['yan_media_generate_image'] };
  const legacy = { ...agent, id: 'custom-existing' };
  const stale = { customAgents: [legacy] };
  fs.writeFileSync(configPath, JSON.stringify(stale));
  const create = client => client.request('tools/call', { name: 'create_agent', arguments: agent });
  const attempts = await Promise.all(clients.map(create));
  assert.deepEqual(attempts.map(res => res.result.isError).sort(), [false, true]);
  const { createConfigStore } = require('../lib/main/config');
  const { writeAtomic } = require('../lib/yan-core/store');
  const store = createConfigStore({ configPath, ensureDirs() {}, safeStorage: { isEncryptionAvailable: () => false }, writeAtomic });
  store.saveConfig(stale);
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath)).customAgents.map(a => a.id), [legacy.id, agent.id]);
  const prompt = require('../lib/custom-agent-prompt-files').promptFilePath(dir, agent.id);
  fs.writeFileSync(prompt, '在编辑器里修改的原稿');
  clients.push(createClient(dir)); // This fixture replaces config.json with an empty settings snapshot.
  const list = async () => (await readPage(clients.at(-1), 'list_agents', {})).agents;
  assert.deepEqual((await list()).map(a => a.id), [legacy.id, agent.id]);
  assert.equal((await list())[1].systemPrompt, '在编辑器里修改的原稿');
  await readPage(clients[0], 'create_agent', { ...agent, systemPrompt: '新版原稿', replace_existing: true });
  store.saveConfig(stale);
  assert.equal((await list())[1].systemPrompt, '新版原稿');
  const profiles = require('../lib/custom-agent-store');
  profiles.updateTools(configPath, agent.id, ['read']);
  assert.deepEqual((await list())[1].tools, ['read']);
  profiles.remove(configPath, legacy.id);
  store.saveConfig(stale);
  assert.deepEqual((await list()).map(a => a.id), [agent.id]);
});

async function finishInstructions(client, args, first) {
  let text = first.instructions;
  let page = first;
  while (!page.complete) {
    assert.equal(page.next.byte_offset, Buffer.byteLength(text));
    page = await readPage(client, 'read_skill_resource', { ...args, ...page.next });
    assert.ok(page.contentBytes > 0);
    assert.equal(page.byteOffset, Buffer.byteLength(text));
    text += page.content;
  }
  assert.equal(page.next, undefined);
  assert.equal(Buffer.byteLength(text), first.instructionBytes);
  assert.equal(crypto.createHash('sha256').update(text).digest('hex'), first.instructionSha256);
  return text;
}

test('pet tool exposes functional data binding and installs a widget without artwork', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-pet-mcp-'));
  const client = createClient(dataDir);
  t.after(() => { client.child.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const listed = await client.request('tools/list');
  const tool = listed.result.tools.find(item => item.name === 'install_pet');
  assert.ok(tool.inputSchema.properties.layout.enum.includes('widget'));
  assert.ok(tool.inputSchema.properties.layout.enum.includes('web'));
  assert.ok(tool.inputSchema.properties.frontend.properties.js);
  assert.ok(tool.inputSchema.properties.data_source.properties.connection_id);
  const installed = await client.request('tools/call', { name: 'install_pet', arguments: {
    name: 'Account balance', layout: 'widget', data_source: {
      url: 'https://balance.example/account', value_path: ['data', 'balance']
    }
  } });
  assert.equal(installed.result.isError, false);
  assert.equal(installed.result.structuredContent.pet.layout, 'widget');
  const petId = installed.result.structuredContent.pet.id;
  const pets = await client.request('tools/call', { name: 'list_pets', arguments: {} });
  assert.ok(pets.result.structuredContent.pets.some(item => item.id === petId && item.dataSource));
  const web = await client.request('tools/call', { name: 'install_pet', arguments: {
    name: 'Custom balance', layout: 'web', frontend: { html: '<strong id="amount"></strong>',
      js: 'yanPet.onData(d=>{if(d.status==="ready")amount.textContent=d.text})', width: 320, height: 140 }
  } });
  assert.equal(web.result.isError, false);
  const webPets = await client.request('tools/call', { name: 'list_pets', arguments: {} });
  assert.ok(webPets.result.structuredContent.pets.some(item => item.id === web.result.structuredContent.pet.id && item.layout === 'web'));
});

test('read_skill redirects external Skill ids to file tools instead of refusing', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skills-external-hint-'));
  const client = createClient(dataDir);
  t.after(() => {
    client.child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const result = (await client.request('tools/call', {
    name: 'read_skill',
    arguments: { id: 'claude-demo-missing', task_id: 'external-run' }
  })).result;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.skipped, true);
  assert.match(result.structuredContent.error, /read\/glob\/grep/);
  assert.match(result.structuredContent.skipNotice, /不要因本工具未找到而拒绝/);
  const tools = await client.request('tools/list');
  const tool = tools.result.tools.find(item => item.name === 'read_skill');
  assert.match(tool.description, /cannot load external or other-Agent Skills/);
});

test('disabling a loaded skill blocks cached instructions and resources until re-enabled', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skills-disabled-'));
  const client = createClient(dataDir);
  t.after(() => { client.child.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const call = async (name, extra = {}) => (await client.request('tools/call', {
    name, arguments: { id: 'market-anysearch', task_id: 'same-run', ...extra }
  })).result;
  assert.equal((await call('read_skill')).structuredContent.ok, true);
  assert.equal((await call('read_skill_resource', { path: '$instructions' })).structuredContent.ok, true);
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ customSkills: [], disabledSkills: ['market-anysearch', 'awesome-design-md'] }));
  const list = await call('find_skills');
  assert.ok(!list.structuredContent.skills.some(skill => skill.id === 'market-anysearch'));
  for (const [name, extra] of [
    ['read_skill', {}], ['read_skill_resource', { path: '$instructions' }],
    ['read_skill_resources', { chunks: [{ path: '$instructions', chunk_index: 0 }] }],
  ]) {
    const denied = await call(name, extra);
    assert.equal(denied.isError, true, name);
    assert.doesNotMatch(JSON.stringify(denied), /AnySearch/);
  }
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ customSkills: [], disabledSkills: [] }));
  assert.equal((await call('read_skill')).structuredContent.ok, true);
  assert.equal((await call('read_skill_resource', { path: '$instructions' })).structuredContent.ok, true);
});

test('read_skill returns a structured per-task skip without failing MCP', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skills-mcp-'));
  const largeSkillId = 'lossless-large';
  const largeSkillDirectory = path.join(dataDir, 'skills', largeSkillId);
  fs.mkdirSync(largeSkillDirectory, { recursive: true });
  fs.writeFileSync(path.join(largeSkillDirectory, 'SKILL.md'), [
    '---',
    `name: ${largeSkillId}`,
    'description: Large deterministic Skill fixture',
    '---',
    '',
    '# Lossless fixture',
    ...Array.from({ length: 1_500 }, (_, index) => `Rule ${index}: preserve this exact UTF-8 text 测试 ${index}.`),
    ''
  ].join('\n'), 'utf8');
  const client = createClient(dataDir);
  t.after(() => {
    client.child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const listed = await client.request('tools/list');
  const readSkill = listed.result.tools.find(tool => tool.name === 'read_skill');
  const readResource = listed.result.tools.find(tool => tool.name === 'read_skill_resource');
  const readResources = listed.result.tools.find(tool => tool.name === 'read_skill_resources');
  assert.equal(readSkill.inputSchema.properties.task_id.type, 'string');
  assert.equal(readResource.inputSchema.properties.chunk_index.type, 'integer');
  assert.equal(readResources.inputSchema.properties.chunks.type, 'array');
  assert.equal(readResource.inputSchema.properties.byte_offset.type, 'integer');
  assert.equal(readResources.inputSchema.properties.cursor.type, 'object');
  assert.deepEqual(readSkill.inputSchema.required, ['id', 'task_id']);

  const available = await client.request('tools/call', {
    name: 'read_skill',
    arguments: { id: 'market-anysearch', task_id: 'run-success' }
  });
  assert.equal(available.result.isError, false);
  assert.equal(available.result.structuredContent.ok, true);
  assert.match(available.result.structuredContent.instructions, /AnySearch/i);
  assert.equal(available.result.structuredContent.delivery, 'inline');
  assert.equal(available.result.structuredContent.complete, true);
  assert.equal('skillDocument' in available.result.structuredContent, false);

  const scope = { id: largeSkillId, task_id: 'run-hallmark' };
  const hallmarkResult = await readPage(client, 'read_skill', scope);
  assert.equal(hallmarkResult.delivery, 'chunked');
  assert.equal(hallmarkResult.complete, false);
  assert.equal(hallmarkResult.inputTokensPerSecond, 10_000);
  assert.equal(hallmarkResult.chunkBytes, 64 * 1024);
  assert.equal(hallmarkResult.chunkCount >= 2, true);
  assert.match(hallmarkResult.instructions, /^# Lossless fixture/);
  assert.equal('skillDocument' in hallmarkResult, false);
  await finishInstructions(client, scope, hallmarkResult);

  const cachedHallmark = await client.request('tools/call', {
    name: 'read_skill',
    arguments: { id: largeSkillId, task_id: 'run-hallmark' }
  });
  assert.equal(cachedHallmark.result.structuredContent.cacheHit, true);

  // A slow learned speed is now respected as a real tier instead of being
  // floored to the 10k baseline: 1k tokens/s delivers 16KB chunks.
  const conservative = await client.request('tools/call', {
    name: 'read_skill',
    arguments: { id: largeSkillId, task_id: 'run-conservative', input_tokens_per_second: 1_000 }
  });
  assert.equal(conservative.result.structuredContent.chunkBytes, 16 * 1024);
  assert.equal(conservative.result.structuredContent.inputTokensPerSecond, 1_000);

  const called = await client.request('tools/call', {
    name: 'read_skill',
    arguments: { id: 'definitely-missing-skill', task_id: 'run-test' }
  });
  assert.equal(called.result.isError, false);
  assert.equal(called.result.structuredContent.ok, false);
  assert.equal(called.result.structuredContent.skipped, true);
  assert.equal(called.result.structuredContent.attempts, 1);
  assert.match(called.result.structuredContent.skipNotice, /1 次/);

  const repeated = await client.request('tools/call', {
    name: 'read_skill',
    arguments: { id: 'definitely-missing-skill', task_id: 'run-test' }
  });
  assert.deepEqual(repeated.result.structuredContent, called.result.structuredContent);
});

test('high-throughput Hallmark delivery includes instructions in the first model-visible page', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skills-speed-'));
  const hallmarkDirectory = path.join(dataDir, 'skills', 'hallmark');
  fs.mkdirSync(path.dirname(hallmarkDirectory), { recursive: true });
  fs.cpSync(path.join(appRoot, 'lib', 'skills', 'hallmark'), hallmarkDirectory, { recursive: true });
  const client = createClient(dataDir);
  try {
    const scope = { id: 'hallmark', task_id: 'speed-test', input_tokens_per_second: 10_000 };
    const first = await readPage(client, 'read_skill', scope);
    assert.equal(first.delivery, 'chunked');
    assert.equal(first.complete, false);
    assert.ok(first.instructions.length > 0 && first.instructionBytes > 60_000);
    await finishInstructions(client, scope, first);
  } finally {
    client.child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('oversized catalog metadata leaves short instructions visible inline', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skill-page-metadata-'));
  const scope = { id: 'large-description', task_id: 'metadata-run' };
  const directory = path.join(dataDir, 'skills', scope.id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: large-description\ndescription: ' + '长'.repeat(18_000) +
    '\n---\nRead the [notes](notes.md).');
  fs.writeFileSync(path.join(directory, 'notes.md'), 'Notes.');
  const client = createClient(dataDir);
  t.after(() => { client.child.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const page = await readPage(client, 'read_skill', scope);
  assert.equal(page.complete, true);
  assert.equal(page.name, scope.id);
  assert.deepEqual(page.referencedFiles, ['notes.md']);
  assert.ok(page.instructions.startsWith('Read the [notes](notes.md).'));
});

test('escaped UTF-8 pages preserve whole resources and previously issued logical chunk indices', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skill-utf8-pages-'));
  const scope = { id: 'page-fixture', task_id: 'page-run' };
  const directory = path.join(dataDir, 'skills', scope.id);
  fs.mkdirSync(directory, { recursive: true });
  const instructions = 'Begin\n' + '中🙂"\\\n\t\u001f'.repeat(3_300) + 'End';
  fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\nname: page-fixture\ndescription: Pages\n---\n' + instructions);
  const chunkBytes = 65_536;
  // The 4-byte character straddles the old logical chunk boundary.
  const head = 'a'.repeat(chunkBytes - 1);
  const tail = '🙂' + instructions;
  const target = path.join(directory, 'notes.md');
  fs.writeFileSync(target, head + tail);
  fs.writeFileSync(path.join(directory, 'empty.md'), '');
  const client = createClient(dataDir);
  t.after(() => { client.child.kill(); fs.rmSync(dataDir, { recursive: true, force: true }); });

  const first = await readPage(client, 'read_skill', scope);
  assert.ok(first.instructionBytes < 50 * 1024, 'raw bytes alone would have qualified as inline');
  assert.equal(first.complete, false, 'the JSON-escaped document requires another page');
  assert.ok((await finishInstructions(client, scope, first)).startsWith(instructions));

  const plan = [1, 0].map(chunk_index => ({ path: 'notes.md', chunk_index, chunk_bytes: chunkBytes }));
  const scopeWithChunk = { ...scope, ...plan[1] };
  const part = await readPage(client, 'read_skill_resource', scopeWithChunk);
  assert.equal(part.complete, false);
  const rest = await readPage(client, 'read_skill_resource', { ...scope, ...part.next });
  assert.equal(rest.complete, true);
  assert.equal(rest.byteOffset, part.contentBytes);
  assert.equal(part.content + rest.content, head);
  assert.equal(rest.chunkSha256, crypto.createHash('sha256').update(head).digest('hex'));

  const args = { ...scope, chunks: [...plan, { path: 'empty.md', chunk_index: 0 }] };
  let batch = await readPage(client, 'read_skill_resources', args);
  assert.equal(batch.complete, false);
  assert.equal(batch.chunks[0].path, 'empty.md');
  assert.equal(batch.chunks[0].batchIndex, 2);
  assert.equal(batch.chunks[0].content, '');
  assert.ok(batch.next.cursor.byte_offset > 0, 'continuation falls inside a logical chunk');
  const pieces = ['', ''];
  let pages = 0;
  for (;;) {
    assert.ok(++pages <= 5);
    assert.equal(batch.count, batch.chunks.length);
    for (const item of batch.chunks.filter(chunk => chunk.path === 'notes.md')) {
      assert.equal(item.batchIndex, 1 - item.chunkIndex);
      assert.equal(item.byteOffset, Buffer.byteLength(pieces[item.chunkIndex]));
      assert.equal(item.contentBytes, Buffer.byteLength(item.content));
      pieces[item.chunkIndex] += item.content;
      if (item.complete) assert.equal(crypto.createHash('sha256').update(pieces[item.chunkIndex]).digest('hex'), item.chunkSha256);
    }
    if (batch.complete) break;
    const continued = { ...args, ...batch.next };
    batch = await readPage(client, 'read_skill_resources', continued);
    if (pages === 1) assert.deepEqual(await readPage(client, 'read_skill_resources', continued), batch);
  }
  assert.equal(batch.next, undefined);
  assert.deepEqual(pieces, [head, tail]);

  const readError = async args => (await client.request('tools/call', { name: 'read_skill_resource', arguments: args })).result;
  assert.equal((await readError({ ...scope, ...part.next, task_id: 'different-task' })).isError, true);
  const invalidOffset = await readError({ ...scope, ...plan[0], byte_offset: 1 });
  assert.equal(invalidOffset.isError, true);
  assert.match(invalidOffset.structuredContent.error, /UTF-8/);
  fs.appendFileSync(target, 'revision');
  const stale = await readError({ ...scope, ...part.next });
  assert.equal(stale.isError, true);
  assert.match(stale.structuredContent.error, /已改变/);
});

test('bundled Hallmark ignores a legacy two-file shadow and serves packaged resources', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skills-bundled-shadow-'));
  const shadowDirectory = path.join(dataDir, 'skills', 'hallmark');
  fs.mkdirSync(shadowDirectory, { recursive: true });
  fs.writeFileSync(path.join(shadowDirectory, 'SKILL.md'), [
    '---',
    'name: hallmark',
    'description: Legacy incomplete Hallmark shadow',
    '---',
    '',
    'This stale prompt must never win over the packaged Skill.',
    ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(shadowDirectory, '.yan-skill.json'), JSON.stringify({
    schema: 1,
    id: 'hallmark',
    name: 'Hallmark',
    source: 'bundled'
  }, null, 2), 'utf8');

  const client = createClient(dataDir);
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({
    customSkills: [{
      id: 'hallmark',
      name: 'Hallmark',
      desc: 'Bundled Hallmark',
      source: 'bundled',
      version: 110
    }]
  }), 'utf8');
  try {
    const loaded = await client.request('tools/call', {
      name: 'read_skill',
      arguments: { id: 'hallmark', task_id: 'bundled-shadow-test', input_tokens_per_second: 10_000 }
    });
    assert.equal(loaded.result.isError, false);
    assert.equal(loaded.result.structuredContent.ok, true);
    assert.match(loaded.result.structuredContent.instructions, /21 named themes/);
    assert.doesNotMatch(loaded.result.structuredContent.instructions, /stale prompt/);

    const resource = await client.request('tools/call', {
      name: 'read_skill_resource',
      arguments: {
        id: 'hallmark',
        task_id: 'bundled-shadow-test',
        path: 'references/macrostructures.md',
        chunk_index: 0,
        input_tokens_per_second: 10_000
      }
    });
    assert.equal(resource.result.isError, false);
    assert.equal(resource.result.structuredContent.ok, true);
    assert.match(resource.result.structuredContent.content, /Twenty-one named landing-page shapes/);
  } finally {
    client.child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('learned input speed selects real chunk tiers for the same Skill', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-skills-tiers-'));
  const skillId = 'tier-fixture';
  const skillDirectory = path.join(dataDir, 'skills', skillId);
  fs.mkdirSync(skillDirectory, { recursive: true });
  // ~40KB of unique ASCII lines: 16KB tier -> 3 chunks, 24KB tier -> 2 chunks,
  // 48KB+ tier -> one inline payload.
  fs.writeFileSync(path.join(skillDirectory, 'SKILL.md'), [
    '---',
    `name: ${skillId}`,
    'description: Tier fixture with roughly 40KB of instructions',
    '---',
    '',
    '# Tier fixture',
    ...Array.from({ length: 500 }, (_, index) => `Tier rule ${String(index).padStart(4, '0')}: keep this deterministic line exactly as written for chunking.`),
    ''
  ].join('\n'), 'utf8');
  const client = createClient(dataDir);
  try {
    const slow = await client.request('tools/call', {
      name: 'read_skill',
      arguments: { id: skillId, task_id: 'tier-slow', input_tokens_per_second: 1_000 }
    });
    assert.equal(slow.result.isError, false);
    assert.equal(slow.result.structuredContent.inputTokensPerSecond, 1_000);
    assert.equal(slow.result.structuredContent.delivery, 'chunked');
    assert.equal(slow.result.structuredContent.chunkBytes, 16 * 1024);
    assert.equal(slow.result.structuredContent.chunkCount, 3);

    const medium = await client.request('tools/call', {
      name: 'read_skill',
      arguments: { id: skillId, task_id: 'tier-medium', input_tokens_per_second: 3_000 }
    });
    assert.equal(medium.result.isError, false);
    assert.equal(medium.result.structuredContent.chunkBytes, 24 * 1024);
    assert.equal(medium.result.structuredContent.chunkCount, 2);

    const fast = await client.request('tools/call', {
      name: 'read_skill',
      arguments: { id: skillId, task_id: 'tier-fast', input_tokens_per_second: 60_000 }
    });
    assert.equal(fast.result.isError, false);
    assert.equal(fast.result.structuredContent.delivery, 'inline');
    assert.equal(fast.result.structuredContent.complete, true);
  } finally {
    client.child.kill();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});


test('legacy external sources cannot expose Skills to catalog or management MCP tools', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-project-mcp-'));
  const workspace = path.join(root, 'workspace');
  const dataDir = path.join(root, 'data');
  const external = path.join(root, 'external');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(external, 'example', 'references'), { recursive: true });
  fs.writeFileSync(path.join(external, 'example', 'SKILL.md'), '---\nname: external-example\ndescription: External test\n---\nRead references/detail.md.\n');
  fs.writeFileSync(path.join(external, 'example', 'references', 'detail.md'), 'External resource content');
  const source = require('./fixtures/legacy-skill-source.cjs');
  const registry = require('../lib/skill-registry');
  await source.applyProjectSkillSource({ workspace, sourcePath: external, mode: 'symlink' });
  // The task workspace travels through the harness run context keyed by
  // task_id, not the shared MCP env (which must stay signature-stable).
  const contextDir = path.join(dataDir, 'harness', 'runtime');
  fs.mkdirSync(contextDir, { recursive: true });
  const runContextKey = crypto.createHash('sha256').update('project-run').digest('hex');
  fs.writeFileSync(path.join(contextDir, `${runContextKey}.json`), JSON.stringify({ runId: 'project-run', workspace }));
  const client = createClient(dataDir, { YAN_SKILLS_CONTEXT_DIR: contextDir, YAN_SKILLS_ALLOW_NETWORK: 'true' });
  t.after(() => { client.child.kill(); fs.rmSync(root, { recursive: true, force: true }); });
  const id = source.sourceIdForPath(external);
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ workspace: path.join(root, 'other'), customSkills: [],
    skillSource: { known: [{ id, path: external, mode: 'symlink' }], active: { [registry.workspaceSkillSourceKey(workspace)]: id } } }));
  const read = await client.request('tools/call', { name: 'read_skill', arguments: { id: 'external-example', task_id: 'project-run' } });
  const result = read.result.structuredContent;
  assert.equal(result.ok, false);
  const listed = await client.request('tools/call', { name: 'find_skills', arguments: { task_id: 'project-run' } });
  assert.equal(listed.result.structuredContent.skills.some(skill => skill.id === 'external-example'), false);
  const resource = await client.request('tools/call', { name: 'read_skill_resource', arguments: { id: 'external-example', task_id: 'project-run', path: 'references/detail.md' } });
  assert.equal(resource.result.structuredContent.ok, false);
  const removed = await client.request('tools/call', { name: 'remove_skill', arguments: { id: 'external-example' } });
  assert.equal(removed.result.isError, true);
  const removedPath = await client.request('tools/call', { name: 'remove_skill', arguments: { id: path.join(external, 'example') } });
  assert.equal(removedPath.result.isError, true);
  const installed = await client.request('tools/call', { name: 'install_skill', arguments: { source: path.join(external, 'example') } });
  assert.equal(installed.result.isError, true);
  assert.match(installed.result.structuredContent.error, /不接受本地路径/);
  assert.ok(fs.existsSync(path.join(external, 'example', 'SKILL.md')));
  assert.equal(fs.readFileSync(path.join(external, 'example', 'references', 'detail.md'), 'utf8'), 'External resource content');
});
