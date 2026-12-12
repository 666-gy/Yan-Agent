'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const network = require('../lib/shell-network');
const { runtimePaths, environment } = require('../lib/kernel-v2/runtime');
const { OpenCodeV2Sidecar } = require('../lib/kernel-v2/sidecar');
const appRoot = path.resolve(__dirname, '..');
const shellEnvironment = network.shellEnvironment;

function systemProxy(t, proxy) {
  t.mock.method(network, 'shellEnvironment', inherited => shellEnvironment(inherited, () => proxy));
}

function env(inherited = {}) {
  return environment(runtimePaths(appRoot, os.tmpdir()), 'fixture', {}, inherited);
}

test('V2 imports the system proxy and bypasses loopback without changing the parent environment', t => {
  systemProxy(t, 'http://127.0.0.1:7897');
  const inherited = { NO_PROXY: 'internal.test', NODE_OPTIONS: '--require=foreign.cjs' };
  const result = env(inherited);
  assert.equal(result.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(result.HTTP_PROXY, result.HTTPS_PROXY);
  assert.equal(result.NODE_USE_ENV_PROXY, '1');
  for (const host of ['internal.test', 'localhost', '127.0.0.1', '::1']) assert.ok(result.NO_PROXY.split(',').includes(host));
  assert.equal(result.NODE_OPTIONS, undefined);
  assert.deepEqual(inherited, { NO_PROXY: 'internal.test', NODE_OPTIONS: '--require=foreign.cjs' });
});

test('V2 retains explicit proxy choices and enables Node proxy support', t => {
  systemProxy(t, 'http://127.0.0.1:7897');
  const result = env({ https_proxy: 'http://explicit.test:8080', no_proxy: 'private.test' });
  assert.equal(result.https_proxy, 'http://explicit.test:8080');
  assert.equal(result.HTTPS_PROXY, undefined);
  assert.equal(result.NODE_USE_ENV_PROXY, '1');
  assert.ok(result.no_proxy.split(',').includes('private.test'));
});

test('V2 stays direct when no proxy is configured', t => {
  systemProxy(t, '');
  const result = env();
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY']) assert.equal(result[key], undefined);
});

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  return server.address().port;
}

test('the bundled Node routes model-host requests through the proxy but keeps loopback direct', { timeout: 20000 }, async t => {
  const origin = http.createServer((_req, res) => res.end('fixture-ok'));
  const originPort = await listen(t, origin);
  const destinations = [];
  const proxy = http.createServer((_req, res) => res.writeHead(502).end());
  proxy.on('connect', (req, client, head) => {
    destinations.push(req.url);
    if (req.url !== 'yan-model-proxy.invalid:80') return client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    const upstream = net.connect(originPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
  });
  const proxyPort = await listen(t, proxy);
  systemProxy(t, 'http://127.0.0.1:' + proxyPort);
  const childEnv = env();
  const script = 'Promise.all(' + JSON.stringify(['http://yan-model-proxy.invalid/v1/models', 'http://127.0.0.1:' + originPort + '/api/info'])
    + '.map(async url => (await fetch(url, { signal: AbortSignal.timeout(5000) })).text())).then(x => console.log(JSON.stringify(x))).catch(e => { console.error(e); process.exitCode = 1; })';
  const result = await promisify(execFile)(runtimePaths(appRoot, os.tmpdir()).executable, ['-e', script], {
    env: childEnv, windowsHide: true, timeout: 12000
  });
  assert.deepEqual(JSON.parse(result.stdout), ['fixture-ok', 'fixture-ok']);
  assert.deepEqual(destinations, ['yan-model-proxy.invalid:80']);
});

test('V2 refreshes system proxy settings before launching the kernel', { timeout: 30000 }, async t => {
  let refreshed = false, environmentBuilt = false;
  t.mock.method(network, 'refreshProxy', async () => { await Promise.resolve(); refreshed = true; });
  t.mock.method(network, 'shellEnvironment', inherited => {
    assert.equal(refreshed, true, 'proxy refresh must finish before building the child environment');
    environmentBuilt = true;
    return shellEnvironment(inherited, () => '');
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-v2-proxy-'));
  const sidecar = new OpenCodeV2Sidecar({ appRoot, dataDir });
  try {
    assert.equal((await sidecar.start()).ok, true);
    assert.equal(refreshed, true);
    assert.equal(environmentBuilt, true);
  } finally {
    await sidecar.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
