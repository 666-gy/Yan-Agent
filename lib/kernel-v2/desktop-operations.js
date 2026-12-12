'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { childReadablePath } = require('../provider-staging');
const { OpenCodeV2Sidecar } = require('./sidecar');

// Separate from model sessions, whose policies and idle lifetimes vary per run.
function createDesktopOperations({ appRoot, dataDir }) {
  const shell = childReadablePath(path.join(appRoot, 'lib', 'native', 'yan-shell-job.exe'));
  const transport = new OpenCodeV2Sidecar({ appRoot, dataDir, storageDir: path.join(dataDir, 'desktop-operations'), desktopShellSupervisor: shell });
  const config = { automations: true, skills: [], formatter: false, snapshots: false, shell };
  return {
    directory: transport.paths.home,
    hasDatabase: () => fs.existsSync(transport.paths.database),
    async client() {
      await transport.start(config);
      return transport.client;
    },
    async close() {
      const child = transport.child;
      if (child?.stdin && child.exitCode === null && child.signalCode === null) {
        transport.closed = true;
        await new Promise(resolve => {
          const timeout = setTimeout(resolve, 3500);
          child.once('exit', () => { clearTimeout(timeout); resolve(); });
          child.stdin.end();
        });
      }
      return transport.killNow();
    }
  };
}

module.exports = { createDesktopOperations };
