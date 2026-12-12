'use strict';
const { createHash } = require('node:crypto');
const { openAsBlob } = require('node:fs');
const path = require('node:path');
const { endpointInfo } = require('./api-endpoint');
const astra = id => /^gpt-6\.3-astra(?:-\d{4}-\d{2}-\d{2})?$/.test(id || '');
function inputsFor({ modelID, baseURL, responses, chat, capabilities = {} }) {
  if (!responses && !chat) return [];
  let url; try { url = new URL(baseURL); } catch { return []; }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) return [];
  const official = url.origin === 'https://api.openai.com';
  if (chat && !responses) return capabilities.audioInput === true || (capabilities.audioInput !== false && official && /^gpt-audio(?:-1\.5)?$/.test(modelID)) ? ['audio'] : [];
  return ['audio','video'].filter(kind => {
    const declared = capabilities[kind + 'Input'];
    return declared !== false && (official ? astra(modelID) : declared === true);
  });
}
function scopeFor(provider, model, options) {
  return createHash('sha256').update(JSON.stringify([provider, model, endpointInfo(options.baseURL).baseURL, options.apiKey || '', options.headers || {}])).digest('hex');
}
const types = { '.mp3':'audio/mpeg', '.wav':'audio/wav', '.m4a':'audio/mp4', '.ogg':'audio/ogg', '.mp4':'video/mp4', '.mov':'video/quicktime', '.webm':'video/webm' };
function mediaType(item) {
  const ext = path.extname(item.name || item.path || '').toLowerCase();
  return ext === '.webm' && item.mimeType === 'audio/webm' ? 'audio/webm' : types[ext];
}
function siblingURL(base, resource) {
  const url = new URL(endpointInfo(base).baseURL); url.pathname = url.pathname.replace(/\/$/, '') + '/' + resource; return url;
}
// Bound chat payloads and detect replacement of a disk-backed attachment on replay.
const CHAT_BYTES = 8 * 1024 * 1024;
async function readBounded(file, size) {
  if (!Number.isSafeInteger(size) || size <= 0 || size > CHAT_BYTES) return;
  const fd = await require('node:fs/promises').open(file, 'r');
  try {
    const stat = await fd.stat(); if (!stat.isFile() || stat.size !== size) return;
    const buf = Buffer.alloc(size); let pos = 0;
    while (pos < size) { const { bytesRead } = await fd.read(buf, pos, size-pos, pos); if (!bytesRead) return; pos += bytesRead; }
    return buf;
  } finally { await fd.close(); }
}
const digest = data => createHash('sha256').update(data).digest('hex');
async function uploadNative(item, bytes, route) {
  const mime = mediaType(item), kind = mime?.split('/')[0];
  if (!item.path || !bytes || !route?.inputs.includes(kind) || (kind === 'audio' && bytes > 100 * 1024 * 1024)) return;
  if (route.chat) {
    if (!['audio/wav','audio/mpeg'].includes(mime) || bytes > (route.remaining ?? CHAT_BYTES)) return;
    const data = await readBounded(item.path, bytes); if (!data) return;
    route.remaining = (route.remaining ?? CHAT_BYTES) - bytes;
    return { kind, mime, path:item.path, bytes, digest:digest(data), scope:route.scope };
  }
  // The desktop process has already started: setting NODE_USE_ENV_PROXY here
  // would not reproduce the sidecar's startup environment. Scope the same
  // proxy selection to this Files request, without touching global fetch.
  const net = require('./shell-network');
  const { fetch: uploadFetch, FormData, EnvHttpProxyAgent } = require('undici');
  await net.refreshProxy();
  const env = net.shellEnvironment();
  const httpProxy = env.http_proxy || env.HTTP_PROXY, httpsProxy = env.https_proxy || env.HTTPS_PROXY;
  const headers = new Headers(route.options.headers);
  if (route.options.apiKey) headers.set('authorization', 'Bearer ' + route.options.apiKey);
  const body = new FormData(); body.set('purpose', 'user_data');
  // Do not accumulate unbounded remote files. Retain the local reference after expiry.
  body.set('expires_after[anchor]', 'created_at'); body.set('expires_after[seconds]', '86400');
  body.set('file', await openAsBlob(item.path, { type: mime }), path.basename(item.name || item.path));
  const signal = AbortSignal.any([AbortSignal.timeout(120000), ...(route.signal ? [route.signal] : [])]);
  const url = siblingURL(route.options.baseURL, 'files');
  const label = path.basename(item.name || item.path), mb = (bytes / 1048576).toFixed(1);
  const report = (state, detail = '') => route.onUpload?.({ state, kind, name:label, bytes, detail });
  let dispatcher;
  report('uploading');
  try {
    if (httpProxy || httpsProxy) dispatcher = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy:env.no_proxy || env.NO_PROXY });
    const response = await (route.fetch || uploadFetch)(url, { method:'POST', headers, body, signal, dispatcher, redirect:'error' });
    if (!response.ok) {
      await response.body?.cancel();
      if ([400,404,405,413,415,422,501].includes(response.status)) { report('unavailable', `HTTP ${response.status}`); return; }
      throw Object.assign(new Error(), { status:response.status });
    }
    const { id } = await response.json();
    if (!/^file-[\w-]+$/.test(id)) { report('unavailable', '无有效的文件 ID'); return; }
    report('uploaded');
    return { id, kind, scope:route.scope, expires:Date.now()+86400000 };
  } catch (error) {
    if (route.signal?.aborted) throw error;
    const code = String(error?.cause?.code || error?.code || '');
    const reason = error?.status ? `HTTP ${error.status}` : signal.aborted ? '上传超时' : /^[A-Z][A-Z0-9_]{1,48}$/.test(code) ? code : '连接或响应异常';
    report('failed', reason);
    throw Error(`原生${kind === 'video' ? '视频' : '音频'}上传失败（${label}，${mb} MiB，${url.host} Files 接口：${reason}）。本轮尚未发送给模型。`);
  } finally {
    if (dispatcher) await dispatcher.destroy();
  }
}
module.exports = { inputsFor, scopeFor, uploadNative, siblingURL, CHAT_BYTES, digest, readBounded };
