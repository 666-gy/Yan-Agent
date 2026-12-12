'use strict';

const fs = require('node:fs');
const path = require('node:path');

function profileDataDir(userDataDir) {
  // A relocated profile is supported. Keep all children lexical so V2 can
  // still detect a redirected YanData, session directory, or database.
  const profile = fs.lstatSync(userDataDir, { throwIfNoEntry: false });
  const root = profile?.isSymbolicLink() ? fs.realpathSync.native(userDataDir) : userDataDir;
  return path.join(root, 'YanData');
}

module.exports = { profileDataDir };
