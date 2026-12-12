'use strict';

// Runtime UI extensions (plan: UI-layer hot delivery).
//
// Yan's packaged renderer lives inside app.asar, so any new toolbar button or
// panel used to require a full rebuild. This module gives the renderer a
// supported load path for user-owned extension folders:
//
//   <YanData>/ui-extensions/<id>/extension.json
//   <YanData>/ui-extensions/<id>/index.js      (evaluated in the page world)
//   <YanData>/ui-extensions/<id>/index.css     (optional, injected as <style>)
//
// Dropping a folder there and restarting (or calling reload) is enough; the
// shipped app.asar is never touched. Only a bounded, fixed cache purge is
// exposed as a host primitive — extensions never receive raw filesystem access.

const fs = require('node:fs');
const path = require('node:path');

const ROOT_NAME = 'ui-extensions';
const MANIFEST_NAME = 'extension.json';
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_STYLE_BYTES = 256 * 1024;
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAIN_EXTENSIONS = new Set(['.js']);
const STYLE_EXTENSIONS = new Set(['.css']);
// Only regenerable caches. Sessions, uploads, config, memory and generated
// media are user data and must never be swept by an extension.
const CACHE_DIRECTORIES = ['tts-cache', 'playback-covers', 'computer-screenshots'];
const PURGE_GRACE_MS = 10 * 60 * 1000;

function extensionsRoot(dataDir) {
  return path.join(dataDir, ROOT_NAME);
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Compare against the canonical profile parent so relocated profiles still
// work, but a redirected YanData or any descendant cannot become the root.
function isDirectPath(dataDir, target) {
  if (target !== dataDir && !isInside(dataDir, target)) return false;
  try {
    const parent = path.dirname(dataDir);
    const expected = path.join(fs.realpathSync.native(parent), path.relative(parent, target));
    return path.relative(expected, fs.realpathSync.native(target)) === '';
  } catch {
    return false;
  }
}

function safeFile(dataDir, file, maxBytes) {
  try {
    const stat = fs.lstatSync(file);
    return isDirectPath(dataDir, file) && stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxBytes;
  } catch {
    return false;
  }
}

function normalizeManifest(id, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'extension.json 必须是对象' };
  if (value.id !== id) return { error: `extension.json 的 id 必须与目录名一致（${id}）` };
  if (typeof value.name !== 'string' || !value.name.trim()) return { error: 'extension.json 缺少 name' };
  const main = typeof value.main === 'string' ? value.main.trim() : 'index.js';
  if (!MAIN_EXTENSIONS.has(path.extname(main).toLowerCase())) return { error: 'main 必须是普通 .js 脚本' };
  const styles = typeof value.styles === 'string' && value.styles.trim() ? value.styles.trim() : '';
  if (styles && !STYLE_EXTENSIONS.has(path.extname(styles).toLowerCase())) return { error: 'styles 必须是 .css 文件' };
  return {
    manifest: {
      id,
      name: value.name.trim().slice(0, 60),
      version: typeof value.version === 'string' ? value.version.trim().slice(0, 32) : '',
      description: typeof value.description === 'string' ? value.description.trim().slice(0, 240) : '',
      main,
      styles,
      icon: typeof value.icon === 'string' ? value.icon.slice(0, 4000) : '',
      order: Number.isFinite(Number(value.order)) ? Number(value.order) : 100,
      enabled: value.enabled !== false
    }
  };
}

function listExtensions(dataDir) {
  const root = extensionsRoot(dataDir);
  let entries;
  try {
    fs.lstatSync(root);
    if (!isDirectPath(dataDir, root)) {
      return { ok: false, root, extensions: [], errors: [{ error: '扩展目录被重定向' }] };
    }
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { ok: true, root, missing: true, extensions: [], errors: [] };
  }
  const extensions = [];
  const errors = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const id = entry.name;
    if (!ID_PATTERN.test(id)) {
      errors.push({ id, error: '目录名只能包含小写字母、数字、点、下划线和连字符' });
      continue;
    }
    const directory = path.join(root, id);
    const manifestFile = path.join(directory, MANIFEST_NAME);
    if (!safeFile(dataDir, manifestFile, MAX_MANIFEST_BYTES)) {
      errors.push({ id, error: `缺少可读的 ${MANIFEST_NAME}` });
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
    } catch (error) {
      errors.push({ id, error: `${MANIFEST_NAME} 不是合法 JSON：${error.message}` });
      continue;
    }
    const normalized = normalizeManifest(id, parsed);
    if (normalized.error) {
      errors.push({ id, error: normalized.error });
      continue;
    }
    extensions.push(normalized.manifest);
  }
  extensions.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return { ok: true, root, missing: false, extensions, errors };
}

