'use strict';

const { randomUUID, createHash } = require('node:crypto');
const sessionWindows = require('./windows/session-windows');

const grants = new Map();
// Non-secret tombstones prevent ordinary-profile replay even when the job's
// active flag goes false before its listening socket has finished closing.
const protectedPaths = new Set();
const pathKey = (port, segment) => createHash('sha256').update(`${port}/${segment}`).digest('hex');
const leases = new WeakMap();
const prefix = 'yan-playback-';
const staticTypes = new Set(['stylesheet', 'script', 'image', 'font', 'media']);
const csp = "sandbox allow-scripts allow-same-origin; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'none'; frame-ancestors 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; webrtc 'block'";
const denied = () => new Error('预览未授权或已结束');

function active(grant) {
  if (!grant || grants.get(grant.url) !== grant) return false;
  try { if (grant.isActive() === true) return true; } catch { /* fail closed */ }
  grants.delete(grant.url);
  return false;
}

// Called directly by the main-process job controller. Never expose registration over IPC.
function authorizePreview(url, sessionId, isActive, onFrame) {
  let entry;
  try { entry = new URL(url); } catch { throw denied(); }
  const path = entry.pathname.match(/^\/([A-Za-z0-9_-]{16,256})\/.+/);
  if (!path || entry.href !== url || entry.protocol !== 'http:' || entry.hostname !== '127.0.0.1' || !entry.port
      || entry.username || entry.password || entry.search || entry.hash || !sessionId || typeof isActive !== 'function') throw denied();
  for (const old of grants.values()) active(old);
  const grant = { url, sessionId, origin: entry.origin, port: entry.port, path: `/${path[1]}/`, isActive, onFrame };
  grants.set(url, grant);
  protectedPaths.add(pathKey(entry.port, path[1]));
  // Live jobs remain covered by grants; tombstones only bridge socket shutdown.
  if (protectedPaths.size > 1024) protectedPaths.delete(protectedPaths.values().next().value);
  if (!active(grant)) throw denied();
  return () => { if (grants.get(url) === grant) grants.delete(url); };
}

// Reserve the server's ephemeral HTTP port while the grant is live. Checking
// just the literal host would allow localhost aliases to reach the same server.
function reserved(url) {
  if (!protectedPaths.size) return false;
  let dest;
  try { dest = new URL(url); } catch { return false; }
  if (!['http:', 'ws:'].includes(dest.protocol)) return false;
  if (!dest.port) return false;
  try {
    const segment = decodeURIComponent(dest.pathname).split('/')[1];
    if (segment && protectedPaths.has(pathKey(dest.port, segment))) return true;
  } catch { /* invalid path cannot match a token */ }
  if (dest.hostname === 'localhost' || dest.hostname.endsWith('.localhost') || /^127\./.test(dest.hostname)) {
    for (const grant of grants.values()) if (dest.port === grant.port && active(grant)) return true;
  }
  return false;
}

function configurePreviewGuest(contents) {
  const lease = leases.get(contents.session);
  if (!lease) return false;
  if (lease.guest === contents) return true;
  lease.guest = contents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  // Classify Chromium's initial uncaught exceptions without forwarding or
  // retaining any page-controlled message, stack, or capability URL.
  contents.on('console-message', details => {
    if (lease.loading && details.level === 'error' && /^Uncaught\b/.test(details.message)) lease.scriptFailed = true;
  });
  for (const event of ['will-frame-navigate', 'will-redirect', 'will-attach-webview', 'context-menu']) {
    contents.on(event, e => e.preventDefault());
  }
  const ses = contents.session;
  contents.once('destroyed', () => {
    lease.guest = null;
    lease.closed = true;
    lease.grant = null;
    ses.webRequest.onBeforeRequest((_request, reply) => reply({ cancel: true }));
    ses.webRequest.onHeadersReceived(null);
    ses.webRequest.onCompleted(null);
    ses.webRequest.onErrorOccurred(null);
    void ses.clearStorageData().catch(() => {});
    void ses.closeAllConnections().catch(() => {});
  });
  return true;
}

