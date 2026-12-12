'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createCommunityMarket } = require('../lib/plugins/community-market');
const { createRepositoryInstaller } = require('../lib/plugins/repository-install');
const { createPluginStore } = require('../lib/plugins/store');
const { createNetwork } = require('./helpers/community-plugin-network.cjs');
function fixture(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-community-test-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const network = createNetwork();
  const market = createCommunityMarket({ dataDir, fetcher: network.fetch });
  return { dataDir, network, market };
}
test('discovers unlisted plugins, distinguishes owners, persists cache and installs without catalog', async t => {
  const { market, network, dataDir } = fixture(t);
  const response = await market.refresh();
  assert.deepEqual(response.warnings, []);
  const rows = market.list([]);
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].marketKey, rows[1].marketKey);
  assert.ok(rows.every(row => row.catalogSource === 'community' && !row.installed));
  const store = createPluginStore(dataDir), installer = createRepositoryInstaller({ store, fetcher: network.fetch });
  const preview = await installer.preview('alice/YanPlugin-demo');
  await installer.install('alice/YanPlugin-demo', { expectedRevision: preview.revision });
  const current = store.list()[0];
  const listed = market.list([{ ...current, installation: current, installed: true, catalogSource: 'local' }]);
  assert.equal(listed.length, 2);
  assert.equal(listed.filter(row => row.installed).length, 1);
  assert.equal(listed.find(row => row.installed).repository, 'alice/YanPlugin-demo');
  await assert.rejects(installer.install('bob/YanPlugin-demo'), /另一个来源/);
  assert.equal(store.list()[0].enabled, false);
  assert.match(store.get('YanPlugin-demo').source, /^github:alice\//);
  assert.equal(createCommunityMarket({ dataDir }).list([]).length, 2);
});
test('failed discovery preserves cache and returns a visible warning', async t => {
  const { market, network } = fixture(t);
  await market.refresh(); network.offline = true;
  const response = await market.refresh();
  assert.match(response.warnings.join(' '), /限流/);
  assert.equal(market.list([]).length, 2);
});
test('name search does not erase unrelated cached discoveries', async t => {
  const { market } = fixture(t);
  await market.refresh();
  const response = await market.search('missing');
  assert.equal(response.plugins.length, 0);
  assert.equal(market.list([]).length, 2);
});
test('discovery rejects invalid manifests, mismatched IDs and non-plugin repositories', async t => {
  const { dataDir } = fixture(t);
  const market = createCommunityMarket({ dataDir, fetcher: async url => new Response(JSON.stringify(url.includes('/search/') ? {
    items: ['bad', 'wrong', 'other'].map(name => ({ name: name === 'other' ? 'other' : `YanPlugin-${name}`, full_name: `alice/${name === 'other' ? 'other' : `YanPlugin-${name}`}`, default_branch: 'main' })), total_count: 3
  } : { schemaVersion: 1, id: 'YanPlugin-wrong-id', name: 'Mismatch', version: '1.0.0', description: 'bad' })) });
  assert.equal((await market.refresh()).plugins.length, 0);
  assert.equal(market.list([]).length, 0);
});
test('discovery follows pagination and exposes incomplete searches', async t => {
  const { dataDir } = fixture(t); const pages = [];
  const market = createCommunityMarket({ dataDir, fetcher: async url => {
    const page = Number(new URL(url).searchParams.get('page')); pages.push(page);
    return new Response(JSON.stringify({ items: page === 1 ? Array.from({ length: 100 }, () => ({ name: 'not-a-plugin' })) : [], total_count: 101, incomplete_results: page === 2 }));
  } });
  const response = await market.refresh();
  assert.deepEqual(pages, [1, 2]); assert.equal(response.complete, false);
  assert.ok(response.warnings.length);
});
