'use strict';
const fs = require('node:fs');
const path = require('node:path');

// prepare() puts these checkouts inside the repository's Git common directory.
// Match the managed namespace, never a project's basename alone. For a custom
// common directory, the adjacent worktree manifest distinguishes Yan ownership.
function managed(directory) {
  const match = /^(.*[\\/]yan-builders)[\\/](sess[_-][\w-]+)(?:[\\/]|$)/i.exec(directory);
  return !!match && (/[\\/]\.git[\\/]yan-builders$/i.test(match[1]) || fs.existsSync(path.join(match[1], match[2] + '.json')));
}
function isNestedWorkspace(workspace) {
  if (!workspace) return false;
  const directory = path.resolve(workspace);
  if (managed(directory)) return true;
  try { return managed(fs.realpathSync.native(directory)); } catch { return false; }
}
function assertTaskWorkspace(workspace) {
  if (isNestedWorkspace(workspace)) throw Error('子会话的隔离工作区不能用于新任务，请选择主项目目录。');
}
module.exports = { isNestedWorkspace, assertTaskWorkspace };
