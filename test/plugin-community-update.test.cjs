'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createPluginStore } = require('../lib/plugins/store');
const { createRepositoryInstaller } = require('../lib/plugins/repository-install');
const { createNetwork } = require('./helpers/community-plugin-network.cjs');
async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-community-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const network = createNetwork(), store = createPluginStore(root);
  const installer = createRepositoryInstaller({ store, fetcher: (...args) => network.fetch(...args) });
  await installer.install('alice/YanPlugin-demo');
  return { store, network, installer };
}
test('unlisted repository updates pinned content, preserves state and reports no change', async t => {
  const { store, network, installer } = await fixture(t);
  store.update('YanPlugin-demo', { enabled: true });
  const old = store.get('YanPlugin-demo');
  assert.equal((await installer.updateInstalled(old.id)).updated, false);
  network.revision = 'c'.repeat(40); network.version = '1.1.0';
  const result = await installer.updateInstalled(old.id);
  assert.equal(result.updated, true); assert.equal(result.plugin.version, '1.1.0');
  assert.equal(result.plugin.enabled, true); assert.equal(store.get(old.id).epoch, old.epoch);
  assert.match(store.get(old.id).source, /@c{40}$/);
  assert.ok(network.requests.some(url => url.includes('/' + 'c'.repeat(40) + '/yan-plugin.json')));
  assert.equal((await installer.updateInstalled(old.id)).updated, false);
});
test('download failure and concurrent removal cannot replace or resurrect installation', async t => {
  const { store, network, installer } = await fixture(t);
  const old = store.get('YanPlugin-demo'), fetcher = network.fetch;
  network.revision = 'd'.repeat(40); network.version = '1.2.0';
  network.fetch = async url => url.endsWith('/instructions.md') ? new Response('', { status: 503 }) : fetcher(url);
  await assert.rejects(installer.updateInstalled(old.id), /下载失败/);
  assert.deepEqual(store.get(old.id), old);
  network.fetch = async url => { if (url.endsWith('/instructions.md')) store.remove(old.id); return fetcher(url); };
  await assert.rejects(installer.updateInstalled(old.id), /状态在更新期间发生变化/);
  assert.equal(store.get(old.id), null);
});
test('explicit ref is retained and used for future checks', async t => {
  const { store, network, installer } = await fixture(t);
  await installer.install('alice/YanPlugin-demo@stable');
  network.requests.length = 0;
  await installer.updateInstalled('YanPlugin-demo');
  assert.equal(store.get('YanPlugin-demo').repositoryRef, 'stable');
  assert.ok(network.requests.some(url => url.endsWith('/commits/stable')));
});
