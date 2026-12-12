'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createBrowserCapture } = require('../lib/main/browser-capture');

function fixture(options = {}) {
  let attached = false, nativeCalls = 0, cdpCalls = 0, detached = 0;
  const image = { isEmpty: () => false };
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach() { attached = true; },
    detach() { attached = false; detached++; debug.emit('detach'); },
    async sendCommand(command, params) {
      cdpCalls++;
      assert.equal(command, 'Page.captureScreenshot');
      assert.equal(params.captureBeyondViewport, false);
      return { data: Buffer.from('png').toString('base64') };
    }
  });
  const contents = { isDestroyed: () => false, debugger: debug,
    capturePage: async () => { nativeCalls++; return image; } };
  const capture = createBrowserCapture({ nativeImage: { createFromBuffer: () => image },
    nativeTimeoutMs: 15, cdpTimeoutMs: 15, ...options });
  return { capture, contents, image, debug, stats: () => ({ nativeCalls, cdpCalls, detached }) };
}

test('healthy native capture avoids debugger entirely', async () => {
  const f = fixture();
  assert.equal((await f.capture(f.contents)).backend, 'native');
  assert.deepEqual(f.stats(), { nativeCalls: 1, cdpCalls: 0, detached: 0 });
});

test('stuck native request falls back, does not accumulate, and late result is never reused', async () => {
  const f = fixture(); let resolveNative, calls = 0;
  f.contents.capturePage = () => { calls++; return new Promise(resolve => { resolveNative = resolve; }); };
  const first = f.capture(f.contents);
  await assert.rejects(f.capture(f.contents), /SCREENSHOT_BUSY/);
  const recovered = await first;
  assert.equal(recovered.backend, 'cdp');
  assert.equal(recovered.recovered, true);
  assert.match(recovered.attempts[0].error, /NATIVE_TIMEOUT/);
  assert.equal(f.debug.isAttached(), false);
  assert.equal((await f.capture(f.contents)).backend, 'cdp');
  assert.equal(calls, 1);
  resolveNative(f.image);
  await Promise.resolve();
  assert.equal((await f.capture(f.contents)).backend, 'cdp');
  assert.equal(f.stats().cdpCalls, 3, 'always obtains a fresh frame');
});

test('empty native frames recover through CDP', async () => {
  const f = fixture();
  f.contents.capturePage = async () => ({ isEmpty: () => true });
  assert.equal((await f.capture(f.contents)).recovered, true);
});

test('never detaches another debugger; native still works when CDP unavailable', async () => {
  const f = fixture();
  f.debug.attach();
  f.contents.capturePage = async () => { throw Error('native failed'); };
  await assert.rejects(f.capture(f.contents), /CDP_UNAVAILABLE/);
  assert.equal(f.debug.isAttached(), true);
  assert.equal(f.stats().detached, 0);
  f.contents.capturePage = async () => f.image;
  assert.equal((await f.capture(f.contents)).backend, 'native');
});

test('both routes are bounded, cooldown is per guest and expiry resets failures', async () => {
  let now = 1000;
  const f = fixture({ now: () => now, cooldownMs: 100 });
  f.contents.capturePage = () => new Promise(() => {});
  f.debug.sendCommand = () => new Promise(() => {});
  await assert.rejects(f.capture(f.contents), /SCREENSHOT_FAILED.*NATIVE_TIMEOUT.*CDP_TIMEOUT/);
  assert.equal(f.debug.isAttached(), false);
  await assert.rejects(f.capture(f.contents), /SCREENSHOT_FAILED/);
  await assert.rejects(f.capture(f.contents), /SCREENSHOT_COOLDOWN/);
  const other = { ...f.contents, capturePage: async () => f.image };
  assert.equal((await f.capture(other)).backend, 'native');
  now += 101;
  await assert.rejects(f.capture(f.contents), /SCREENSHOT_FAILED/);
  await assert.rejects(f.capture(f.contents), /SCREENSHOT_FAILED/, 'one probe failure must not instantly reopen cooldown');
});

test('CDP errors and detach races release only our attachment', async () => {
  const f = fixture();
  f.contents.capturePage = async () => { throw Error('native'); };
  f.debug.sendCommand = async () => {
    f.debug.emit('detach');
    throw Error('target closed');
  };
  await assert.rejects(f.capture(f.contents), /target closed/);
  assert.equal(f.stats().detached, 0);
  assert.equal(f.debug.listenerCount('detach'), 0);
});
