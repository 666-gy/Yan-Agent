'use strict';
// Native Windows fixtures only: no real Yan installation or registry changes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { launchUpdate } = require('../lib/update-install');
const root = path.resolve(__dirname, '..');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('native restart confirmation distinguishes missing, running and wrong-build targets', {
  skip: process.platform !== 'win32', timeout: 45000,
}, async t => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-restart-test-'));
  const fixture = path.join(rootDir, 'fixture.exe');
  const source = path.join(rootDir, 'Fixture.cs');
  fs.writeFileSync(source, `using System; using System.Diagnostics; using System.IO;
using System.Threading; using System.Web.Script.Serialization;
class Fixture {
  static void Main(string[] args) {
    string dir = AppDomain.CurrentDomain.BaseDirectory;
    string mode = File.ReadAllText(Path.Combine(dir, "mode"));
    string target = Path.Combine(dir, "Yan fixture.exe");
    if (args[0] == "/S") {
      if (mode != "missed-launch") Process.Start(new ProcessStartInfo(target, "--updated") { UseShellExecute = false });
      return;
    }
    int pid = Process.GetCurrentProcess().Id;
    File.AppendAllText(Path.Combine(dir, "launches"), pid + Environment.NewLine);
    if (mode == "crashed") return;
    string attempt;
    using (var marker = new FileStream(Path.Combine(dir, "restart-pending.txt"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
    using (var reader = new StreamReader(marker)) attempt = reader.ReadToEnd();
    foreach (string phase in new string[] {"started", "window-shown"}) {
      if (mode == "no-window" && phase == "window-shown") break;
      var receipt = new { attempt, phase, pid, version = "2.0.0", executable = target, buildId = mode == "wrong-build" ? "old" : "new" };
      string file = Path.Combine(dir, attempt, pid + "-" + phase + ".json");
      File.WriteAllText(file + ".tmp", new JavaScriptSerializer().Serialize(receipt));
      File.Move(file + ".tmp", file);
    }
    Thread.Sleep(15000);
  }
}`);
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/target:winexe', '/reference:System.Web.Extensions.dll', `/out:${fixture}`, source], { windowsHide: true });
  const sha512 = crypto.createHash('sha512').update(fs.readFileSync(fixture)).digest('base64');
  for (const mode of ['normal', 'missed-launch', 'no-window', 'wrong-build', 'crashed']) {
    await t.test(mode, async () => {
      const dir = path.join(rootDir, mode);
      fs.mkdirSync(dir);
      const installer = path.join(dir, 'setup.exe'), executable = path.join(dir, 'Yan fixture.exe');
      fs.copyFileSync(fixture, installer); fs.copyFileSync(fixture, executable);
      fs.writeFileSync(path.join(dir, 'mode'), mode);
      const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true, stdio: 'ignore' });
      let exited;
      try {
        await launchUpdate({ installer, executable, sha512, parentPid: parent.pid, version: '2.0.0', buildId: 'new',
          restartTimeoutMs: 1200, spawnProcess(...args) {
            const helper = spawn(...args); exited = once(helper, 'exit'); return helper;
          } });
        parent.kill();
        const [code] = await exited;
        const log = fs.readFileSync(path.join(dir, 'install-update.log'), 'utf8');
        const confirmed = ['normal', 'missed-launch'].includes(mode);
        assert.equal(code, confirmed ? 0 : 2, log);
        assert.equal(log.includes('Restart confirmed:'), confirmed, log);
        assert.equal(log.includes('Retrying restart once'), ['missed-launch', 'crashed'].includes(mode), log);
        if (mode === 'no-window') assert.match(log, /target process running, pid=/);
        if (mode === 'wrong-build') assert.match(log, /build=old .*matches=False/);
        const launches = fs.readFileSync(path.join(dir, 'launches'), 'utf8').trim().split(/\r?\n/);
        assert.equal(launches.length, mode === 'crashed' ? 2 : 1, log);
        assert.equal(fs.existsSync(path.join(dir, 'restart-pending.txt')), false);
      } finally {
        if (parent.exitCode === null) parent.kill();
        if (mode !== 'crashed' && fs.existsSync(path.join(dir, 'launches'))) {
          for (const pid of fs.readFileSync(path.join(dir, 'launches'), 'utf8').trim().split(/\r?\n/)) {
            try { process.kill(Number(pid)); } catch { /* already exited */ }
          }
        }
      }
    });
  }
});

async function waitFor(check, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await sleep(50); }
  throw new Error('Timed out waiting for fixture');
}

test('native takeover survives parent termination, preserves paths and completes while restarted app runs', { skip: process.platform !== 'win32', timeout: 30000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "yan native ' & update "));
  const installer = path.join(dir, 'fake installer.exe');
  const source = path.join(dir, 'Fixture.cs');
  fs.writeFileSync(source, `using System; using System.IO; using System.Diagnostics; using System.Threading;
class Fixture {
 static void Main(string[] args) {
  string dir = AppDomain.CurrentDomain.BaseDirectory;
  if (args.Length == 1 && args[0] == "--restarted") {
   File.WriteAllText(Path.Combine(dir, "restarted.txt"), Process.GetCurrentProcess().Id.ToString());
   Thread.Sleep(15000); return;
  }
  File.WriteAllText(Path.Combine(dir, "arguments.txt"), string.Join("|", args));
  Process.Start(new ProcessStartInfo(System.Reflection.Assembly.GetExecutingAssembly().Location, "--restarted") { UseShellExecute = false, CreateNoWindow = true });
 }
}`);
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/target:winexe', `/out:${installer}`, source], { windowsHide: true });
  const sha512 = crypto.createHash('sha512').update(fs.readFileSync(installer)).digest('base64');
  const parentFile = path.join(dir, 'parent.cjs');
  fs.writeFileSync(parentFile, `const { launchUpdate } = require(${JSON.stringify(path.join(root, 'lib/update-install'))});
setInterval(() => {}, 1000);
launchUpdate(${JSON.stringify({ installer, sha512, executable: installer })}).then(() => process.send('armed')).catch(e => { console.error(e); process.exit(1); });`);
  const parent = spawn(process.execPath, [parentFile], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  let restartedPid;
  try {
    const message = once(parent, 'message');
    let timer;
    try {
      assert.deepEqual(await Promise.race([message, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('No native handshake')), 10000);
      })]), ['armed', undefined]);
    } finally { clearTimeout(timer); }
    assert.equal(fs.existsSync(path.join(dir, 'arguments.txt')), false, 'installation must wait for app exit');
    const exited = once(parent, 'exit'); parent.kill(); await exited;
    const log = path.join(dir, 'install-update.log');
    await waitFor(() => fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('Installation succeeded'));
    await waitFor(() => fs.existsSync(path.join(dir, 'restarted.txt')));
    restartedPid = +fs.readFileSync(path.join(dir, 'restarted.txt'), 'utf8');
    process.kill(restartedPid, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'arguments.txt'), 'utf8'), `/S|--updated|--force-run|/D=${dir}`);
    await assert.rejects(launchUpdate({ installer, sha512: 'wrong', executable: installer }), /checksum changed/);
    assert.match(fs.readFileSync(log, 'utf8'), /Update failed: Installer checksum changed/);
    console.log('Evidence:', dir);
  } finally {
    if (parent.exitCode === null) parent.kill();
    if (restartedPid) { try { process.kill(restartedPid); } catch {} }
  }
});
