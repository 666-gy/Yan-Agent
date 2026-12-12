'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { constants } = require('node:fs');
const path = require('node:path');
const { Parser } = require('htmlparser2'); // Already shipped unpacked for html-to-text.

const MiB = 1024 * 1024;
const LIMIT = { files: 256, file: 8 * MiB, text: 2 * MiB, total: 32 * MiB, tokens: 250000 };
const types = new Map(Object.entries({
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.avif': 'image/avif', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff',
  '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
}));
class PreviewError extends Error {}
function reject(reason) { throw new PreviewError(reason); }
function failureReason(error) {
  if (error instanceof PreviewError) return error.message;
  if (error.code === 'ENOENT') return '找不到文件或目录 (ENOENT)';
  if (error.code === 'EACCES' || error.code === 'EPERM') return `没有读取权限 (${error.code})`;
  return `无法读取预览资源 (${error.code || 'invalid'})`;
}

function checkSegment(s) {
  if (!s || s.length > 255 || /^[. ]|[. ]$|[\x00-\x1f\x7f<>:"/\\|?*%#~]/u.test(s) ||
      /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(s)) reject('非法或敏感路径');
  if (/^(?:node_modules|certs?|keys?|private|ssh|secrets?|credentials?|passwords?|tokens?|config|env|id_rsa)(?:[._-]|$)/i.test(s) ||
      /(?:^|[._-])(?:secrets?|credentials?|private[-_]?key|api[-_]?key|tokens?|passwords?|env)(?:[._-]|$)/i.test(s)) reject('敏感路径');
}

function relativeParts(raw, declaration = false) {
  if (typeof raw !== 'string' || !raw || raw.length > 2048) reject('无效的相对路径');
  const parts = (declaration ? raw.replaceAll('\\', '/') : raw).split('/');
  if (parts.length > 64) reject('路径深度超限');
  for (const s of parts) {
    if (s === '.' || (!declaration && s === '..')) continue;
    checkSegment(s);
  }
  return parts.filter(s => s !== '.');
}

// Validate every component, then compare the opened object to the checked name. The
// server retains these bytes, never reopens a path on receipt of an HTTP request.
async function checkedStat(workspace, parts) {
  let name = workspace;
  const target = path.join(workspace, ...parts);
  for (const s of ['', ...parts]) {
    if (s) name = path.join(name, s);
    const st = await fs.lstat(name, { bigint: true });
    if (st.isSymbolicLink()) reject('不支持符号链接或目录联接');
    if (name === target) {
      if (path.relative(name, await fs.realpath(name)) !== '') reject('预览资源路径已重定向');
      return st;
    }
    if (!st.isDirectory()) reject('资源父路径不是目录');
  }
}

async function readSnapshot(workspace, parts, max) {
  const before = await checkedStat(workspace, parts);
  if (!before.isFile() || before.nlink !== 1n) reject('需要普通、非链接文件');
  if (before.size > max) reject('预览资源大小超限');
  const handle = await fs.open(path.join(workspace, ...parts), constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const unchanged = st => st.isFile() && st.nlink === 1n && st.dev === before.dev && st.ino === before.ino &&
      st.size === before.size && st.ctimeNs === before.ctimeNs;
    if (!unchanged(await handle.stat({ bigint: true }))) reject('校验期间资源已变化');
    const body = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < body.length;) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (!bytesRead) reject('校验期间资源已变化');
      offset += bytesRead;
    }
    if (!unchanged(await checkedStat(workspace, parts))) reject('校验期间资源已变化');
    return body;
  } finally { await handle.close(); }
}

