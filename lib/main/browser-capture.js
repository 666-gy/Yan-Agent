'use strict';

function failure(code, detail = '') {
  return Object.assign(new Error(`${code}${detail ? `: ${detail}` : ''}`), { code });
}

async function bounded(promise, ms, code) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(failure(code)), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// State belongs to the actual guest, not a run or the entire application.
function createBrowserCapture({ nativeImage, nativeTimeoutMs = 3000, cdpTimeoutMs = 4000,
  cooldownMs = 15000, now = Date.now } = {}) {
  const states = new WeakMap();
  return async function capture(contents) {
    let state = states.get(contents);
    if (!state) {
      state = { pendingNative: null, active: false, failures: 0, openUntil: 0, preferCdpUntil: 0 };
      states.set(contents, state);
    }
    if (state.active) throw failure('SCREENSHOT_BUSY');
    if (state.openUntil > now()) {
      throw failure('SCREENSHOT_COOLDOWN', `此标签页的两条截图通道均失败，请在 ${Math.ceil((state.openUntil - now()) / 1000)} 秒后重试；文字观察仍可用，但不能代替图片内容。`);
    }
    if (state.openUntil) { state.openUntil = 0; state.failures = 0; }
    state.active = true;
    const errors = [];
    const native = async () => {
      // A timeout cannot cancel capturePage. Keep tracking the original request
      // until it settles; never queue more native captures behind a stuck one.
      if (state.pendingNative) throw failure('SCREENSHOT_NATIVE_PENDING');
      // Let Chromium consider the guest visible for the lifetime of capture.
      // This does not show/focus the BrowserWindow or reveal the host panel.
      // stayHidden:true suppresses that capturer-driven visibility transition.
      const pending = Promise.resolve().then(() => contents.capturePage(undefined, { stayHidden: false, stayAwake: true }));
      state.pendingNative = pending;
      const clear = () => { if (state.pendingNative === pending) state.pendingNative = null; };
      pending.then(clear, clear);
      return bounded(pending, nativeTimeoutMs, 'SCREENSHOT_NATIVE_TIMEOUT');
    };
    const cdp = async () => {
      const debug = contents.debugger;
      // Never take over a debugger belonging to DevTools or another subsystem.
      if (!nativeImage || !debug || debug.isAttached()) throw failure('SCREENSHOT_CDP_UNAVAILABLE');
      let owned = false;
      const detached = () => { owned = false; };
      try {
        debug.attach('1.3');
        owned = true;
        debug.on('detach', detached);
        const result = await bounded(debug.sendCommand('Page.captureScreenshot', {
          format: 'png', fromSurface: true, captureBeyondViewport: false
        }), cdpTimeoutMs, 'SCREENSHOT_CDP_TIMEOUT');
        if (!result?.data) throw failure('SCREENSHOT_EMPTY');
        return nativeImage.createFromBuffer(Buffer.from(result.data, 'base64'));
      } finally {
        debug.removeListener('detach', detached);
        if (owned && !contents.isDestroyed() && debug.isAttached()) debug.detach();
      }
    };
    const routes = state.pendingNative || state.preferCdpUntil > now()
      ? [['cdp', cdp], ['native', native]] : [['native', native], ['cdp', cdp]];
    try {
      for (const [backend, run] of routes) {
        try {
          const image = await run();
          if (!image || image.isEmpty()) throw failure('SCREENSHOT_EMPTY');
          state.failures = 0;
          state.openUntil = 0;
          if (backend === 'native') state.preferCdpUntil = 0;
          return { image, backend, recovered: errors.length > 0, attempts: errors };
        } catch (error) {
          errors.push({ backend, error: String(error?.message || error) });
          if (backend === 'native') state.preferCdpUntil = now() + 60000;
        }
      }
      if (++state.failures >= 2) state.openUntil = now() + cooldownMs;
      throw failure('SCREENSHOT_FAILED', errors.map(item => `${item.backend}: ${item.error}`).join('; '));
    } finally { state.active = false; }
  };
}

module.exports = { createBrowserCapture };