function readExtensionFile(dataDir, payload = {}) {
  const id = String(payload.id || '');
  const file = String(payload.file || '');
  if (!ID_PATTERN.test(id)) return { ok: false, error: '扩展 id 不合法' };
  const root = path.join(extensionsRoot(dataDir), id);
  const target = path.join(root, file);
  if (!isInside(root, target)) return { ok: false, error: '文件必须位于扩展目录内' };
  const extension = path.extname(target).toLowerCase();
  const isMain = MAIN_EXTENSIONS.has(extension);
  const isStyle = STYLE_EXTENSIONS.has(extension);
  if (!isMain && !isStyle) return { ok: false, error: '只支持 .js/.css 文件' };
  if (!safeFile(dataDir, target, isMain ? MAX_SOURCE_BYTES : MAX_STYLE_BYTES)) {
    return { ok: false, error: isMain ? '入口脚本缺失、是符号链接或超过 512 KiB' : '样式文件缺失、是符号链接或超过 256 KiB' };
  }
  try {
    return { ok: true, id, file, text: fs.readFileSync(target, 'utf8') };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function wrapSource(manifest, source, style) {
  return [
    `window.YanExt.__install(${JSON.stringify(manifest)}, ${JSON.stringify(style)}, function () {`,
    '"use strict";',
    source,
    '})'
  ].join('\n');
}

function hostStats(electronApp) {
  let bytes = 0;
  const processes = [];
  let metrics = [];
  try {
    metrics = (electronApp && typeof electronApp.getAppMetrics === 'function' ? electronApp.getAppMetrics() : [])
      || (typeof process.getAppMetrics === 'function' ? process.getAppMetrics() : []);
  } catch {
    metrics = [];
  }
  for (const metric of metrics) {
    const memory = metric && metric.memory ? metric.memory : {};
    const value = Number(memory.workingSetSize) || Number(memory.privateBytes) || 0;
    bytes += value * 1024;
    processes.push({ pid: metric.pid, type: metric.type, bytes: value * 1024 });
  }
  if (!bytes) {
    try {
      const info = typeof process.getProcessMemoryInfo === 'function' ? process.getProcessMemoryInfo() : null;
      bytes = (Number(info?.private) || Number(info?.workingSetSize) || Number(info?.residentSet) || 0) * 1024;
    } catch {
      bytes = 0;
    }
  }
  return { ok: true, bytes, processes };
}

function directoryBytes(dataDir, directory) {
  let total = 0;
  const files = [];
  const walk = current => {
    let entries;
    try {
      if (!isDirectPath(dataDir, current)) return;
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(target);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = fs.lstatSync(target);
        if (stat.size <= 0) continue;
        total += stat.size;
        files.push({ file: target, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        // A file that vanished mid-scan is simply skipped.
      }
    }
  };
  walk(directory);
  return { total, files };
}

function purgeCache(dataDir, options = {}) {
  const cutoff = Date.now() - PURGE_GRACE_MS;
  const includeRecent = options.includeRecent === true;
  let freedBytes = 0;
  const removed = [];
  const skipped = [];
  for (const name of CACHE_DIRECTORIES) {
    const directory = path.join(dataDir, name);
    if (!isInside(dataDir, directory)) continue;
    const { total, files } = directoryBytes(dataDir, directory);
    if (!total) continue;
    for (const item of files) {
      if (!includeRecent && item.mtimeMs > cutoff) {
        skipped.push({ name, file: path.relative(dataDir, item.file), size: item.size });
        continue;
      }
      try {
        if (!isDirectPath(dataDir, item.file)) throw new Error('缓存路径已变更');
        fs.unlinkSync(item.file);
        freedBytes += item.size;
        removed.push({ name, file: path.relative(dataDir, item.file), size: item.size });
      } catch {
        skipped.push({ name, file: path.relative(dataDir, item.file), size: item.size });
      }
    }
  }
  return { ok: true, freedBytes, removedCount: removed.length, removed, skippedCount: skipped.length, graceMs: PURGE_GRACE_MS };
}

async function launchUiExtension(win, id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { ok: false, error: '扩展 id 不合法' };
  if (!win || win.isDestroyed()) return { ok: false, error: '主窗口不可用' };
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  const contents = win.webContents;
  const result = await contents.executeJavaScript(`window.YanExt?.launch(${JSON.stringify(id)})`);
  if (!result?.ok) return result || { ok: false, error: '扩展宿主尚未就绪' };
  const rect = result.rect;
  const zoom = contents.getZoomFactor();
  const bounds = win.getContentBounds();
  const x = Math.max(0, Math.floor(rect.left * zoom));
  const y = Math.max(0, Math.floor(rect.top * zoom));
  const width = Math.min(bounds.width, Math.ceil(rect.right * zoom)) - x;
  const height = Math.min(bounds.height, Math.ceil(rect.bottom * zoom)) - y;
  if (!(width > 0 && height > 0)) return { ok: false, error: '扩展面板不可见' };
  const frame = await contents.capturePage({ x, y, width, height });
  if (frame.isEmpty()) return { ok: false, error: '未取得扩展面板截图' };
  const image = { mimeType: 'image/jpeg', data: frame.toJPEG(85).toString('base64') };
  return { ok: true, id, renderError: result.renderError, image };
}

function registerUiExtensions(ctx, deps = {}) {
  const { ipcMain, shell, app } = ctx;
  const { dataDir, getMainWindow } = deps;

  ipcMain.handle('ui-ext:list', () => listExtensions(dataDir));

  ipcMain.handle('ui-ext:read', (_event, payload) => readExtensionFile(dataDir, payload));

  ipcMain.handle('ui-ext:open-dir', async () => {
    const root = extensionsRoot(dataDir);
    try { fs.mkdirSync(root, { recursive: true }); } catch { /* report below */ }
    try {
      const error = await shell.openPath(root);
      return error ? { ok: false, error } : { ok: true, root };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  });

  ipcMain.handle('ui-ext:host-stats', () => hostStats(app));

  ipcMain.handle('ui-ext:purge-cache', (_event, options) => purgeCache(dataDir, options || {}));

  // Sources run in the page world through executeJavaScript: the renderer CSP
  // forbids eval and blob scripts, and a custom protocol would widen script-src
  // for the whole app. The renderer host is what creates the DOM nodes, so the
  // extension never needs Node access.
  ipcMain.handle('ui-ext:load', async (_event, id) => {
    const win = typeof getMainWindow === 'function' ? getMainWindow() : null;
    if (!win || win.isDestroyed()) return { ok: false, error: '主窗口不可用' };
    const listed = listExtensions(dataDir);
    if (id !== undefined) {
      listed.extensions = listed.extensions.filter(item => item.id === id);
      listed.errors = listed.errors.filter(item => !item.id || item.id === id);
    }
    const results = [];
    for (const manifest of listed.extensions) {
      if (!manifest.enabled) {
        results.push({ id: manifest.id, ok: false, skipped: 'disabled' });
        continue;
      }
      const source = readExtensionFile(dataDir, { id: manifest.id, file: manifest.main });
      if (!source.ok) {
        results.push({ id: manifest.id, ok: false, error: source.error });
        continue;
      }
      const style = manifest.styles ? readExtensionFile(dataDir, { id: manifest.id, file: manifest.styles }) : { ok: true, text: '' };
      if (!style.ok) {
        results.push({ id: manifest.id, ok: false, error: style.error });
        continue;
      }
      try {
        const result = await win.webContents.executeJavaScript(wrapSource(manifest, source.text, style.text), true);
        results.push({ id: manifest.id, ...result });
      } catch (error) {
        results.push({ id: manifest.id, ok: false, error: error?.message || String(error) });
      }
    }
    return { ok: true, root: listed.root, missing: listed.missing, extensions: listed.extensions, errors: listed.errors, results };
  });
}

module.exports = {
  registerUiExtensions,
  launchUiExtension,
  listExtensions,
  readExtensionFile,
  purgeCache,
  hostStats,
  extensionsRoot,
  isInside,
  CACHE_DIRECTORIES,
  PURGE_GRACE_MS
};
