'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { launchUpdate } = require('../lib/update-install');

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough();
  child.unref = () => { child.unreferenced = true; };
  child.kill = () => { child.killed = true; };
  return child;
}

test('only a ready and armed native helper permits shutdown; paths never pass through a shell', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-update-helper-'));
  try {
    const installer = path.join(dir, "Yan ' & setup.exe");
    let child, resolved = false;
    const pending = launchUpdate({ installer, sha512: 'expected-hash', parentPid: 4321, executable: 'D:\\Yan Agent\\Yan Agent.exe',
      spawnProcess(command, args, options) {
        assert.ok(command.endsWith('YanUpdate.exe'));
        assert.deepEqual(args, [installer, 'expected-hash', '4321', 'D:\\Yan Agent\\Yan Agent.exe']);
        assert.equal(options.cwd, path.dirname(command));
        assert.equal(options.windowsHide, true); assert.equal(options.detached, true);
        assert.equal(options.shell, undefined);
        child = fakeChild();
        child.stdin.once('data', data => {
          assert.equal(data.toString(), 'INSTALL\n');
          setImmediate(() => child.stdout.write('ARMED\n'));
        });
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }
    }).then(() => { resolved = true; });
    while (!child) await new Promise(resolve => setTimeout(resolve, 5));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(resolved, false, 'spawn is not readiness');
    child.stdout.write('REA'); child.stdout.write('DY\r\n');
    await pending;
    assert.equal(child.unreferenced, true); assert.ok(!child.killed);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

for (const failure of ['spawn-error', 'early-exit', 'timeout', 'checksum']) {
  test(`helper ${failure} rejects takeover so the caller keeps Yan running`, async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-update-failure-'));
    let child;
    try {
      await assert.rejects(launchUpdate({ installer: path.join(dir, 'setup.exe'), sha512: 'hash', readyTimeoutMs: 50,
        spawnProcess() {
          child = fakeChild();
          queueMicrotask(() => {
            if (failure === 'spawn-error') child.emit('error', new Error('blocked-start'));
            if (failure === 'early-exit') child.emit('exit', 1);
            if (failure === 'checksum') child.stdout.write('ERROR Installer checksum changed\n');
          });
          return child;
        }
      }), /无法启动更新/);
      assert.equal(child.killed, true); assert.ok(!child.unreferenced);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
}

test('IPC preserves the app after blocked takeover and permits a successful retry', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const crypto = require('node:crypto');
  const filename = path.resolve(__dirname, '../lib/main/ipc-tools.js');
  const localRequire = createRequire(filename);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-update-ipc-'));
  const payload = Buffer.from('verified fixture');
  const sha512 = crypto.createHash('sha512').update(payload).digest('base64');
  let rejectTakeover, resolveTakeover, quitCount = 0;
  const handlers = new Map(), timers = [];
  const context = {
    module: { exports: {} }, console,
    setTimeout(fn) { timers.push(fn); },
    require(id) {
      if (id === '../update-checker') return {
        checkForUpdates: async () => ({ ok: true, hasUpdate: true, fileName: 'fixture.exe', latestVersion: '2.0.0', buildId: 'fixture-build' }),
        downloadUpdate: async ({ targetPath }) => { await fs.writeFile(targetPath, payload); return { path: targetPath, sha512 }; }
      };
      if (id === '../update-install') return { launchUpdate: target => new Promise((resolve, reject) => {
        assert.equal(target.version, '2.0.0'); assert.equal(target.buildId, 'fixture-build');
        resolveTakeover = resolve; rejectTakeover = reject;
      }) };
      if (id === '../vscode-launcher') return {};
      return localRequire(id);
    }
  };
  vm.runInNewContext(await fs.readFile(filename, 'utf8'), context, { filename });
  context.module.exports.registerToolsIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    app: { getPath: () => dir, getVersion: () => '1.0.0', quit: () => { quitCount++; } },
    config: { load: () => ({}) }
  });
  try {
    assert.equal((await handlers.get('update:download')({})).ok, true);
    const blocked = handlers.get('update:install')();
    while (!rejectTakeover) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(timers.length, 0);
    assert.equal((await handlers.get('update:download')({})).error, 'update-already-installing');
    assert.equal((await handlers.get('update:install')()).error, 'update-already-installing');
    rejectTakeover(new Error('security-blocked'));
    assert.equal((await blocked).ok, false);
    assert.equal(quitCount, 0); assert.equal(timers.length, 0);
    resolveTakeover = null;
    const retry = handlers.get('update:install')();
    while (!resolveTakeover) await new Promise(resolve => setTimeout(resolve, 5));
    resolveTakeover();
    assert.equal((await retry).ok, true);
    assert.equal(timers.length, 1); timers[0]();
    assert.equal(quitCount, 1);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
