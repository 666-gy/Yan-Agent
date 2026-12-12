'use strict';

const http = require('node:http');
const { buildPreviewManifest } = require('./playback-files.cjs');

const CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; connect-src 'none'; worker-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function main(arg) {
  if (!arg || arg.length > 32768 || !/^[\w-]+$/.test(arg)) throw new Error('无效的预览启动参数');
  const options = JSON.parse(Buffer.from(arg, 'base64url').toString('utf8'));
  const nonce = options?.nonce;
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) throw new Error('无效的预览 nonce');
  const { files, entryKey } = await buildPreviewManifest(options);
  const prefix = `/${nonce}/`;
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    const deny = status => { res.writeHead(status); res.end(); };
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) return deny(403);
    if (!['GET','HEAD'].includes(req.method)) { res.setHeader('Allow', 'GET, HEAD'); return deny(405); }
    const pathname = req.url.split('?',1)[0];
    if (!pathname.startsWith(prefix) || /%(?:2f|5c|2e|25)/i.test(pathname)) return deny(404);
    let file;
    try { file = files.get(decodeURIComponent(pathname.slice(prefix.length))); } catch { /* not in manifest */ }
    if (!file) return deny(404);
    res.writeHead(200, { 'Content-Type': file.mime + (file.mime.startsWith('text/') ? '; charset=utf-8' : ''), 'Content-Length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  });
  server.listen(0, '127.0.0.1', () => {
    console.log(`PREVIEW_URL http://127.0.0.1:${server.address().port}${prefix}${entryKey.split('/').map(encodeURIComponent).join('/')}`);
  });
}

main(process.argv[2]).catch(error => {
  console.error(`PREVIEW_ERROR ${error instanceof SyntaxError ? '无效的预览启动参数' : error.message}`);
  process.exitCode = 1;
});
