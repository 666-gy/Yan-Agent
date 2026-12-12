'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPluginStore } = require('../lib/plugins/store');
const { createRepositoryInstaller, parseRepositoryInput } = require('../lib/plugins/repository-install');
const officialMarket = require('../lib/plugins/official-market');

const OWNER = 'acme';
const REPO = 'YanPlugin-demo';
const REVISION = 'a'.repeat(40);
const API = `https://api.github.com/repos/${OWNER}/${REPO}`;

function manifest(overrides = {}) {
  return {
    schemaVersion: 1, id: REPO, version: '1.0.0', name: '演示插件',
    description: '用于验证仓库直装的最小插件。', instructions: 'instructions.md',
    skills: [{ id: 'demo', name: '演示技能', description: '读取说明并回答。', path: 'skills/demo/SKILL.md' }],
    ...overrides
  };
}

function files(overrides = {}) {
  return {
    'yan-plugin.json': Buffer.from(JSON.stringify(manifest(overrides.manifest))),
    'instructions.md': Buffer.from('# 演示插件\n'),
    'skills/demo/SKILL.md': Buffer.from('---\nname: demo\n---\n\n读取说明并回答。\n'),
    ...overrides.files
  };
}

function json(value, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } }); }

function mockFetcher(source, { revision = REVISION, branch = 'main', tree, repoStatus = 200 } = {}) {
  const entries = tree || Object.entries(source).map(([file, bytes]) => ({ path: file, mode: '100644', type: 'blob', size: bytes.length, sha: 'c'.repeat(40) }));
  const rawPrefix = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${revision}/`;
  return async url => {
    if (url === API) {
      if (repoStatus !== 200) return new Response('missing', { status: repoStatus });
      return json({ default_branch: branch, private: false });
    }
    if (url === `${API}/commits/${encodeURIComponent(branch)}`) return json({ sha: revision });
    if (url.startsWith(`${API}/git/trees/`)) return json({ truncated: false, tree: entries });
    if (url.startsWith(rawPrefix)) {
      const file = decodeURIComponent(url.slice(rawPrefix.length));
      const bytes = source[file];
      return bytes ? new Response(bytes, { status: 200 }) : new Response('missing', { status: 404 });
    }
    throw new Error(`unexpected request: ${url}`);
  };
}

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-repo-install-test-'));
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }); });
  const dataDir = path.join(root, 'data');
  return { root, dataDir, store: createPluginStore(dataDir), installer: extra => createRepositoryInstaller({ store: createPluginStore(dataDir), ...extra }) };
}

test('parses repository inputs without accepting arbitrary hosts', () => {
  assert.deepEqual(parseRepositoryInput('acme/YanPlugin-demo'), { owner: 'acme', repo: 'YanPlugin-demo', ref: '' });
  assert.deepEqual(parseRepositoryInput('https://github.com/acme/YanPlugin-demo.git'), { owner: 'acme', repo: 'YanPlugin-demo', ref: '' });
  assert.deepEqual(parseRepositoryInput('github.com/acme/YanPlugin-demo@v1.2.0'), { owner: 'acme', repo: 'YanPlugin-demo', ref: 'v1.2.0' });
  assert.throws(() => parseRepositoryInput('https://gitlab.com/acme/YanPlugin-demo'), /格式/);
  assert.throws(() => parseRepositoryInput('acme'), /格式/);
  assert.throws(() => parseRepositoryInput(''), /请输入/);
});

test('preview pins the commit and reports the manifest without installing', async t => {
  const f = workspace(t);
  const source = files();
  const preview = await f.installer({ fetcher: mockFetcher(source) }).preview('acme/YanPlugin-demo');
  assert.equal(preview.repository, 'acme/YanPlugin-demo');
  assert.equal(preview.revision, REVISION);
  assert.equal(preview.manifest.id, REPO);
  assert.equal(preview.fileCount, 3);
  assert.equal(f.store.list().length, 0);
});

test('installs a community repository disabled, with a pinned source', async t => {
  const f = workspace(t);
  const source = files();
  const result = await f.installer({ fetcher: mockFetcher(source) }).install('acme/YanPlugin-demo');
  assert.equal(result.plugin.id, REPO);
  assert.equal(result.plugin.enabled, false);
  assert.equal(result.plugin.ready, true);
  assert.equal(result.revision, REVISION);
  assert.match(result.digest, /^[a-f0-9]{64}$/);
  const record = f.store.get(REPO);
  assert.equal(record.source, `github:${OWNER}/${REPO}@${REVISION}`);
  assert.equal(record.digest, result.digest);
});

test('rejects a repository whose name does not match the manifest id', async t => {
  const f = workspace(t);
  const source = files({ manifest: { id: 'YanPlugin-other' } });
  await assert.rejects(f.installer({ fetcher: mockFetcher(source) }).preview('acme/YanPlugin-demo'), /仓库名必须与插件 ID 一致/);
});

test('rejects symlinks and submodules in the repository tree', async t => {
  const f = workspace(t);
  const source = files();
  const tree = Object.keys(source).map(file => ({ path: file, mode: '100644', type: 'blob', size: source[file].length, sha: 'c'.repeat(40) }));
  tree.push({ path: 'link.md', mode: '120000', type: 'blob', size: 4, sha: 'd'.repeat(40) });
  await assert.rejects(f.installer({ fetcher: mockFetcher(source, { tree }) }).preview('acme/YanPlugin-demo'), /符号链接或子模块/);
});

test('rejects traversal paths before writing anything', async t => {
  const f = workspace(t);
  const source = files();
  const tree = Object.keys(source).map(file => ({ path: file, mode: '100644', type: 'blob', size: source[file].length, sha: 'c'.repeat(40) }));
  tree.push({ path: '../escape.md', mode: '100644', type: 'blob', size: 1, sha: 'd'.repeat(40) });
  await assert.rejects(f.installer({ fetcher: mockFetcher(source, { tree }) }).preview('acme/YanPlugin-demo'), /不安全的路径/);
});

test('refuses to install when the branch moved after preview', async t => {
  const f = workspace(t);
  const source = files();
  const installer = f.installer({ fetcher: mockFetcher(source, { revision: 'b'.repeat(40) }) });
  await assert.rejects(installer.install('acme/YanPlugin-demo', { expectedRevision: REVISION }), /预览后已更新/);
});

test('reports a missing or private repository clearly', async t => {
  const f = workspace(t);
  const installer = f.installer({ fetcher: mockFetcher(files(), { repoStatus: 404 }) });
  await assert.rejects(installer.preview('acme/YanPlugin-demo'), /不是公开仓库/);
});

test('official market refresh keeps working', async t => {
  const f = workspace(t);
  const entry = {
    id: 'YanPlugin-demo', name: '演示插件', description: '演示', category: 'productivity',
    repository: `${OWNER}/${REPO}`, revision: REVISION, digest: 'e'.repeat(64), download: true,
    manifest: manifest(), files: [{ path: 'yan-plugin.json', bytes: 10, sha256: 'f'.repeat(64) }]
  };
  const fetcher = async () => json({ schemaVersion: 1, plugins: [entry] });
  const cache = await officialMarket.refresh(f.dataDir, fetcher, 'https://example.test/catalog.json');
  assert.equal(cache.plugins.length, 1);
  assert.equal(officialMarket.status(f.dataDir).count, 1);
  assert.equal(officialMarket.readCache(f.dataDir).plugins[0].id, 'YanPlugin-demo');
});
