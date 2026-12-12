'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

// Stage outside the installation tree, including the working directory. A
// successful CreateProcess alone is not evidence that the updater took over.
async function launchUpdate({ installer, sha512, parentPid = process.pid, executable = process.execPath,
  version, buildId = '', restartTimeoutMs = 60000, spawnProcess = spawn, readyTimeoutMs = 120000 }) {
  const directory = await fs.mkdtemp(path.join(path.dirname(installer), 'update-helper-'));
  const helper = path.join(directory, 'YanUpdate.exe');
  try {
    await fs.copyFile(path.join(__dirname, 'native', 'YanUpdate.exe'), helper);
    const args = [installer, sha512, String(parentPid), executable];
    if (version) args.push(version, buildId, String(restartTimeoutMs));
    const child = spawnProcess(helper, args, {
      cwd: directory, detached: true, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    });
    await new Promise((resolve, reject) => {
      let output = '', settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('exit', onExit);
        child.stdout.removeListener('data', onData);
        child.stdin.destroy();
        child.stdout.destroy();
        if (error) { child.kill(); reject(error); }
        else { child.unref(); resolve(); }
      };
      const onExit = code => finish(new Error(`更新助手在接管前退出（${code}）。请检查安全软件拦截记录或手动运行已下载的安装包。`));
      const onData = data => {
        output += data.toString();
        if (output.length > 8192) return finish(new Error('Invalid update helper response'));
        let newline;
        while ((newline = output.indexOf('\n')) !== -1) {
          const line = output.slice(0, newline).trim();
          output = output.slice(newline + 1);
          if (line === 'READY') child.stdin.write('INSTALL\n');
          else if (line === 'ARMED') finish();
          else if (line.startsWith('ERROR ')) finish(new Error(line.slice(6)));
        }
      };
      const timer = setTimeout(() => finish(new Error('更新助手未能接管，Yan 未退出。请检查安全软件拦截记录或手动运行安装包。')), readyTimeoutMs);
      child.on('error', finish);
      child.stdin.on('error', finish);
      child.stdout.on('error', finish);
      child.once('exit', onExit);
      child.stdout.on('data', onData);
    });
  } catch (error) {
    // Retain the staging directory for diagnostics after a blocked startup.
    throw new Error(`无法启动更新：${error.message}`);
  }
}
module.exports = { launchUpdate };