function restrictSession(ses, lease) {
  const { grant } = lease;
  const loadingAssets = new Set();
  ses.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', event => event.preventDefault());
  ses.webRequest.onBeforeRequest((request, reply) => {
    let allow = false;
    if (!lease.closed && active(grant) && request.webContentsId === lease.guest?.id) {
      const url = new URL(request.url);
      if (request.resourceType === 'mainFrame') {
        allow = (!lease.started && url.href === 'about:blank') || (lease.loading && !lease.requested && request.method === 'GET' && url.href === grant.url);
        if (allow && lease.loading) lease.requested = true;
      } else {
        const embedded = (url.protocol === 'data:' && ['image', 'font', 'media'].includes(request.resourceType))
          || (url.protocol === 'blob:' && url.origin === grant.origin && ['image', 'media'].includes(request.resourceType));
        allow = lease.requested && staticTypes.has(request.resourceType) && ['GET', 'HEAD'].includes(request.method)
          && (embedded || (url.origin === grant.origin && url.pathname.startsWith(grant.path) && !url.username && !url.password
            && !/%(?:2f|5c|00|25)/i.test(url.pathname)));
        if (allow && lease.loading) loadingAssets.add(request.id);
      }
    }
    reply({ cancel: !allow });
  });
  ses.webRequest.onErrorOccurred(details => { if (loadingAssets.delete(details.id)) lease.assetFailed = true; });
  ses.webRequest.onCompleted(details => { loadingAssets.delete(details.id); });
  ses.webRequest.onHeadersReceived((details, reply) => {
    if (!active(grant) || details.statusCode < 200 || details.statusCode >= 300) {
      if (loadingAssets.has(details.id)) lease.assetFailed = true;
      return reply({ cancel: true });
    }
    const headers = details.responseHeaders || {};
    const policy = Object.keys(headers).find(k => k.toLowerCase() === 'content-security-policy') || 'Content-Security-Policy';
    headers[policy] = [...(headers[policy] || []), csp]; // intersect with server policy
    headers['Referrer-Policy'] = ['no-referrer'];
    headers['X-DNS-Prefetch-Control'] = ['off'];
    reply({ responseHeaders: headers });
  });
}

let electronDeps = null;

// One short-lived, hidden page load for a cover frame. It reuses the same
// restricted session and grant checks as a user-opened preview, so a thumbnail
// can never reach a host, another port, or the network.
async function capturePreviewFrame(url, isActive) {
  const grant = grants.get(url);
  if (!electronDeps || !active(grant)) throw denied();
  const { BrowserWindow, session } = electronDeps;
  const partition = prefix + 'thumb-' + randomUUID();
  const ses = session.fromPartition(partition, { cache: false });
  const lease = { grant, started: false, loading: true, requested: false, guest: null, closed: false };
  restrictSession(ses, lease);
  await ses.setProxy({ mode: 'direct' });
  const win = new BrowserWindow({ show: false, width: 1000, height: 640, webPreferences: {
    sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
    nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true, devTools: false, partition } });
  let timer;
  try {
    lease.guest = win.webContents;
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    await Promise.race([win.loadURL(url), new Promise((_, reject) => { timer = setTimeout(reject, 15000); })]);
    if (!lease.requested || lease.assetFailed) throw denied();
    // One painted frame after layout; animation timing is not part of a cover.
    await new Promise(resolve => setTimeout(resolve, 600));
    if (win.isDestroyed()) throw denied();
    return await win.webContents.capturePage();
  } finally {
    clearTimeout(timer);
    lease.closed = true;
    if (!win.isDestroyed()) win.destroy();
    ses.webRequest.onBeforeRequest((_request, reply) => reply({ cancel: true }));
    void ses.clearStorageData().catch(() => {});
    void ses.closeAllConnections().catch(() => {});
  }
}

