'use strict';

// Fail closed: a dependency resolved from the developer workspace must never
// make an incomplete installation pass this guard.
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(process.argv[2] || 'dist/win-unpacked/resources/app.asar.unpacked');
async function verify(root) {
  const Module = require('node:module');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const resolve = Module._resolveFilename;
  Module._resolveFilename = function (name, parent, ...args) {
    const result = resolve.call(this, name, parent, ...args);
    if (path.isAbsolute(result) && !result.toLowerCase().startsWith((root + path.sep).toLowerCase())) {
      throw Error(`Packaged plugin dependency escaped installation: ${name} -> ${result}`);
    }
    return result;
  };
  const entry = Module.createRequire(path.join(root, 'lib/plugins/official-updates.js'));
  const { makeUpdater } = entry('./official-updates.js');
  const { createPluginStore } = entry('./store.js');
  const { createPluginCatalog } = entry('./catalog.js');
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-packaged-plugins-'));
  try {
    const store = createPluginStore(path.join(temporary, 'data'));
    const catalog = createPluginCatalog(store);
    const installed = catalog.install('serena');
    assert.ok(installed);
    const updater = makeUpdater({ store, fetcher: async () => ({ ok: true, json: async () => ({ info: { version: '999.0.0' } }) }) });
    const result = await updater.check({ id: 'serena' }, store.get('serena'));
    assert.equal(result.version, '999.0.0');
    assert.equal(result.updated, true);
    // Exercise the lazy npm bootstrap dependency and its transitive modules.
    const tar = entry('tar');
    const source = path.join(temporary, 'source');
    const destination = path.join(temporary, 'destination');
    fs.mkdirSync(path.join(source, 'package/bin'), { recursive: true });
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(source, 'package/bin/npm-cli.js'), 'npm fixture');
    const archive = path.join(temporary, 'npm.tgz');
    await tar.c({ file: archive, cwd: source, gzip: true }, ['package']);
    await tar.x({ file: archive, cwd: destination, strip: 1 });
    assert.equal(fs.readFileSync(path.join(destination, 'bin/npm-cli.js'), 'utf8'), 'npm fixture');
    console.log('[packaged-plugins] PASS: isolated catalog, official version check, npm tar extraction');
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
execFileSync(process.execPath, ['-e', `(${verify.toString()})(${JSON.stringify(root)}).catch(e=>{console.error(e);process.exitCode=1})`], {
  cwd: require('node:os').tmpdir(), windowsHide: true, stdio: 'inherit',
  env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' }
});
