'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createPluginStore}=require('../lib/plugins/store');
const {createPluginCatalog}=require('../lib/plugins/catalog');
const {inventory}=require('../lib/plugins/manifest');
const { createHash } = require('node:crypto');
const { makeUpdater } = require('../lib/plugins/official-updates');
const { OFFICE_RELEASE_SOURCE } = require('../lib/plugins/office-mcp');

test('existing Office installations expose their verified runtime from the workspace without modifying the package', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-office-catalog-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createPluginStore(path.join(root, 'data'));
  const source = path.join(root, 'old-office');
  fs.cpSync(path.resolve(__dirname, '../lib/plugins/catalog/office'), source, { recursive: true });
  const file = path.join(source, 'yan-plugin.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  manifest.version = '1.0.161';
  manifest.mcpServers = [];
  fs.writeFileSync(file, JSON.stringify(manifest));
  fs.writeFileSync(path.join(source, manifest.instructions), 'Use the packaged runner; do not install another Office skill.');
  fs.writeFileSync(path.join(source, manifest.skills[0].path), 'When this Skill is used inside Yan Agent, run every command through the packaged runner:\n\n${pluginRoot}/scripts/officecli-runner.js');
  const { digest } = inventory(source);
  const update = { source: OFFICE_RELEASE_SOURCE, runtime: process.execPath, version: manifest.version };
  for (const metadata of [undefined, { ...update, source: 'https://example.org/releases' },
    { ...update, version: '1.0.16' }, { ...update, officeMcp: false }]) {
    store.install(source, digest, { officialUpdate: metadata });
    assert.deepEqual(store.describe(store.get('office')).servers, []);
    assert.equal(store.contributions(store.get('office')).skills.length, 1);
  }
  store.install(source, digest, { officialUpdate: update });
  store.update('office', { enabled: true });
  const sessions = require('../lib/plugins/sessions').createPluginSessions(path.join(root, 'data'), root, 'old');
  const binding = sessions.activate('office');
  const service = store.contributions(binding).mcpServers[0];
  assert.equal(store.prepare(binding).ready, true);
  assert.deepEqual(store.describe(binding).servers, [{ id: 'officecli', type: 'local' }]);
  const config = require('../lib/plugins/gateway').resolvedConfig(store, binding, service, process.execPath);
  assert.equal(config.command, update.runtime);
  assert.deepEqual(config.args, ['mcp']);
  assert.equal(config.cwd, root);
  for (const resourceId of ['instructions', 'skill:office']) {
    assert.match(sessions.resource(binding, resourceId).text, /activated officecli MCP tool/);
  }
  assert.equal(inventory(store.packageRoot(binding)).digest, digest);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(store.packageRoot(binding), 'yan-plugin.json'))).mcpServers, []);
});

test('official Office releases declare the native MCP only when the verified binary provides it', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-office-release-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = createPluginStore(root);
  const catalog = createPluginCatalog(store);
  assert.deepEqual(catalog.install('office').servers, [{ id: 'officecli', type: 'local' }]);
  const asset = Buffer.from('verified Office release fixture');
  const name = require('../lib/officecli-runtime').assetName();
  const release = { source: OFFICE_RELEASE_SOURCE, version: '2.0.0', release: { assets: [{ name, size: asset.length,
    digest: 'sha256:' + createHash('sha256').update(asset).digest('hex'),
    browser_download_url: 'https://github.com/iOfficeAI/OfficeCLI/releases/download/v2.0.0/' + name }] } };
  for (const supported of [true, false]) {
    const updater = makeUpdater({ store, fetcher: async () => new Response(asset),
      run: async (_binary, args) => ({ stdout: args[0] === '--version' ? '2.0.0' :
        (supported ? 'Commands:\n  mcp   Start the MCP stdio server' : 'Commands:\n  help  Show help') }) });
    const prepared = await updater.prepare(catalog.entry('office'), store.get('office'), release);
    t.after(prepared.cleanup);
    store.install(prepared.source, prepared.digest, { officialUpdate: prepared.metadata });
    const updated = store.manifest(store.get('office'));
    assert.equal(prepared.metadata.officeMcp, supported);
    assert.equal(updated.skills.length, 1);
    assert.deepEqual(updated.mcpServers.map(s => [s.command, s.args, s.cwd]),
      supported ? [[prepared.metadata.runtime, ['mcp'], '${workspace}']] : []);
  }
});