// Only real import/export nodes grant disk edges. Browser isolation and CSP,
// not a list of JavaScript keywords, enforce network restrictions at runtime.
function inspectScript(source, add, module = true) {
  let tree;
  try { tree = require('acorn').parse(source, { ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', allowReturnOutsideFunction: !module }); }
  catch { reject(module ? '无法解析模块脚本' : '无法解析普通脚本'); }
  const stack = [tree]; let count = 0;
  const member = n => n?.type === 'MemberExpression' ? (n.computed ? n.property.value : n.property.name) : n?.name;
  while (stack.length) {
    const n = stack.pop();
    if (++count > LIMIT.tokens) reject('脚本复杂度超限');
    if (n.type === 'ImportExpression') reject('不支持动态 import');
    if (['ImportDeclaration','ExportNamedDeclaration','ExportAllDeclaration'].includes(n.type) && n.source) {
      if (!/^\.\.?\//.test(n.source.value)) reject('外部或非相对模块路径');
      add(n.source.value, /^text\/javascript$/);
    }
    if (n.type === 'MemberExpression' && ['window','globalThis','self'].includes(n.object?.name) && ['yan','yanUi','electronAPI','ipcRenderer','process','require'].includes(member(n))) reject('脚本依赖宿主桥或 Node API');
    if (n.type === 'CallExpression' || n.type === 'NewExpression') {
      const name = member(n.callee);
      if (name === 'require' || n.callee.object?.name === 'ipcRenderer') reject('脚本依赖宿主桥或 Node API');
      if (['fetch','WebSocket','EventSource','Worker','SharedWorker','WebTransport','sendBeacon'].includes(name) && typeof n.arguments[0]?.value === 'string') reject('脚本依赖网络');
    }
    for (const child of Object.values(n)) {
      if (Array.isArray(child)) { for (const v of child) if (v?.type) stack.push(v); }
      else if (child?.type) stack.push(child);
    }
  }
}

function inspectCss(source, add) {
  // Strings and comments consume whole tokens (e.g. content:"url(secret.png)").
  const lex = /\/\*[\s\S]*?\*\/|"[^"\\]*"|'[^'\\]*'|@?[\w-]+|\s+|./gsy;
  if (/\\|\x00/.test(source)) reject('不支持 CSS 转义');
  const next = () => {
    for (let m; (m = lex.exec(source));) {
      if (m[0] === '/' && source[lex.lastIndex] === '*') reject('未闭合的 CSS 注释');
      if (!/^\s|^\/\*/.test(m[0])) return m[0];
    }
    return null;
  };
  const asset = /^(?:image|font|video|audio)\//;
  for (let t; (t = next()) !== null;) {
    const imp = t.toLowerCase() === '@import';
    if (imp) t = next() || '';
    if (t.toLowerCase() === 'url') {
      if (next() !== '(') reject('无法解析 CSS url');
      const rest = /\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'()]+))\s*\)/y;
      rest.lastIndex = lex.lastIndex;
      const m = rest.exec(source);
      if (!m) reject('需要静态 CSS url');
      lex.lastIndex = rest.lastIndex;
      const ref = m[1] ?? m[2] ?? m[3];
      if (!imp && /^#[\w-]+$/.test(ref)) continue;
      add(ref, imp ? /^text\/css$/ : asset);
    } else if (imp) {
      if (!/^(?:"[^"]+"|'[^']+')$/.test(t)) reject('不支持的 CSS @import');
      add(t.slice(1,-1), /^text\/css$/);
    } else if (/^(?:image|(?:-webkit-)?image-set|paint|@namespace|@charset|["'])$/i.test(t) ||
        (t.toLowerCase() === 'src' && !/^\s*:/.test(source.slice(lex.lastIndex, lex.lastIndex+40)))) {
      reject('不支持的 CSS 资源语法');
    }
  }
}

function inspectHtml(source, add) {
  let raw = '', text = '', title = '', module = false, depth = 0, elements = 0;
  const parser = new Parser({
    onopentag(tag, a) {
      if (++depth > 128 || ++elements > 50000) reject('HTML 复杂度超限');
      if (/^(?:base|iframe|frame|frameset|object|embed|applet|portal|form|math|foreignobject|animation|animate|set|template|noscript|xmp|plaintext|noembed|noframes)$/i.test(tag)) reject(`不支持的预览元素: ${tag}`);
      if (tag === 'meta' && (a['http-equiv'] || a.charset && !/^utf-?8$/i.test(a.charset))) reject('不支持的文档策略或编码');
      if (tag === 'link' && !/^(?:stylesheet|icon|modulepreload)$/i.test(a.rel || '')) reject('不支持的 link 资源类型');
      if (tag === 'script' && a.type && !/^(?:module|(?:text|application)\/javascript)$/i.test(a.type)) reject('不支持的脚本类型');
      for (const [k,v] of Object.entries(a)) {
        if (k === 'style') inspectCss(v, add);
        else if (k.startsWith('on')) inspectScript(v, add, false);
        else if (k === 'href' && tag === 'link') add(v, /^stylesheet$/i.test(a.rel) ? /^text\/css$/ : /^icon$/i.test(a.rel) ? /^image\// : /^text\/javascript$/);
        else if (['href','xlink:href'].includes(k) && ['a','use','lineargradient','radialgradient'].includes(tag) && v.startsWith('#')) continue;
        else if (tag === 'textpath' && ['href','xlink:href'].includes(k) && /^#[^\s#]+$/u.test(v)) continue;
        else if (['filter','fill','stroke','mask','clip-path','marker-start','marker-mid','marker-end'].includes(k) && /url\s*\(/i.test(v) && !/^url\(\s*['"]?#[\w-]+['"]?\s*\)$/i.test(v)) reject('不支持外部 SVG 资源');
        else if (k === 'poster' && tag === 'video') add(v, /^image\//);
        else if (k === 'src' && tag === 'script') add(v, /^text\/javascript$/, a.type?.toLowerCase() !== 'module');
        else if (k === 'src' && tag === 'img') add(v, /^image\//);
        else if (k === 'src' && /^(?:source|audio|video)$/.test(tag)) add(v, /^(?:image|video|audio)\//);
        else if (/^(?:href|src|srcset|imagesrcset|poster|background|ping|action|formaction|manifest|srcdoc|codebase|archive|profile|xlink:href|attributionsrc|lowsrc|dynsrc)$/i.test(k)) reject(`不支持的资源引用: ${tag}[${k}]`);
      }
      if (['title','style','script'].includes(tag)) {
        raw = tag === 'script' && 'src' in a ? '' : tag;
        text = ''; module = a.type?.toLowerCase() === 'module';
      }
    },
    ontext(s) { if (raw) text += s; },
    onclosetag(tag) {
      depth--;
      if (tag !== raw) return;
      if (raw === 'script') inspectScript(text, add, module);
      if (raw === 'style') inspectCss(text, add);
      if (raw === 'title' && !title) title = text.replace(/[\s\x00-\x1f]+/g, ' ').trim().slice(0,200);
      raw = ''; text = '';
    },
  });
  parser.end(source);
  return title;
}

async function buildPreviewManifest(options) {
  const { workspace, root, entry } = options || {};
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) reject('需要绝对工作区路径');
  const base = path.resolve(workspace);
  const rootParts = relativeParts(root, true), entryParts = relativeParts(entry, true);
  if (!rootParts.every((s,i) => entryParts[i] === s) || entryParts.length <= rootParts.length) reject('入口不在预览根目录内');
  const entryKey = entryParts.slice(rootParts.length).join('/');
  if (!/\.html?$/i.test(entryKey)) reject('入口必须是 .html 或 .htm 文件');
  const pending = new Set([entryKey]), files = new Map(), classicScripts = new Set();
  let total = 0, title = '';
  for (const key of pending) {
    const mime = types.get(path.posix.extname(key).toLowerCase());
    try {
      const body = await readSnapshot(base, [...rootParts,...key.split('/')], Math.min(LIMIT.total-total, mime.startsWith('text/') ? LIMIT.text : LIMIT.file));
      total += body.length;
      const add = (raw, expect, classic = false) => {
        const ref = raw.trim();
        // A data: URI is inline bytes, never a network request, so any static
        // media type is fine. The media type still has to match the slot.
        const data = /^data:((?:image|font|audio|video)\/[\w.+-]+)(?:;[\w=.+-]+)*,/i.exec(ref);
        if (data && expect.test(data[1].toLowerCase())) return; // Embedded, no disk edge.
        if (/^(?:[a-z][\w+.-]*:|\/)/i.test(ref)) reject('外部或非相对资源路径');
        if (/[\\\x00-\x1f]/.test(ref)) reject('非法资源路径');
        const name = ref.split(/[?#]/,1)[0];
        if (/%(?:2f|5c|2e|25)/i.test(name)) reject('不支持编码分隔符或点段');
        let decoded;
        try { decoded = decodeURIComponent(name); } catch { reject('资源路径编码无效'); }
        const dest = path.posix.join(path.posix.dirname(key), ...relativeParts(decoded));
        if (dest === '..' || dest.startsWith('../')) reject('资源路径超出预览根目录');
        if (!expect.test(types.get(path.posix.extname(dest).toLowerCase()) || '')) reject('不支持的前端资源类型');
        if (classic) classicScripts.add(dest);
        pending.add(dest);
        if (pending.size > LIMIT.files) reject('预览资源数量超限');
      };
      if (mime.startsWith('text/')) {
        let source;
        try { source = new TextDecoder('utf-8', { fatal: true }).decode(body); } catch { reject('文本必须使用 UTF-8'); }
        if (source.includes('\0')) reject('文本包含无效字符');
        if (mime === 'text/html') title = inspectHtml(source, add);
        else if (mime === 'text/css') inspectCss(source, add);
        else inspectScript(source, add, !classicScripts.has(key));
      }
      files.set(key, { body, mime });
    } catch (error) { reject(`${key}: ${failureReason(error)}`); }
  }
  return { files, entryKey, title };
}

function snapshotRevision({ entryKey, files }) {
  const hash = createHash('sha256').update(`preview-v1\0${entryKey}\0`);
  for (const key of [...files.keys()].sort()) {
    const { body } = files.get(key);
    // Keys cannot contain NUL; framing each body by byte length also covers binary assets.
    hash.update(`${key}\0${body.length}\0`).update(body);
  }
  return hash.digest('hex');
}

async function inspectPreview(options) {
  try {
    const manifest = await buildPreviewManifest(options);
    const result = { ok: true, revision: snapshotRevision(manifest) };
    if (manifest.title) result.title = manifest.title;
    return result;
  } catch (error) { return { ok: false, reason: failureReason(error) }; }
}

module.exports = { inspectPreview, buildPreviewManifest };
