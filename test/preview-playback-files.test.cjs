'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { inspectPreview } = require('../lib/preview/playback-files.cjs');
const { createPreviewPlayback } = require('../lib/main/preview-playback');
const serverScript = require.resolve('../lib/preview/serve.cjs');

async function fixture(t) {
  const workspace = await fs.mkdtemp(path.join(process.env.PREVIEW_TEST_TMP || os.tmpdir(), 'preview-test-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const config = { workspace, root: 'site', entry: 'site/pages/主 页.html', nonce: randomBytes(24).toString('base64url') };
  async function put(name, data) {
    const target = path.join(workspace,name);
    await fs.mkdir(path.dirname(target), {recursive:true});
    await fs.writeFile(target,data);
  }
  return { config, put, page: html => put(config.entry,html), inspect: () => inspectPreview(config) };
}

function launch(t, config) {
  const child = spawn(process.execPath, [serverScript, Buffer.from(JSON.stringify(config)).toString('base64url')], {stdio:['ignore','pipe','pipe']});
  const closed = once(child, 'close');
  async function stop() { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; }
  t.after(stop);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', s => { stderr += s; });
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  return { firstLine: () => lines.next(), closed, stop, error: () => stderr };
}

function request(port, pathname, options = {}) {
  return new Promise((resolve,reject) => {
    const req = http.request({hostname:'127.0.0.1', port, path:pathname, agent:false, ...options}, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({status:res.statusCode, headers:res.headers, body:Buffer.concat(chunks).toString()}));
    });
    req.on('error', reject); req.end();
  });
}

