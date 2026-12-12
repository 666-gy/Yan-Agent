'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const libRoot = process.env.YAN_PACKAGED_SHELL_ROOT || path.resolve(__dirname, '../lib');
const { registerBackgroundBash } = require(path.join(libRoot, 'main/background-bash.js'));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-shell-bridge-'));
  const operations = require(path.join(libRoot, 'kernel-v2/desktop-operations')).createDesktopOperations({ appRoot: path.dirname(libRoot), dataDir: dir });
  const service = registerBackgroundBash({ ipcMain: { handle() {} }, getMainWindow: () => null,
    operations,
    runContext: { openCodeActiveRuns: new Map(), openCodeRunAdmissions: new Map() } });
  const { acquireFiles } = require(path.join(libRoot, 'workspace/file-locks.js'));
  service.acquireLock = (files, options) => acquireFiles(files, { ...options, ledger: path.join(dir, 'locks.sqlite') });
  service.register('test', { yanSessionId: 'test' });
  service.observe('test', { type: 'yan.opencode.started', data: { sessionID: 'kernel' } });
  const { resolveBashShell } = await import(require('node:url').pathToFileURL(path.join(libRoot, 'kernel-bash-tool.mjs')).href);
  const shell = resolveBashShell();
  try {
    await service.ready;
    const call = async (route, body, signal) => {
      const response = await fetch(process.env.YAN_BASH_BRIDGE_URL + route, { method: 'POST', signal,
        headers: { authorization: 'Bearer ' + process.env.YAN_BASH_BRIDGE_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ sessionID: 'kernel', cwd: dir, shell, ...body }) });
      const bodyResult = await response.json();
      assert.equal(response.status, 200, bodyResult.error); return bodyResult;
    };
    fs.writeFileSync(path.join(dir, 'long.cjs'), [
      "const child = require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'ignore'});",
      "require('fs').writeFileSync('child.pid',String(child.pid)); console.log('RUNNING');setInterval(()=>console.log('LIVE'),50)"
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'inspect.txt'), 'INSPECTION_OK');
    const first = await call('/execute', { command: 'node long.cjs', mutationPaths: [dir], callID: 'long', background: true });
    const duplicate = await call('/execute', { command: 'node long.cjs', mutationPaths: [dir], callID: 'long', background: true });
    assert.equal(duplicate.jobId, first.jobId);
    const version = await call('/execute', { command: 'node --version', callID: 'unrelated', timeout: 5000 });
    assert.equal(version.exit, 0); assert.match(version.output, /v\d/);
    fs.writeFileSync(path.join(dir, 'probe.cjs'), [
      "if (process.env.YAN_BASH_BRIDGE_TOKEN || process.env.OPENCODE_PASSWORD || process.env.YAN_V2_PASSWORD) process.exit(99);",
      "process.stdout.write('中'.repeat(360000) + '输出结束'); process.exitCode=7;"
    ].join('\n'));
    for (const preference of ['git-bash', 'powershell', 'cmd']) {
      const selected = resolveBashShell({ ...process.env, YAN_KERNEL_SHELL_PREFERENCE: preference });
      const receipt = await call('/execute', { command: 'node probe.cjs', shell: selected, callID: preference });
      assert.equal(receipt.exit, 7); assert.equal(receipt.truncated, true);
      assert.ok(receipt.output.endsWith('输出结束')); assert.ok(!receipt.output.includes('\uFFFD'));
    }
    const queued = await call('/execute', { command: 'node --version', mutationPaths: [dir], callID: 'queued', timeout: 25 });
    assert.equal(queued.background, true);
    assert.equal(queued.exit, null); assert.equal(queued.truncated, false);
    assert.equal((await call('/status', { jobId: queued.jobId })).phase, 'queued');
    if (shell.kind === 'posix') {
      const read = await call('/execute', { command: 'cat inspect.txt', callID: 'read', timeout: 5000 });
      assert.match(read.output, /INSPECTION_OK/);
    }
    await new Promise(r => setTimeout(r, 300));
    assert.match((await call('/status', { jobId: first.jobId })).output, /LIVE/);
    const abort = new AbortController();
    const disconnected = call('/execute', { command: 'node --version', mutationPaths: [dir], callID: 'disconnect', timeout: 10000 }, abort.signal);
    await new Promise(r => setTimeout(r, 100)); abort.abort();
    await assert.rejects(disconnected);
    await new Promise(r => setTimeout(r, 100));
    assert.equal([...service.jobs.values()].find(j => j.callID === 'disconnect').controller.signal.aborted, true);
    await call('/cancel', { jobId: queued.jobId });
    const supervisorPid = service.jobs.get(first.jobId).control.pid;
    assert.match(service.jobs.get(first.jobId).control.nativeId, /^sh_/);
    const childPid = Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8'));
    assert.ok(supervisorPid);
    await service.cancelSession('test');
    assert.throws(() => process.kill(supervisorPid, 0), { code: 'ESRCH' });
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
    assert.equal(service.list('test').some(j => j.status === 'running'), false);
    console.log('PASS real HTTP bridge: queued budget, inspection concurrency, live output, disconnect cancellation and process cleanup');
  } finally { service.close(); await operations.close(); fs.rmSync(dir, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