function registerPlaybackBrowser({ app, ipcMain, session, webContents }, { BROWSER_PARTITION, getMainWindow }) {
  electronDeps = { BrowserWindow: require('electron').BrowserWindow, session };
  const pending = new Map();
  app.whenReady().then(() => session.fromPartition(BROWSER_PARTITION).webRequest.onBeforeRequest((details, reply) => reply({ cancel: reserved(details.url) })));
  app.on('web-contents-created', (_event, host) => {
    host.on('will-attach-webview', (event, prefs, params) => {
      const partition = params.partition || prefs.partition || '';
      if (!partition.startsWith(prefix)) return;
      const lease = pending.get(partition);
      if (!lease || lease.owner !== host.id || !active(lease.grant) || params.src !== 'about:blank') return event.preventDefault();
      pending.delete(partition);
      clearTimeout(lease.timer);
      delete prefs.preload;
      Object.assign(prefs, { sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInWorker: false,
        nodeIntegrationInSubFrames: false, webviewTag: false, webSecurity: true, allowRunningInsecureContent: false,
        devTools: false, plugins: false, disableDialogs: true, navigateOnDragDrop: false });
    });
  });
  function checkHost(event, sessionId) {
    if (!sessionWindows.windowFor(event, getMainWindow())) throw denied();
    sessionWindows.assertSession(event, sessionId);
  }
  ipcMain.handle('browser:check-ordinary-address', (event, url) => {
    if (!sessionWindows.windowFor(event, getMainWindow()) || reserved(url)) throw new Error('此地址不能在普通浏览器标签中打开');
  });
  ipcMain.handle('browser:prepare-playback', async (event, url, sessionId) => {
    checkHost(event, sessionId);
    const grant = grants.get(url);
    if (!active(grant) || grant.sessionId !== sessionId) throw denied();
    const partition = prefix + randomUUID();
    const ses = session.fromPartition(partition, { cache: false });
    const lease = { grant, owner: event.sender.id };
    leases.set(ses, lease);
    restrictSession(ses, lease);
    await ses.setProxy({ mode: 'direct' });
    pending.set(partition, lease);
    lease.timer = setTimeout(() => { pending.delete(partition); lease.closed = true; lease.grant = null; }, 10000).unref();
    return partition;
  });
  ipcMain.handle('browser:load-playback', async (event, id, sessionId) => {
    checkHost(event, sessionId);
    const guest = webContents.fromId(id);
    const lease = guest && leases.get(guest.session);
    if (!lease || lease.started || lease.closed || lease.guest !== guest || guest.hostWebContents !== event.sender
        || lease.owner !== event.sender.id || !active(lease.grant) || lease.grant.sessionId !== sessionId) throw denied();
    lease.started = lease.loading = true;
    let timer;
    try {
      await Promise.race([guest.loadURL(lease.grant.url), new Promise((_, reject) => { timer = setTimeout(reject, 15000); })]);
      if (!lease.requested || lease.assetFailed || lease.scriptFailed || !active(lease.grant) || guest.getURL() !== lease.grant.url) throw denied();
      if (lease.grant.onFrame) {
        let captureTimer;
        try {
          const frame = await Promise.race([guest.capturePage(), new Promise(resolve => { captureTimer = setTimeout(resolve,1200); })]);
          if (frame && active(lease.grant)) lease.grant.onFrame(frame);
        } catch { /* A missing thumbnail must not turn a successful preview into failure. */ }
        finally { clearTimeout(captureTimer); }
      }
    } catch (error) {
      if (!guest.isDestroyed()) guest.stop();
      const reason = lease.scriptFailed ? '脚本异常' : lease.assetFailed ? '静态资源加载失败' : !error ? '超时' : '入口不可用';
      throw new Error(`隔离预览页面加载失败：${reason}`); // Never forward Electron's URL-bearing error.
    } finally { clearTimeout(timer); lease.loading = false; }
  });
}

module.exports = { authorizePreview, registerPlaybackBrowser, configurePreviewGuest, reserved, capturePreviewFrame };