test('real server: nonce entry, dependency closure, CSP, immutable bytes and shutdown', { timeout:15000 }, async t => {
  const f = await fixture(t);
  const html = `<!doctype html><meta charset=utf-8><title>本地 &amp; 模块</title>
  <link rel="stylesheet" href="../css/main.css?v=1"><main id="result">ready</main>
  <script>document.title = '本地 & 模块'; /* window.yan */</script>
  <script type="module">import {value} from '../js/main.mjs'; document.querySelector('#result').textContent = value;</script>`;
  const resources = {
    'css/main.css': '@import "./palette.css"; main { color: var(--ink); } /* url(../unused.png) */',
    'css/palette.css': ':root {--ink: #123456} body {background-image:url("../art/a%20b.png")} p:before{content:"url(../unused.png)"}',
    'art/a b.png': 'image fixture',
    'js/main.mjs': `export {value} from './value.js'; // import './unused.js'`,
    'js/value.js': `export const value = "import './unused.js'";`,
  };
  await f.page(html);
  for (const [name,data] of Object.entries({...resources, 'unused.png':'unlisted','js/unused.js':'unlisted'})) await f.put('site/'+name,data);
  const {revision, ...info} = await f.inspect();
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(info, {ok:true,title:'本地 & 模块'});
  const server = launch(t,f.config);
  const first = await server.firstLine();
  assert.match(first.value, /^PREVIEW_URL http:\/\/127\.0\.0\.1:\d+\//);
  const url = new URL(first.value.slice('PREVIEW_URL '.length));
  const root = `/${f.config.nonce}/`;
  assert.equal(url.pathname, root+'pages/'+encodeURIComponent('主 页.html'));
  await f.page('modified');
  await f.put('site/js/value.js','modified');
  const res = await request(url.port,url.pathname);
  assert.equal(res.status,200); assert.equal(res.body,html);
  assert.equal(res.headers['x-content-type-options'],'nosniff');
  const csp = res.headers['content-security-policy'];
  for (const directive of ["default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'", "connect-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) assert.ok(csp.split('; ').includes(directive));
  assert.doesNotMatch(csp,/https?:|unsafe-eval|\*/);
  for (const [name,body] of Object.entries(resources)) {
    const resource = await request(url.port, root+name.replaceAll(' ','%20')+'?v=1');
    assert.equal(resource.status,200,name); assert.equal(resource.body,body,name);
    assert.match(resource.headers['content-type'], name.endsWith('.css') ? /^text\/css/ : name.endsWith('.png') ? /^image\/png/ : /^text\/javascript/);
  }
  for (const p of ['/',url.pathname.replace(f.config.nonce,'wrong'),root,root+'unused.png',root+'js/unused.js',root+'js/../js/value.js',root+'%2e%2e/js/value.js',root+'js%2fvalue.js',root+'%zz']) assert.equal((await request(url.port,p)).status,404,p);
  assert.equal((await request(url.port,url.pathname,{method:'POST'})).status,405);
  assert.equal((await request(url.port,url.pathname,{headers:{host:'other.invalid'}})).status,403);
  const head = await request(url.port,url.pathname,{method:'HEAD'});
  assert.equal(head.status,200); assert.equal(head.body,''); assert.equal(+head.headers['content-length'],Buffer.byteLength(html));
  await server.stop();
  await assert.rejects(request(url.port,url.pathname),{code:'ECONNREFUSED'});
});

test('revision tracks the entry and transitive asset bytes, not unrelated edits or timestamps', async t => {
  const f = await fixture(t);
  const html = '<link rel="stylesheet" href="main.css">';
  const css = 'body{background:url(image.png)}';
  const image = Buffer.from([0, 128, 255]);
  await f.page(html);
  await f.put('site/pages/main.css', css);
  await f.put('site/pages/image.png', image);
  async function revision() {
    const result = await f.inspect();
    assert.equal(result.ok, true, result.reason);
    assert.match(result.revision, /^[0-9a-f]{64}$/);
    return result.revision;
  }
  const initial = await revision();
  await f.put('site/pages/unlisted.js', 'unused');
  await fs.utimes(path.join(f.config.workspace, f.config.entry), 1000, 1000);
  assert.equal(await revision(), initial);
  await f.put('site/pages/image.png', Buffer.from([0, 129, 255]));
  assert.notEqual(await revision(), initial);
  await f.put('site/pages/image.png', image);
  await f.put('site/pages/main.css', css + ' ');
  assert.notEqual(await revision(), initial);
  await f.put('site/pages/main.css', css);
  await f.page(html + '<main>changed</main>');
  assert.notEqual(await revision(), initial);
  await f.page(html);
  assert.equal(await revision(), initial);
});

test('linked entries use the session directory, deduplicate aliases and keep the static dependency checks', async t => {
  const f = await fixture(t);
  const { workspace } = f.config;
  const entry = 'site/pages/鹈鹕 (1).HTM';
  const absolute = path.join(workspace, entry);
  await f.put(entry, '<title>鹈鹕骑自行车</title><script src="../ride.js"></script>');
  await f.put('site/ride.js', 'document.title += "！";');
  let inspected;
  const playback = createPreviewPlayback({
    appRoot: workspace, bash: { jobs: new Map(), closed: true }, loadSession: async () => ({ workspace }),
    inspect: async spec => { inspected = spec; return inspectPreview(spec); }
  });
  const inspect = links => playback({ action: 'inspect', sessionId: 'blank-task', links });
  const result = await inspect([absolute, './' + entry]);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(inspected, { workspace, root: '.', entry });
  assert.deepEqual([result.root, result.entry, result.title], ['.', entry, '鹈鹕骑自行车']);
  const server = launch(t, { ...f.config, root: result.root, entry: result.entry });
  const address = new URL((await server.firstLine()).value.slice('PREVIEW_URL '.length));
  assert.match((await request(address.port, address.pathname)).headers['content-type'], /^text\/html/);
  for (const [links, reason] of [
    [[entry, 'site/other.html'], /多个 HTML/], [[path.resolve(workspace, '../other/index.html')], /超出当前任务目录/],
    [['site/missing.html'], /missing\.html.*找不到/], [['//other/site/index.html'], /本地 HTML/]
  ]) {
    const res = await inspect(links); assert.equal(res.ok, false); assert.match(res.reason, reason);
  }
  await f.put('site/ride.js', 'window.yan.open()');
  assert.match((await inspect([entry])).reason, /ride\.js.*宿主/);
});

test('preflight: deny with a reason at the actual dependency; prose is not executable code', async t => {
  const f = await fixture(t);
  const cases = [
    ['<script src="https://cdn.invalid/a.js"></script>', /外部/],
    ['<img src="&#47;&#47;example.invalid/i.png">', /外部/],
    ['<style>body{background:uRl(https://example.invalid/i.png)}</style>', /外部/],
    ['<script>window["yan"].open()</script>', /宿主/],
    ['<button onclick="require(\'fs\')">ok</button>', /宿主/],
    ['<script>fetch("/local")</script>', /网络/],
    ['<script type=module>import(name)</script>', /动态/],
    ['<script type=module>import "pkg"</script>', /非相对/],
    ['<script src="../../outside.js"></script>', /超出/],
    ['<script src="../.env.js"></script>', /敏感/],
    ['<script src="../credentials.js"></script>', /敏感/],
    ['<img src="../doc.txt">', /类型/],
    ['<link rel="stylesheet" href="missing.css">', /missing\.css.*ENOENT/],
    ['<meta http-equiv="refresh" content="0">', /文档策略/],
  ];
  for (const [html,reason] of cases) {
    await f.page(html); const r = await f.inspect(); assert.equal(r.ok,false,html); assert.match(r.reason,reason,html);
  }
  await f.page('<p>window.yan / require(</p><script>const tip = "window.yan or require("; // fetch(url)\n</script>');
  const {revision, ...info} = await f.inspect();
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(info, {ok:true});
  await f.page('<script type="module" src="m.js"></script>');
  await f.put('site/pages/m.js','import "./nested.js";');
  await f.put('site/pages/nested.js','const bridge = window.electronAPI;');
  assert.match((await f.inspect()).reason,/nested\.js.*宿主/);
  await f.page('<script src="m.js"></script>');
  assert.match((await f.inspect()).reason,/m\.js.*普通脚本/);
  await f.page('<svg viewBox="0 0 20 20"><defs><circle id="wheel" r="4"/></defs><use href="#wheel"/></svg><script>const speed=12/3; document.title=`车速 ${speed}`;</script>');
  assert.equal((await f.inspect()).ok,true);
  for (const attr of ['href','xlink:href']) {
    const ring = ref => `<svg><defs><path id="circle" d="M0 0 Q10 10 20 0"/></defs><text><textPath ${attr}="${ref}">循环</textPath></text></svg>`;
    await f.page(ring('#circle')); assert.equal((await f.inspect()).ok,true,attr);
    for (const ref of ['https://example.invalid/r.svg#circle','other.svg#circle']) {
      await f.page(ring(ref)); assert.equal((await f.inspect()).ok,false,ref);
    }
  }
});

test('inline data URIs are not external resources, other schemes still are', async t => {
  const f = await fixture(t);
  const svg = 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22%3E%3Crect/%3E%3C/svg%3E';
  await f.page('<style>body{background:url("' + svg + '")}</style><img src="' + svg + '">');
  assert.equal((await f.inspect()).ok, true);
  await f.page('<img src="data:text/html,<b>x</b>">');
  assert.equal((await f.inspect()).ok, false);
  await f.page('<img src="data:image/png;base64,AAAA">');
  assert.equal((await f.inspect()).ok, true);
  await f.page('<img src="//cdn.invalid/a.png">');
  assert.equal((await f.inspect()).ok, false);
});

test('paths, junctions and ceilings fail closed', async t => {
  const f = await fixture(t);
  await f.page('<p>ok</p>');
  for (const changes of [{root:'elsewhere'}, {root:'../site'}, {entry:'/index.html'}, {entry:'C:\\page.html'}, {entry:'site/page.js'}]) {
    const r = await inspectPreview({...f.config,...changes}); assert.equal(r.ok,false); assert.ok(r.reason);
  }
  const target = path.join(f.config.workspace,'sibling');
  await f.put('sibling/x.js','alert(1)');
  await fs.symlink(target,path.join(f.config.workspace,'site','link'),process.platform === 'win32' ? 'junction' : 'dir');
  await f.page('<script src="../link/x.js"></script>'); assert.match((await f.inspect()).reason,/链接|联接/);
  await f.page('<script src="x.js"></script>');
  await fs.link(path.join(target,'x.js'),path.join(f.config.workspace,'site/pages/x.js'));
  assert.match((await f.inspect()).reason,/链接/);
  await f.page('x'.repeat(2*1024*1024+1)); assert.match((await f.inspect()).reason,/大小超限/);
  await f.page(Array.from({length:256},(_,i)=>`<img src="${i}.png">`).join('')); assert.match((await f.inspect()).reason,/数量超限/);
  await f.page('<div>'.repeat(129)); assert.match((await f.inspect()).reason,/复杂度超限/);
});

test('child revalidates before advertising a URL and reports the failing resource', {timeout:10000}, async t => {
  const f = await fixture(t);
  await f.page('<link rel=stylesheet href="style.css">'); await f.put('site/pages/style.css','body{color:green}');
  assert.equal((await f.inspect()).ok,true);
  await f.put('site/pages/style.css','@import "https://example.invalid/style.css";');
  const child = launch(t,f.config);
  assert.equal((await child.closed)[0],1); assert.equal((await child.firstLine()).done,true);
  assert.match(child.error(),/^PREVIEW_ERROR pages\/style\.css: .*外部/);
  const badNonce = launch(t,{...f.config,nonce:'../x'});
  assert.equal((await badNonce.closed)[0],1); assert.match(badNonce.error(),/nonce/);
});
