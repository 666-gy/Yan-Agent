'use strict';
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { startRun } = require('../run-orchestrator');
const { createNestedSessions } = require('../nested-sessions/service');
const { normalize } = require('../nested-sessions/preferences');
const sessionWindows = require('./windows/session-windows');

function registerNestedSessions({ app, ipcMain, appRoot, dataDir, getMainWindow, runContext }) {
  const repaint = new Map();
  const { sessionStore: sessions, configStore } = runContext;
  sessionWindows.configure(runId => runContext.openCodeActiveRuns.get(runId)?.yanSessionId
    || runContext.openCodeRunAdmissions.get(runId) || runContext.recovery.openCodeRunReconcile.get(runId)?.meta.yanSessionId || '');
  const adapter = () => runContext.getOpenCodeProviderAdapter(runContext.getOpenCodeSidecar());
  const active = id => [...runContext.openCodeActiveRuns.values()].some(r => r.yanSessionId === id)
    || [...runContext.openCodeRunAdmissions.values()].includes(id);
  const sender = event => {
    if (event.senderFrame !== event.sender.mainFrame) throw Error('只允许应用主框架');
    if (event.sender === getMainWindow()?.webContents) return '';
    const own = sessionWindows.owner(event);
    if (!own) throw Error('未知子会话页面');
    return own;
  };
  function changed(detail) {
    const id = detail.id;
    // Coalesce streaming UI updates; no polling/model calls while sleeping.
    if (repaint.has(id)) { if (!detail.live) repaint.get(id).detail = detail; return; }
    const pending = { detail };
    pending.timer = setTimeout(() => {
      repaint.delete(id);
      if (!pending.detail.live) sessionWindows.sendSession(id, 'nested:changed', pending.detail);
      const main = getMainWindow();
      if (main && !main.isDestroyed()) main.webContents.send('nested:changed', { ...pending.detail, navigation: service.navigation(id) });
    }, 120);
    repaint.set(id, pending);
  }
  // Only the main application may embed a scoped chat renderer.
  // No BrowserWindow is created, even when reading legacy grid preferences.
  const rendererUrl = pathToFileURL(path.join(appRoot, 'renderer', 'index.html'));
  const panelTickets = new Map();
  app.on('web-contents-created', (_event, contents) => {
    contents.on('will-attach-webview', (event, preferences, params) => {
      preferences.additionalArguments = (preferences.additionalArguments || []).filter(arg => !arg.startsWith('--yan-nested-panel='));
      let url;
      try { url = new URL(params.src); } catch { return; }
      if (url.protocol !== 'file:' || url.pathname !== rendererUrl.pathname) return;
      const id = panelTickets.get(url.searchParams.get('nestedPanel'));
      if (contents !== getMainWindow()?.webContents || !id || !service.child(id)) {
        event.preventDefault(); return;
      }
      preferences.preload = path.join(appRoot, 'preload.js');
      preferences.additionalArguments = ['--yan-nested-panel=' + id];
      preferences.contextIsolation = true;
      preferences.nodeIntegration = false;
      preferences.nodeIntegrationInSubFrames = false;
      preferences.sandbox = false;
      preferences.webviewTag = false;
      preferences.backgroundThrottling = false;
    });
  });
  // Complete ownership synchronously in preload, before any application IPC.
  // did-attach-webview can precede the first committed URL on recent Electron.
  ipcMain.on('nested:bind', (event, id) => {
    let url;
    try { url = new URL(event.senderFrame.url); } catch { event.returnValue = false; return; }
    if (event.senderFrame !== event.sender.mainFrame
      || event.sender.hostWebContents !== getMainWindow()?.webContents
      || url.protocol !== 'file:' || url.pathname !== rendererUrl.pathname
      || panelTickets.get(url.searchParams.get('nestedPanel')) !== id || !service.child(id)) { event.returnValue = false; return; }
    const guest = event.sender;
    if (sessionWindows.ownsWebContents(guest)) { event.returnValue = sessionWindows.owner(event) === id; return; }
    sessionWindows.bind(id, guest, getMainWindow());
    guest.setWindowOpenHandler(() => ({ action: 'deny' }));
    guest.on('will-navigate', event => event.preventDefault());
    guest.on('will-attach-webview', event => event.preventDefault());
    event.returnValue = true;
  });

  const service = createNestedSessions({ dataDir, sessions, preferences: () => configStore.loadConfig().nestedSessions,
    workspaces: { ...require('../nested-sessions/workspace'),
      async freeze(record, id) {
        if (runContext.backgroundBash?.list(record.childID).some(j => ['queued', 'executing'].includes(j.phase))) throw Error('子会话仍有后台命令，尚不能生成稳定成果');
        return require('../nested-sessions/workspace').freeze(record, id);
      }
    }, busy: active, changed,
    hasBackground: id => runContext.backgroundBash?.list(id).some(j => ['queued', 'executing'].includes(j.phase)),
    isArchived: async id => (await sessions.listSessionSummaries({ includeArchived: true })).find(s => s.id === id)?.archived === true,
    capacity: (admitted, kind) => runContext.openCodeActiveRuns.size + runContext.openCodeRunAdmissions.size + admitted
      < runContext.MAX_CONCURRENT_AGENT_RUNS - (kind === 'child' ? 1 : 0),
    cancel: id => {
      const run = runContext.openCodeActiveRuns.get(id);
      const sessionId = run?.yanSessionId || runContext.openCodeRunAdmissions.get(id);
      if (run && sessionId) run.shellCleanup ??= Promise.resolve(runContext.backgroundBash?.cancelSession(sessionId));
      run?.visionAbortController?.abort();
      runContext.getYanCore().requestCancel(id, 'user_cancelled');
      return adapter().cancel(id);
    },
    steer: (id, text) => runContext.getOpenCodeSidecar().deliverInterjection(id, { kind: 'guidance', guidance: text }),
    execute: (session, job, shouldStart) => new Promise(resolve => {
      let completed;
      startRun(runContext, { ...job.request, runId: job.runId, yanSessionId: session.id, workspace: session.workspace,
        modelSelection: job.request?.modelSelection || session.modelSelection || undefined,
        openCodeSessionId: session.openCodeSessionId || '', prompt: job.prompt, attachments: [],
        ...(job.request?.attachments ? { attachments: job.request.attachments } : {}),
        history: job.request?.history || session.messages.filter(m => m.nestedDeliveryId !== `${job.id}:input`) },
      { nested: true, shouldStart, onCompleted: result => { completed = result; }, onSettled: result => resolve(completed || result || { status: 'error', error: '运行未返回结果' }) })
        .then(result => { if (!result.ok) resolve({ status: ['SESSION_BUSY', 'RUN_LIMIT'].includes(result.code) ? 'busy' : 'error', error: result.error }); else changed({ id: session.id, nested: true }); })
        .catch(error => resolve({ status: 'error', error: error.message }));
    })
  });
  sessions.setNestedPendingResolver(service.isPending);
  service.ready.then(() => service.pump()).catch(error => { service.close(); console.error('[nested]', error); });
  ipcMain.handle('nested:preferences', (event, value) => {
    if (sender(event)) throw Error('请在主窗口修改设置');
    const cfg = configStore.loadConfig();
    if (value !== undefined) { cfg.nestedSessions = normalize(value); configStore.saveConfig(cfg); }
    return normalize(cfg.nestedSessions);
  });
  ipcMain.handle('nested:open', async (event, id) => {
    if (sender(event)) throw Error('请在主页面打开子会话');
    await service.ready;
    if (service.child(id)?.status !== 'ready') throw Error('子会话尚未成功派发');
    const session = await sessions.readSessionRecord(id);
    let ticket = [...panelTickets].find(([, target]) => target === id)?.[0];
    if (!ticket) { ticket = randomUUID(); panelTickets.set(ticket, id); }
    const url = new URL(rendererUrl);
    url.searchParams.set('nestedPanel', ticket);
    return { id, title: session.title, parentId: service.group(id).parentId, url: url.href };
  });
  ipcMain.handle('nested:navigation', async (event, id) => { const own = sender(event); await service.ready; return service.navigation(own || id); });
  ipcMain.handle('nested:state', async (event, id) => {
    const own = sender(event), target = own || id;
    const group = await service.inspect(target), session = await sessions.readSessionRecord(target, { messageLimit: 80 });
    return { session, group, child: group.children.find(c => c.id === target), theme: configStore.loadConfig().theme };
  });
  ipcMain.handle('nested:start', async (event, payload = {}) => {
    await service.ready;
    const own = sender(event);
    const target = own || String(payload.sessionId || '');
    if (!target) throw Error('缺少子会话');
    if (own && payload.sessionId && payload.sessionId !== own) throw Error('窗口归属不匹配');
    if (!own && !service.child(target)) throw Error('不是当前应用管理的子会话');
    return service.start(target, { modelSelection: payload.modelSelection, prompt: payload.prompt });
  });
  ipcMain.handle('nested:send', (event, { sessionId, text, requestKey, guide } = {}) => {
    const id = sender(event) || sessionId;
    return guide ? service.guide(id, text, requestKey) : service.send(id, id, text, requestKey || randomUUID());
  });
  ipcMain.handle('nested:stop', (event, sessionId) => {
    const id = sender(event) || sessionId;
    runContext.backgroundBash?.cancelSession(id);
    return service.stop(id);
  });
  ipcMain.handle('nested:answer', async (event, input = {}) => {
    const id = sender(event) || input.sessionId, group = await service.inspect(id);
    const child = group.children.find(c => c.id === id), live = child?.live;
    if (!live || !active(id)) throw Error('没有等待回答的运行');
    if (input.kind === 'permission' && live.permission?.id === input.id) {
      const result = await runContext.getOpenCodeSidecar().replyPermission({ runId: live.runId, requestId: input.id, reply: input.allow === true ? 'once' : 'reject' });
      if (result?.ok) service.observe(id, live.runId, { type: 'permission.replied' });
      return result;
    }
    if (input.kind === 'question' && live.question?.id === input.id) {
      const result = await runContext.getOpenCodeSidecar().replyQuestion({ runId: live.runId, requestId: input.id, answers: input.answers, reject: input.reject === true });
      if (result?.ok) service.observe(id, live.runId, { type: 'question.replied' });
      return result;
    }
    throw Error('请求已过期或不属于此窗口');
  });
  app.on('before-quit', () => { service.close(); for (const pending of repaint.values()) clearTimeout(pending.timer); panelTickets.clear(); });
  return service;
}
module.exports = { registerNestedSessions };