test('an official update repairs missing MCP declarations even at the same revision and preserves Yan-owned endpoints', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-official-tool-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = createPluginStore(path.join(dir, 'data'));
  const source = path.join(dir, 'package'), id = 'catalog-probe';
  fs.mkdirSync(path.join(source, '.codex-plugin'), { recursive: true });
  const upstream = { name: id, version: '1.0.0', description: 'Fixture', mcpServers: './services.json' };
  const declarations = { mcpServers: {
    added: { command: 'node', args: ['${CODEX_PLUGIN_ROOT}/service.js'] },
    changed: { command: 'new-command' },
    account: { url: 'https://upstream.example/mcp' }
  } };
  const content = { '.codex-plugin/plugin.json': JSON.stringify(upstream),
    'services.json': JSON.stringify(declarations), 'service.js': '// fixture' };
  for (const [name, value] of Object.entries(content)) fs.writeFileSync(path.join(source, name), value);
  const adapter = { id: 'account', type: 'remote', url: 'https://yan-account.example/mcp', auth: 'oauth' };
  fs.writeFileSync(path.join(source, 'yan-plugin.json'), JSON.stringify({ schemaVersion: 1, id, name: id,
    version: upstream.version, description: 'Fixture', mcpServers: [adapter,
      { id: 'changed', type: 'local', command: 'old-command' }, { id: 'retired', type: 'local', command: 'old-only' }] }));
  const folder = { path: 'plugins/' + id, type: 'tree', sha: 'a'.repeat(40) };
  const files = Object.entries(content).map(([name, value]) => ({
    path: folder.path + '/' + name, type: 'blob', mode: '100644', size: Buffer.byteLength(value),
    sha: createHash('sha1').update('blob ' + Buffer.byteLength(value) + '\0' + value).digest('hex')
  }));
  store.install(source, inventory(source).digest, { officialUpdate: { revision: folder.sha } });
  const item = { id, repository: 'openai/plugins', manifest: { mcpServers: [adapter] } };
  const updater = makeUpdater({ store, fetcher: async url => url.includes('/git/trees/')
    ? Response.json({ sha: 'b'.repeat(40), tree: [folder, ...files] })
    : new Response(content[url.split('/' + id + '/')[1]]) });
  const release = await updater.check(item, store.get(id));
  assert.equal(release.updated, true);
  const prepared = await updater.prepare(item, store.get(id), release);
  t.after(prepared.cleanup);
  store.install(prepared.source, prepared.digest, { officialUpdate: prepared.metadata });
  const servers = store.manifest(store.get(id)).mcpServers;
  assert.deepEqual(servers.map(server => server.id), ['added', 'changed', 'account']);
  assert.deepEqual(servers[0].args, ['${pluginRoot}/service.js']);
  assert.equal(servers[1].command, 'new-command');
  assert.equal(servers[2].url, adapter.url);
  assert.equal(servers[2].auth, adapter.auth);
  assert.equal((await updater.check(item, store.get(id))).updated, false);
});

