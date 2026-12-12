'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
const output = path.resolve(root, process.env.YAN_RELEASE_DIR || `dist/${pkg.displayVersion.replaceAll(' ', '-')}`);
const resources = path.join(output, 'win-unpacked/resources');
const env = {
  ...process.env,
  YAN_RELEASE_DIR: output,
  YAN_PACKAGED_APP_DIR: path.dirname(resources),
  YAN_PACKAGED_APP_ROOT: path.join(resources, 'app.asar'),
  YAN_PROVIDER_MODULE_PATH: path.join(resources, 'app.asar.unpacked/lib/opencode-dsml-provider.mjs')
};
const run = (script, args = []) => execFileSync(process.execPath, [script, ...args], { cwd: root, env, stdio: 'inherit', windowsHide: true });
const npm = process.env.npm_execpath;
if (!npm) throw Error('Run through npm run build:release');
for (const task of ['build:desktop-bridge', 'build:cua-driver', 'build:setup-ui', 'build:playwright', 'bundle:opencode-provider', 'bundle:review', 'bundle:call-avatar', 'bundle:tts', 'bundle:voice', 'bundle:intelligent-ui']) {
  run(npm, ['run', task]);
}
run('test/installer-path-policy.e2e.cjs');
execFileSync(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'test/setup-initial-directory.test.ps1')],
  { cwd: root, env, stdio: 'inherit', windowsHide: true });
run('scripts/write-build-manifest.cjs');
run('node_modules/electron-builder/cli.js', ['--win', 'nsis', '--publish', 'never', `--config.directories.output=${output}`,
  ...(env.YAN_ELECTRON_DIST ? [`--config.electronDist=${env.YAN_ELECTRON_DIST}`] : [])]);
run('scripts/verify-packaged-runtime.cjs', [resources]);
run('test/smoke-desktop.e2e.cjs');
if (pkg.version === '2.0.0-beta.2-rc.3') run('test/astra-update.e2e.cjs');
run('test/provider-runtime-matrix.e2e.cjs');
run('test/playwright-mcp.e2e.cjs');
run('test/playwright-connection.e2e.cjs');
run('scripts/prepare-release-deltas.cjs');
run('scripts/stamp-update-feed.cjs');
run('scripts/prepare-update-manifest.cjs');
const vm = require('node:vm');
const context = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'renderer/about-content.js'), 'utf8'), context);
fs.writeFileSync(path.join(output, 'RELEASE-NOTES.md'), context.window.YanAboutContent.releaseNotes);
const crypto = require('node:crypto');
// Local builder diagnostics can contain absolute paths; they are not published assets.
const names = fs.readdirSync(output).filter(name => !name.startsWith('builder-') && /\.(?:exe|blockmap|json|yml|md|ps1|yandelta)$/.test(name) && fs.statSync(path.join(output, name)).isFile());
fs.writeFileSync(path.join(output, 'SHA256SUMS.txt'), names.map(name => `${crypto.createHash('sha256').update(fs.readFileSync(path.join(output, name))).digest('hex')}  ${name}`).join('\n') + '\n');
console.log(`[release] ${pkg.displayVersion} verified: ${output}`);
