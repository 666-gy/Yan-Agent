'use strict';

const fs = require('node:fs');
const path = require('node:path');

// Explorer can relaunch the app without inheriting the updater environment.
// The helper holds this marker open only for the lifetime of the handoff.
function beginUpdateRestart(userData, version, executable = process.execPath) {
  const cache = path.join(userData, 'update-cache');
  try {
    const attempt = fs.readFileSync(path.join(cache, 'restart-pending.txt'), 'utf8').trim();
    if (!/^update-helper-[a-zA-Z0-9]{6}$/.test(attempt)) return;
    let buildId = '';
    try { buildId = require('./build-manifest.json').buildId || ''; } catch { /* Older feeds may omit build identity. */ }
    const receipt = { attempt, version, executable, buildId, pid: process.pid };
    const report = phase => {
      const file = path.join(cache, attempt, `${process.pid}-${phase}.json`);
      fs.writeFileSync(file + '.tmp', JSON.stringify({ ...receipt, phase }), 'utf8');
      fs.renameSync(file + '.tmp', file);
    };
    report('started');
    let shown = false;
    return () => {
      if (shown) return;
      try { report('window-shown'); shown = true; }
      catch (error) { console.warn('[update] window receipt:', error.message); }
    };
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[update] startup receipt:', error.message);
  }
}

module.exports = { beginUpdateRestart };