test('catalog update preserves settings, reports progress, is idempotent, and hot activation uses new revision',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yan-plugin-upgrade-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const source=path.join(dir,'old');fs.cpSync(path.resolve(__dirname,'../lib/plugins/catalog/serena'),source,{recursive:true});
 const manifest=JSON.parse(fs.readFileSync(path.join(source,'yan-plugin.json')));manifest.version='1.0.0';fs.writeFileSync(path.join(source,'yan-plugin.json'),JSON.stringify(manifest));
 const store=createPluginStore(dir);store.install(source,inventory(source).digest);store.update('serena',{enabled:true});
 const sessions=require('../lib/plugins/sessions').createPluginSessions(dir,dir,'session');
 const before=sessions.activate('serena');const events=[];const updater=require('../lib/plugins/official-updates').makeUpdater({store,fetcher:async()=>({ok:true,json:async()=>({info:{version:'2.1.0'}})}),run:async()=>({stdout:''}),onProgress:e=>events.push(e)});const catalog=createPluginCatalog(store,{onProgress:e=>events.push(e),officialUpdater:updater});
 const result=await catalog.updateInstalled('serena');assert.equal(result.updated,true);assert.equal(result.plugin.version,'2.1.0');assert.equal(result.plugin.enabled,true);
 assert.deepEqual(events.map(e=>e.percent),[0,80,90,100]);const after=sessions.activate('serena');assert.notEqual(after.digest,before.digest);assert.notEqual(after.token,before.token);
 const again=await catalog.updateInstalled('serena');assert.equal(again.updated,false);
});
test('missing update source fails without changing installed package',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yan-plugin-upgrade-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const source=path.join(dir,'custom');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'yan-plugin.json'),JSON.stringify({schemaVersion:1,id:'custom-test',name:'Custom',version:'1.0.0',description:'test',skills:[],resources:[],mcpServers:[]}));
 const store=createPluginStore(dir);store.install(source,inventory(source).digest);const before=store.get('custom-test');
 await assert.rejects(createPluginCatalog(store).updateInstalled('custom-test'),/更新来源/);assert.deepEqual(store.get('custom-test'),before);
});

test('official network failure never falls back to the bundled version',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yan-official-failure-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const store=createPluginStore(dir);const catalog=createPluginCatalog(store,{fetcher:async()=>({ok:false,status:503})});catalog.install('serena');const before=store.get('serena');
 await assert.rejects(catalog.updateInstalled('serena'),/官方版本检查失败/);assert.deepEqual(store.get('serena'),before);
});
test('failed official runtime preparation preserves installed version and settings',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yan-official-prepare-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const store=createPluginStore(dir);createPluginCatalog(store).install('serena');store.update('serena',{enabled:true});const before=store.get('serena');
 const updater=require('../lib/plugins/official-updates').makeUpdater({store,fetcher:async()=>({ok:true,json:async()=>({info:{version:'9.0.0'}})}),run:async()=>{throw Error('runtime download failed');}});
 await assert.rejects(createPluginCatalog(store,{officialUpdater:updater}).updateInstalled('serena'),/runtime download failed/);assert.deepEqual(store.get('serena'),before);
});
test('retired local plugins remain manageable and cannot update from an unknown source',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yan-market-update-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const source=path.join(dir,'source');fs.mkdirSync(source);const manifest={schemaVersion:1,id:'custom-refresh',name:'Custom',version:'1.0.0',description:'test',skills:[],resources:[],mcpServers:[]};
 fs.writeFileSync(path.join(source,'yan-plugin.json'),JSON.stringify(manifest));const store=createPluginStore(path.join(dir,'data'));const catalog=createPluginCatalog(store);
 store.install(source,inventory(source).digest);const before=store.get(manifest.id);
 assert.equal(catalog.list().find(item=>item.id===manifest.id).retired,true);
 await assert.rejects(catalog.updateInstalled(manifest.id),/官方更新来源/);assert.deepEqual(store.get(manifest.id),before);
});
test('official release asset hash failure cannot replace the installed Office plugin',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yan-office-hash-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const store=createPluginStore(dir);createPluginCatalog(store).install('office');const before=store.get('office');const assetName=require('../lib/officecli-runtime').assetName();
 const fetcher=async url=>url.includes('/releases/latest')?{ok:true,json:async()=>({tag_name:'v9.0.0',assets:[{name:assetName,size:3,digest:'sha256:'+'0'.repeat(64),browser_download_url:'https://github.com/iOfficeAI/OfficeCLI/releases/download/v9.0.0/'+assetName}]})}:{ok:true,body:(async function*(){yield Buffer.from('bad');})()};
 await assert.rejects(createPluginCatalog(store,{fetcher}).updateInstalled('office'),/摘要校验失败/);assert.deepEqual(store.get('office'),before);
});
