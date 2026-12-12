'use strict';

// Renderer host for runtime UI extensions.
//
// The main process reads <YanData>/ui-extensions/<id>/ and evaluates each
// extension entry in this page. This file owns every DOM node: extensions only
// declare a toolbar button and a render function, so they can be unmounted and
// reloaded without restarting Yan.
//
// Public surface used by extension code:
//   YanExt.register({ id, title, icon, render(host, api) })
//   YanExt.call(method, ...args)   // whitelisted host capabilities only
//   YanExt.reload()                // re-scan the folder and re-mount

(() => {
  const bridge = window.yan && window.yan.uiExtensions;
  if (!bridge) return;
  if (window.YanExt) return;
  // Nested session windows reuse this document but keep their own rail; a
  // personal extension should only decorate the primary window.
  if (window.yan && window.yan.nestedPanelSessionId) return;

  const state = {
    manifests: new Map(),
    definitions: new Map(),
    buttons: new Map(),
    panels: new Map(),
    styles: new Map(),
    instances: new Map(),
    open: new Set(),
    loading: null,
    errors: []
  };

  const DEFAULT_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 7V5a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v2M6 7l1 13h10l1-13M10 11v5M14 11v5"/></svg>';

  const formatBytes = bytes => {
    const value = Number(bytes) || 0;
    const unit = value > 0 ? Math.min(3, Math.floor(Math.log(value) / Math.log(1024))) : 0;
    const scaled = value / 1024 ** unit;
    return `${new Intl.NumberFormat('zh-CN', { maximumFractionDigits: unit ? 1 : 0 }).format(scaled)} ${['B', 'KB', 'MB', 'GB'][unit]}`;
  };

  // Host capabilities an extension may call. Anything not listed here is
  // rejected, so an extension can never reach an arbitrary IPC channel.
  const CALLS = {
    'app.memory': () => bridge.stats(),
    'app.storageStats': () => window.yan.storageStats(),
    'app.storageReview': options => window.yan.storageReview(options || {}),
    'app.openStorageDir': () => window.yan.storageOpenDir(),
    'app.openSettings': tab => {
      if (typeof window.openSettings !== 'function') return { ok: false, error: '设置页不可用' };
      window.openSettings(String(tab || 'general'));
      return { ok: true };
    },
    'cache.purge': options => bridge.purge(options || {}),
    'extensions.openDir': () => bridge.openDir(),
    'extensions.reload': () => reload()
  };

  function callHost(method, ...args) {
    const handler = CALLS[String(method)];
    if (!handler) return Promise.resolve({ ok: false, error: `未授权的扩展能力：${method}` });
    try {
      return Promise.resolve(handler(...args));
    } catch (error) {
      return Promise.resolve({ ok: false, error: error?.message || String(error) });
    }
  }

  function injectStyle(id, text) {
    removeStyle(id);
    const style = document.createElement('style');
    style.dataset.uiExt = id;
    style.textContent = text;
    document.head.append(style);
    state.styles.set(id, style);
  }

  function removeStyle(id) {
    const style = state.styles.get(id);
    if (style) style.remove();
    state.styles.delete(id);
  }

  function rail() {
    return document.getElementById('appRail');
  }

  function makeButton(manifest, definition) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'app-rail-button app-rail-ext';
    button.dataset.extId = manifest.id;
    button.title = definition.title || manifest.name || manifest.id;
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML = definition.icon || manifest.icon || DEFAULT_ICON;
    button.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      toggle(manifest.id);
    });
    return button;
  }

  function makePanel(manifest, definition) {
    const panel = document.createElement('div');
    panel.className = 'ui-ext-panel';
    panel.dataset.extId = manifest.id;
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', definition.title || manifest.name || manifest.id);
    panel.hidden = true;
    panel.innerHTML = `
      <div class="ui-ext-panel-head">
        <span class="ui-ext-panel-title"></span>
        <button class="ui-ext-close" type="button" aria-label="关闭"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"/></svg></button>
      </div>
      <div class="ui-ext-panel-body"></div>`;
    panel.querySelector('.ui-ext-panel-title').textContent = definition.title || manifest.name || manifest.id;
    panel.querySelector('.ui-ext-close').addEventListener('click', () => close(manifest.id));
    panel.addEventListener('pointerdown', event => event.stopPropagation());
    document.body.append(panel);
    return panel;
  }

  function position(manifest) {
    const button = state.buttons.get(manifest.id);
    const panel = state.panels.get(manifest.id);
    if (!button || !panel || panel.hidden) return;
    const rect = button.getBoundingClientRect();
    const width = panel.offsetWidth || 260;
    const height = panel.offsetHeight || 0;
    const left = Math.min(window.innerWidth - width - 12, rect.right + 10);
    const top = Math.max(12, Math.min(rect.top - 8, window.innerHeight - height - 12));
    panel.style.left = `${Math.round(Math.max(12, left))}px`;
    panel.style.top = `${Math.round(top)}px`;
  }

  function open(id) {
    const manifest = state.manifests.get(id);
    const definition = state.definitions.get(id);
    if (!manifest || !definition) return;
    for (const other of [...state.open]) if (other !== id) close(other);
    const panel = state.panels.get(id) || makePanel(manifest, definition);
    state.panels.set(id, panel);
    const body = panel.querySelector('.ui-ext-panel-body');
    if (state.open.has(id)) return state.instances.get(id).ready;
    const instance = {};
    state.instances.set(id, instance);
    panel.hidden = false;
    panel.style.visibility = 'hidden';
    position(manifest);
    panel.style.visibility = '';
    state.open.add(id);
    const button = state.buttons.get(id);
    if (button) {
      button.classList.add('active');
      button.setAttribute('aria-expanded', 'true');
    }
    const api = makeApi(manifest, definition);
    api.close = () => { if (state.instances.get(id) === instance) close(id); };
    const failed = error => {
      instance.error = String(error?.message || error);
      body.textContent = '扩展渲染失败：' + instance.error;
    };
    try {
      const rendered = definition.render?.(body, api);
      const saveCleanup = cleanup => {
        if (typeof cleanup !== 'function') return;
        if (state.instances.get(id) === instance) instance.cleanup = cleanup;
        else cleanup();
      };
      if (rendered && typeof rendered.then === 'function') instance.ready = Promise.resolve(rendered).then(saveCleanup).catch(failed);
      else saveCleanup(rendered);
      if (state.open.has(id)) definition.onOpen?.(api);
    } catch (error) {
      failed(error);
    }
    if (state.open.has(id)) position(manifest);
    return instance.ready;
  }

  function close(id) {
    const instance = state.instances.get(id);
    if (!instance) return;
    state.instances.delete(id);
    const panel = state.panels.get(id);
    panel.remove();
    state.panels.delete(id);
    try { instance.cleanup?.(); } catch { /* best effort */ }
    state.open.delete(id);
    const button = state.buttons.get(id);
    if (button) {
      button.classList.remove('active');
      button.setAttribute('aria-expanded', 'false');
    }
    const definition = state.definitions.get(id);
    try { definition?.onClose?.(); } catch { /* best effort */ }
  }

  function toggle(id) {
    if (state.open.has(id)) close(id);
    else open(id);
  }

  function makeApi(manifest, definition) {
    return {
      id: manifest.id,
      name: definition.title || manifest.name,
      version: manifest.version || '',
      call: (method, ...args) => callHost(method, ...args),
      close: () => close(manifest.id),
      formatBytes
    };
  }

  function mount(manifest, definition) {
    if (state.buttons.has(manifest.id)) throw new Error('扩展已注册');
    const nav = rail();
    if (!nav) throw new Error('工具栏尚未就绪');
    const button = makeButton(manifest, definition);
    const next = [...nav.querySelectorAll('.app-rail-ext')].find(node => {
      const other = state.manifests.get(node.dataset.extId);
      return other && (other.order > manifest.order || (other.order === manifest.order && other.id.localeCompare(manifest.id) > 0));
    });
    const anchor = next || document.getElementById('settingsBtn');
    if (anchor && anchor.parentElement === nav) nav.insertBefore(button, anchor);
    else nav.append(button);
    state.buttons.set(manifest.id, button);
    state.definitions.set(manifest.id, definition);
    state.manifests.set(manifest.id, manifest);
  }

  let installing;
  function register(definition) {
    if (!installing) throw new Error('请在扩展入口同步注册');
    if (definition?.id !== installing.id) throw new Error('注册 id 必须与扩展清单一致：' + installing.id);
    if (installing.definition) throw new Error('扩展重复注册：' + installing.id);
    installing.definition = definition;
  }

  function install(manifest, style, run) {
    installing = { id: manifest.id };
    try {
      run();
      if (!installing.definition) throw new Error('扩展入口未调用 YanExt.register');
      mount(manifest, installing.definition);
      if (style) injectStyle(manifest.id, style);
      return { ok: true };
    } catch (error) {
      unmount(manifest.id);
      return { ok: false, error: String(error?.message || error) };
    } finally {
      installing = null;
    }
  }

  function unmount(id) {
    close(id);
    state.buttons.get(id)?.remove();
    state.buttons.delete(id);
    state.definitions.delete(id);
    state.manifests.delete(id);
    removeStyle(id);
  }

  function reload(id) {
    const pending = (state.loading || Promise.resolve()).catch(() => {}).then(async () => {
      if (id) unmount(id);
      else for (const mounted of state.buttons.keys()) unmount(mounted);
      const loaded = await bridge.load(id);
      const errors = [...(loaded.errors || [])];
      for (const result of loaded.results || []) {
        if (!result.ok && !result.skipped) errors.push({ id: result.id, error: result.error });
      }
      state.errors = id ? state.errors.filter(item => item.id !== id).concat(errors) : errors;
      if (errors.length) console.warn('[ui-extensions]', errors);
      return { ...loaded, errors, mounted: [...state.buttons.keys()] };
    });
    state.loading = pending;
    return pending;
  }

  async function launch(id) {
    const loaded = await reload(id);
    if (!state.buttons.has(id)) {
      const error = loaded.errors.find(item => item.id === id) || loaded.errors[0];
      return { ok: false, error: error?.error || loaded.error || '扩展未安装或已禁用', root: loaded.root };
    }
    const ready = open(id);
    const opened = state.instances.get(id);
    let timer;
    try {
      await Promise.race([
        Promise.resolve(ready).then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('扩展面板渲染超时')), 10000); })
      ]);
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      clearTimeout(timer);
    }
    const instance = state.instances.get(id);
    if (!instance || instance !== opened) return { ok: false, error: '扩展面板已关闭或重新打开' };
    position(state.manifests.get(id));
    const rect = state.panels.get(id).getBoundingClientRect();
    return { ok: true, renderError: instance.error, rect: rect.toJSON() };
  }

  document.addEventListener('pointerdown', event => {
    if (!state.open.size) return;
    for (const id of [...state.open]) {
      const panel = state.panels.get(id);
      const button = state.buttons.get(id);
      if (panel && panel.contains(event.target)) continue;
      if (button && button.contains(event.target)) continue;
      close(id);
    }
  }, true);

  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.open.size) {
      for (const id of [...state.open]) close(id);
    }
  });

  window.addEventListener('resize', () => {
    for (const id of state.open) position(state.manifests.get(id) || { id });
  });

  window.YanExt = {
    version: 1,
    register,
    call: callHost,
    reload,
    openFolder: () => bridge.openDir(),
    formatBytes,
    get errors() { return [...state.errors]; },
    get mounted() { return [...state.buttons.keys()]; },
    __install: install,
    launch
  };

  reload().catch(error => console.warn('[ui-extensions] load failed:', error));
})();
