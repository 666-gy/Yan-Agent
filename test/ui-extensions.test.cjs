'use strict';

// Unit coverage for the runtime UI extension host (no Electron required).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  listExtensions,
  readExtensionFile,
  purgeCache,
  extensionsRoot
} = require('../lib/main/ui-extensions');

function makeProfile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-ui-ext-'));
  fs.mkdirSync(path.join(dir, 'YanData'), { recursive: true });
  return dir;
}

function writeExtension(dataDir, id, manifest, files = {}) {
  const directory = path.join(extensionsRoot(dataDir), id);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'extension.json'), JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(directory, name), text);
  return directory;
}

test('lists a valid extension and ignores dot directories', () => {
  const profile = makeProfile();
  const dataDir = path.join(profile, 'YanData');
  writeExtension(dataDir, 'muck', { id: 'muck', name: '消粪', main: 'index.js', styles: 'index.css', order: 10 },
    { 'index.js': 'YanExt.register({});', 'index.css': '.x{}' });
  fs.mkdirSync(path.join(extensionsRoot(dataDir), '.staging'), { recursive: true });

  const listed = listExtensions(dataDir);
  assert.equal(listed.ok, true);
  assert.equal(listed.extensions.length, 1);
  assert.equal(listed.extensions[0].id, 'muck');
  assert.equal(listed.extensions[0].main, 'index.js');
  assert.equal(listed.extensions[0].enabled, true);
  assert.deepEqual(listed.errors, []);
});

test('reports a manifest whose id does not match its folder', () => {
  const profile = makeProfile();
  const dataDir = path.join(profile, 'YanData');
  writeExtension(dataDir, 'muck', { id: 'other', name: '错误' }, { 'index.js': '' });

  const listed = listExtensions(dataDir);
  assert.equal(listed.extensions.length, 0);
  assert.match(listed.errors[0].error, /id 必须与目录名一致/);
});

test('rejects traversal outside the extension folder', () => {
  const profile = makeProfile();
  const dataDir = path.join(profile, 'YanData');
  writeExtension(dataDir, 'muck', { id: 'muck', name: '消粪' }, { 'index.js': 'ok' });
  fs.writeFileSync(path.join(dataDir, 'secret.txt'), 'nope');

  const escaped = readExtensionFile(dataDir, { id: 'muck', file: '../../secret.txt' });
  assert.equal(escaped.ok, false);
  assert.match(escaped.error, /扩展目录内/);

  const wrongType = readExtensionFile(dataDir, { id: 'muck', file: 'extension.json' });
  assert.equal(wrongType.ok, false);
});

test('reads only allowed file types and enforces the size cap', () => {
  const profile = makeProfile();
  const dataDir = path.join(profile, 'YanData');
  writeExtension(dataDir, 'muck', { id: 'muck', name: '消粪' }, { 'index.js': 'YanExt.register({});' });

  const source = readExtensionFile(dataDir, { id: 'muck', file: 'index.js' });
  assert.equal(source.ok, true);
  assert.match(source.text, /YanExt\.register/);

  fs.writeFileSync(path.join(extensionsRoot(dataDir), 'muck', 'big.js'), 'x'.repeat(512 * 1024 + 1));
  const tooBig = readExtensionFile(dataDir, { id: 'muck', file: 'big.js' });
  assert.equal(tooBig.ok, false);
  assert.match(tooBig.error, /512 KiB/);
});

test('purge only removes stale regenerable cache files', () => {
  const profile = makeProfile();
  const dataDir = path.join(profile, 'YanData');
  const cache = path.join(dataDir, 'tts-cache');
  fs.mkdirSync(cache, { recursive: true });
  const oldFile = path.join(cache, 'old.mp3');
  const freshFile = path.join(cache, 'fresh.mp3');
  fs.writeFileSync(oldFile, Buffer.alloc(2048));
  fs.writeFileSync(freshFile, Buffer.alloc(1024));
  const stale = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(oldFile, stale, stale);

  // User data must never be touched.
  const sessions = path.join(dataDir, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'keep.json'), '{"id":"keep"}');

  const result = purgeCache(dataDir);
  assert.equal(result.ok, true);
  assert.equal(result.freedBytes, 2048);
  assert.equal(result.removedCount, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(freshFile), true);
  assert.equal(fs.existsSync(path.join(sessions, 'keep.json')), true);
});

test('rejects module entries during manifest validation', () => {
  const dataDir = path.join(makeProfile(), 'YanData');
  writeExtension(dataDir, 'demo', { id: 'demo', name: 'Demo', main: 'index.mjs' });
  const listed = listExtensions(dataDir);
  assert.deepEqual(listed.extensions, []);
  assert.match(listed.errors[0].error, /普通 .js/);
});

test('skips redirected cache roots and rejects redirected extension paths', () => {
  const profile = makeProfile();
  const dataDir = path.join(profile, 'YanData');
  const real = writeExtension(dataDir, 'sample', { id: 'sample', name: 'Sample' }, { 'index.js': 'sample' });
  const directory = writeExtension(dataDir, 'demo', { id: 'demo', name: 'Demo' });
  fs.symlinkSync(real, path.join(directory, 'assets'), 'junction');
  fs.symlinkSync(real, path.join(dataDir, 'tts-cache'), 'junction');
  assert.equal(readExtensionFile(dataDir, { id: 'demo', file: 'assets/index.js' }).ok, false);
  assert.equal(purgeCache(dataDir, { includeRecent: true }).removedCount, 0);
  assert.equal(fs.readFileSync(path.join(real, 'index.js'), 'utf8'), 'sample');
});
