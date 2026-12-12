'use strict';

const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomBytes, randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { childReadablePath } = require('../provider-staging');
const { resolveInsideWorkspace } = require('../workspace-sandbox');
const sessionWindows = require('./windows/session-windows');
const covers = require('./playback-covers');

function relative(value) {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\x00-\x1f:*?"<>|]/.test(value)) throw Error('需要工作区内的相对路径');
  const name = value.replace(/\\/g, '/');
  if (name.startsWith('/') || name.split('/').includes('..')) throw Error('入口超出工作区');
  return path.posix.normalize(name);
}

class PreviewLinkError extends Error {}

function entryFromLinks(workspace, links) {
  if (!Array.isArray(links) || !links.length) throw new PreviewLinkError('回复中没有本地 HTML 入口');
  let selected;
  for (const file of links) {
    if (typeof file !== 'string' || file.length > 2048 || !/\.html?$/i.test(file) || /^[\\/]{2}/.test(file)
      || /[\x00-\x1f:*?"<>|]/.test(file.replace(/^[a-z]:[\\/]/i, ''))) throw new PreviewLinkError('页面链接需要指向本地 HTML 文件');
    const resolved = resolveInsideWorkspace(workspace, file);
    if (!resolved.ok) throw new PreviewLinkError('页面入口超出当前任务目录');
    if (selected && path.relative(selected.path, resolved.path) !== '') {
      throw new PreviewLinkError('最终回复链接了多个 HTML 页面，请在回复中指定要播放的入口');
    }
    selected = resolved;
  }
  // Only the entry and its verified dependencies will be served. A nested page
  // can use sibling asset directories anywhere within this session's workspace.
  return { root: '.', entry: relative(selected.relative) };
}

function createPreviewPlayback({ bash, appRoot, loadSession, inspect, authorize, capture, reveal, external }) {
  const active = new Map();
  const generating = new Map();
  const base = childReadablePath(appRoot);
  const file = path.join(base, 'vendor/opencode-v2/node-runtime/node.exe');
  const server = path.join(base, 'lib/preview/serve.cjs');
  const alive = item => {
    const job = bash.jobs.get(item.id);
    return !bash.closed && job?.status === 'running' && !job.controller.signal.aborted;
  };

  async function launch(item, key, spec, sessionId) {
    try {
      const nonce = randomBytes(24).toString('hex');
      const args = [server, Buffer.from(JSON.stringify({ ...spec, nonce })).toString('base64url')];
      const { managedHelper } = await import('../kernel-bash-tool.mjs');
      const result = await bash.start({ yanSessionId: sessionId, runId: `preview-${randomUUID()}` }, {
        command: `预览播放 · ${spec.entry}  (node serve.cjs)`, cwd: base,
        [managedHelper]: { file, args }, background: true, onComplete: 'detach'
      });
      item.id = result.jobId;
      const deadline = Date.now() + 15000;
      while (alive(item) && Date.now() < deadline) {
        const output = bash.public(bash.get(item.id, sessionId), true).output;
        const match = /^PREVIEW_URL (http:\/\/127\.0\.0\.1:\d+\/\S+)\r?$/m.exec(output);
        if (match) {
          const url = new URL(match[1]);
          if (!url.pathname.startsWith(`/${nonce}/`)) throw Error('预览入口不匹配');
          item.url = url.href;
          authorize(item.url, sessionId, () => alive(item), image => {
            if (alive(item)) return covers.put(covers.key(spec.workspace,spec.entry,item.revision), image);
          });
          return { ok: true, jobId: item.id, url: item.url };
        }
        await delay(40);
      }
      throw Error(alive(item) ? '预览服务启动超时' : '预览服务已停止或未能启动');
    } catch (error) {
      if (alive(item)) bash.cancel(item.id, sessionId);
      if (active.get(key) === item) active.delete(key);
      throw error;
    }
  }

  // A cover is a short-lived page load: start the same static service, grab one
  // painted frame through the restricted session, then stop the service.
  async function captureCover(spec, sessionId, key, revision, id) {
    const item = { revision };
    try {
      const started = await launch(item, key, spec, sessionId);
      covers.put(id, await capture(started.url, () => alive(item)));
    } catch { /* A missing frame must not break the play button. */ }
    finally {
      generating.delete(id);
      if (item.id && alive(item)) bash.cancel(item.id, sessionId);
      if (active.get(key) === item) active.delete(key);
    }
  }

  return async function playback(payload = {}) {
    try {
      const { sessionId, action } = payload;
      if (!['inspect', 'cover', 'start', 'reveal', 'external', 'discard'].includes(action) || typeof sessionId !== 'string' || !sessionId) throw Error('无效预览请求');
      const session = await loadSession(sessionId);
      if (!session?.workspace || !path.isAbsolute(session.workspace)) throw Error('找不到当前任务的本地目录');
      // A reply that only links a page resolves its entry from those links, so
      // the same card can retry playing, reveal or discard without reparsing.
      const { root, entry } = payload.links !== undefined
        ? entryFromLinks(session.workspace, payload.links) : { root: relative(payload.root), entry: relative(payload.entry) };
      const spec = { workspace: session.workspace, root, entry };
      if (!/\.html?$/i.test(spec.entry) || (spec.root !== '.' && !spec.entry.startsWith(`${spec.root.replace(/\/$/, '')}/`))) throw Error('无效的 HTML 入口');
      const key = JSON.stringify([sessionId, spec]);
      for (const [id, job] of active) if (job.id && !alive(job)) active.delete(id);
      if (action === 'discard') {
        const current = active.get(key);
        if (current?.id && current.id === payload.jobId) { bash.cancel(current.id, sessionId); active.delete(key); }
        return { ok: true };
      }
      // Opening the file does not depend on a passing preview check: the card
      // is only an opener, and the page may still be useful outside Yan.
      if (action === 'reveal') { reveal(path.resolve(spec.workspace, spec.entry)); return { ok: true }; }
      if (action === 'external') { await external(path.resolve(spec.workspace, spec.entry)); return { ok: true }; }
      const check = await inspect(spec);
      if (!check?.ok) return check;
      if (action === 'inspect' || action === 'cover') {
        const id = covers.key(spec.workspace, entry, check.revision);
        if (action === 'cover') await generating.get(id);
        const cover = covers.get(id);
        if (action === 'inspect' && !cover && !generating.has(id)) {
          generating.set(id, captureCover(spec, sessionId, key, check.revision, id));
        }
        return { ...check, root, entry, cover, pending: generating.has(id) };
      }
      let item = active.get(key);
      if (item && item.revision !== check.revision) {
        await item.ready.catch(() => {});
        if (alive(item)) bash.cancel(item.id, sessionId);
        if (active.get(key) === item) active.delete(key);
        item = active.get(key);
      }
      if (!item || (item.id && !alive(item))) {
        item = { revision: check.revision }; active.set(key, item);
        item.ready = launch(item, key, spec, sessionId);
      }
      return await item.ready;
    } catch (error) {
      return { ok: false, reason: error.message, ...(error instanceof PreviewLinkError && { retryable: false }) };
    }
  };
}

function registerPreviewPlayback({ ipcMain, getMainWindow, appRoot, dataDir, sessionStore, skillsRuntime, backgroundBash }) {
  covers.configure(dataDir);
  const playback = createPreviewPlayback({ appRoot, bash: backgroundBash,
    loadSession: async id => {
      const session = await sessionStore.readSessionRecord(id, { messageLimit: 1 });
      return session && { workspace: session.workspace || skillsRuntime.getNoWorkspaceAgentDirectory(session.id) };
    },
    inspect: spec => require('../preview/playback-files.cjs').inspectPreview(spec),
    authorize: (...args) => require('./playback-browser').authorizePreview(...args),
    capture: (url, isActive) => require('./playback-browser').capturePreviewFrame(url, isActive),
    reveal: file => require('electron').shell.showItemInFolder(file),
    external: file => require('electron').shell.openExternal(pathToFileURL(file).href)
  });
  ipcMain.handle('preview:playback', (event, payload) => {
    sessionWindows.assertSession(event, payload?.sessionId);
    if (!sessionWindows.windowFor(event, getMainWindow())) throw Error('仅允许会话主窗口打开预览');
    return playback(payload);
  });
}

module.exports = { createPreviewPlayback, registerPreviewPlayback };
