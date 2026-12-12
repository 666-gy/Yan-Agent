'use strict';
const { createPluginStore } = require('../plugins/store');
const { createPluginCatalog } = require('../plugins/catalog');
const { createPluginAccounts } = require('../plugins/accounts');
const playwrightRuntime = require('../playwright-runtime');
const computerUse = require('../plugins/computer-use');
const officialMarket = require('../plugins/official-market');
const { createRepositoryInstaller } = require('../plugins/repository-install');
const { createCommunityMarket } = require('../plugins/community-market');
function registerPluginsRuntime(ctx, { dataDir, appRoot, safeStorage, fetcher, config, invalidateSidecar }) {
  const { ipcMain, shell } = ctx;
  const store = createPluginStore(dataDir);
  try { computerUse.ensureInstalled(store, appRoot); }
  catch (error) { console.warn('[plugins] Could not prepare Yan Computer Use:', error.message); }
  // Playwright's Chromium is ~440 MB in user data, so an interrupted uninstall
  // (Chromium still holding its files) would otherwise leave it there forever.
  // Only runs when the marker says nothing is installed.
  playwrightRuntime.sweep(dataDir).catch(error => console.warn('[plugins] Playwright sweep failed:', error.message));
  // Retire only the exact former bundled demonstration. Removing its registry
  // entry also revokes active bindings; other user packages remain manageable.
  try {
    const legacy = store.get('yan-text-kit');
    if (legacy?.digest === '4fac63171e8ed621cb3de9e8f52248b110efb4defc87003b7c567d20df1b3632') store.remove(legacy.id);
  } catch (error) {
    // A damaged registry is reported by management IPC, not an app startup crash.
    console.warn('[plugins] Could not retire the former demonstration:', error.message);
  }
  // The runtime plugin adds and removes its own entry in cfg.mcpServers through
  // ensureDefaultMcp, so the config has to be re-read and re-saved for the
  // management view (and the kernel) to see the change. A running kernel keeps
  // its old tool set until invalidated, exactly as with a manual mcp:add.
  function syncMcpRegistration() {
    try {
      const cfg = config.load();
      cfg.mcpServers = config.ensureDefaultMcp(cfg.mcpServers || []);
      config.save(cfg);
      try { invalidateSidecar?.(); } catch (error) { console.warn(`[plugins] sidecar invalidation failed: ${error.message}`); }
      return cfg;
    } catch (error) {
      console.warn('[plugins] Could not refresh MCP registration:', error.message);
      return null;
    }
  }
  // Enabling or disabling the plugin is the switch for its MCP server, kept in
  // the config entry rather than in the registry so a user who turned the server
  // off in settings does not have it silently turned back on.
  function setServerEnabled(id, enabled) {
    if (id !== playwrightRuntime.PLUGIN_ID) return;
    const cfg = config.load();
    const index = (cfg.mcpServers || []).findIndex(server => server?.id === 'mcp_default_playwright');
    if (index < 0 || cfg.mcpServers[index].enabled === enabled) return;
    cfg.mcpServers[index] = { ...cfg.mcpServers[index], enabled };
    config.save(cfg);
    try { invalidateSidecar?.(); } catch (error) { console.warn(`[plugins] sidecar invalidation failed: ${error.message}`); }
  }
  // A record whose runtime is gone (the user cleared the data directory, or the
  // download was deleted by hand) must not claim to be installed. The reverse --
  // runtime present, record missing -- is left alone: the 440 MB download is the
  // user's to keep, and the plugin can be reinstalled over it.
  function reconcile() {
    try {
      if (!store.get(playwrightRuntime.PLUGIN_ID)) return;
      if (playwrightRuntime.isInstalled(dataDir)) return;
      store.update(playwrightRuntime.PLUGIN_ID, { enabled: false });
      console.warn('[plugins] Playwright browser files are missing; the plugin is disabled until it is reinstalled.');
    } catch (error) {
      console.warn('[plugins] Could not reconcile the Playwright plugin:', error.message);
    }
  }
  reconcile();
  const runtimes = {
    [playwrightRuntime.PLUGIN_ID]: {
      install: ({ progress } = {}) => playwrightRuntime.install({ appRoot, dataDir, onProgress: progress }),
      remove: () => playwrightRuntime.remove(dataDir)
    }
  };
  const catalog = createPluginCatalog(store, { fetcher, runtimes, onProgress: progress });
  const repositoryInstaller = createRepositoryInstaller({ store, fetcher });
  const communityMarket = createCommunityMarket({ dataDir, fetcher });
  try { catalog.setOfficialEntries(officialMarket.readCache(dataDir).plugins); }
  catch (error) { console.warn('[plugins] Could not load official market cache:', error.message); }
  const accounts = createPluginAccounts({ dataDir, store, safeStorage, fetcher, openExternal: url => shell.openExternal(url), changed });
  ctx.app?.whenReady().then(() => accounts.ensureServer()).catch(() => {});
  ctx.app?.once('before-quit', () => accounts.close());
  const installing = new Map();
  const wrap = handler => async (event, payload) => {
    try {
      const win = ctx.windows.getMainWindow();
      if (!win || win.isDestroyed() || event.sender.id !== win.webContents.id) throw new Error('仅主窗口可以管理插件');
      return { ok: true, ...await handler(payload) };
    }
    catch (error) { return { ok: false, error: error.message || String(error) }; }
  };
  function changed() {
    const win = ctx.windows.getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('plugins:changed');
      win.webContents.send('skills:changed', { reason: 'plugin' });
    }
  }
  // A 440 MB download reports nothing in the plugin list until it finishes, so
  // the page needs its own channel to show the phase and the percentage.
  function progress(event) {
    const win = ctx.windows.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send('plugins:progress', event);
  }
  ipcMain.handle('plugins:list', wrap(() => ({ plugins: store.list() })));
  const marketList = () => communityMarket.list(catalog.list());
  ipcMain.handle('plugins:catalog', wrap(() => ({ plugins: marketList() })));
  ipcMain.handle('plugins:search', wrap(async ({ query } = {}) => {
    if (typeof query !== 'string' || !query.trim() || query.length > 100 || /[\\/:\x00-\x1f]/.test(query)) throw new Error('请输入插件名称，或使用完整 GitHub 仓库地址');
    const term = query.trim().toLowerCase();
    const response = await communityMarket.search(query);
    const found = new Set(response.plugins.map(item => item.repository.toLowerCase()));
    const plugins = marketList().filter(item => item.catalogSource !== 'local' && (found.has(item.repository?.toLowerCase()) || [item.id, item.name, item.description, item.repository].some(value => String(value || '').toLowerCase().includes(term))));
    changed();
    return { plugins, warnings: response.warnings };
  }));
  ipcMain.handle('plugins:official-market-status', wrap(() => officialMarket.status(dataDir)));
  let marketRefresh;
  ipcMain.handle('plugins:official-market-refresh', wrap(() => {
    if (!marketRefresh) marketRefresh = (async () => {
      const [official, community] = await Promise.allSettled([officialMarket.refresh(dataDir, fetcher), communityMarket.refresh()]);
      const warnings = [];
      if (official.status === 'fulfilled') catalog.setOfficialEntries(official.value.plugins);
      else warnings.push(`官方来源刷新失败，保留缓存：${official.reason.message}`);
      if (community.status === 'fulfilled') warnings.push(...community.value.warnings);
      else warnings.push(`社区来源刷新失败，保留缓存：${community.reason.message}`);
      changed();
      const plugins = marketList();
      return { fetchedAt: Date.now(), count: plugins.length, plugins, warnings };
    })().finally(() => { marketRefresh = null; });
    return marketRefresh;
  }));
  async function connect(id) {
    try { return await accounts.connect(id); }
    catch (error) {
      const entry = catalog.entry(id);
      // Official signup/login remains available if discovery or registration is
      // temporarily unavailable. Opening a page alone never marks a connection ready.
      if (entry.url && entry.website) {
        try { await shell.openExternal(entry.website); return { state: 'needs-auth', browserOpened: true, message: `${error.message} 已打开官方网站，可先登录或注册，再返回重试连接。` }; } catch {}
      }
      return { state: 'needs-auth', browserOpened: false, message: error.message };
    }
  }
  ipcMain.handle('plugins:install-catalog', wrap(async ({ id } = {}) => {
    if (installing.has(id)) return installing.get(id);
    const operation = (async () => {
      await catalog.install(id);
      syncMcpRegistration(); changed();
      return { plugin: store.describe(store.get(id)) };
    })();
    installing.set(id, operation);
    try { return await operation; } finally { installing.delete(id); }
  }));
  let repositoryPending = null;
  ipcMain.handle('plugins:preview-repository', wrap(async ({ input } = {}) => ({ preview: await repositoryInstaller.preview(input) })));
  ipcMain.handle('plugins:install-repository', wrap(async ({ input, digest, revision } = {}) => {
    if (repositoryPending) throw new Error('正在安装插件，请稍候');
    repositoryPending = repositoryInstaller.install(input, { expectedDigest: digest, expectedRevision: revision });
    try {
      const result = await repositoryPending;
      syncMcpRegistration(); changed();
      return { plugin: result.plugin, repository: result.repository, revision: result.revision };
    } finally { repositoryPending = null; }
  }));
  ipcMain.handle('plugins:check-update', wrap(async ({ id } = {}) => {
    if (installing.has(id)) throw new Error('该插件正在安装或更新，请稍候');
    const operation = (async () => {
      const previous = store.get(id);
      let official;
      try { official = catalog.entry(id); } catch { /* Unlisted community source. */ }
      const repository = /^github:([^@]+)@/.exec(previous?.source || '')?.[1];
      const useRepository = repository && (!official || repository.toLowerCase() !== official.repository?.toLowerCase());
      const response = await (useRepository ? repositoryInstaller.updateInstalled(id) : catalog.updateInstalled(id));
      if (response.updated) { syncMcpRegistration(); changed(); }
      return response;
    })();
    installing.set(id, operation);
    try { return await operation; } finally { installing.delete(id); }
  }));
  ipcMain.handle('plugins:connect-account', wrap(async ({ id } = {}) => ({ account: await connect(id) })));
  ipcMain.handle('plugins:disconnect-account', wrap(({ id } = {}) => {
    accounts.disconnect(id); const plugin = store.update(id, { enabled: false }); setServerEnabled(id, false); changed(); return { plugin };
  }));
  ipcMain.handle('plugins:update', wrap(({ id, ...changes } = {}) => {
    const plugin = store.update(id, changes);
    if (changes.enabled !== undefined) setServerEnabled(id, changes.enabled);
    changed(); return { plugin };
  }));
  ipcMain.handle('plugins:prepare', wrap(({ id } = {}) => {
    const record = store.get(id); if (!record) throw new Error('插件未安装');
    return { plugin: store.describe(record) };
  }));
  ipcMain.handle('plugins:remove', wrap(async ({ id } = {}) => {
    accounts.disconnect(id);
    const result = await catalog.remove(id);
    // Saved after the runtime is gone so the eviction sees a runtime-less data
    // directory and retires mcp_default_playwright in the same step.
    syncMcpRegistration(); changed(); return result;
  }));
  ipcMain.handle('plugins:open-directory', wrap(async ({ id } = {}) => {
    const record = store.get(id); if (!record) throw new Error('插件未安装');
    const error = await shell.openPath(store.packageRoot(record)); if (error) throw new Error(error); return {};
  }));
  ipcMain.handle('plugins:open-link', wrap(async ({ id, kind } = {}) => { await shell.openExternal(catalog.link(id, kind)); return {}; }));
  return { store, accounts };
}
module.exports = { registerPluginsRuntime };
