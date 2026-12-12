'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { registerBrowserLifecycle } = require('../lib/main/browser-lifecycle');
test('sleep protects edits, media, downloads, Agent and attached debuggers; resumes and cleans up', async () => {
  const app = Object.assign(new EventEmitter(), { whenReady: async () => {} });
  const partition = Object.assign(new EventEmitter(), { registerPreloadScript() {} });
  const main = { isDestroyed: () => false, webContents: { mainFrame: {} } };
  let attached = false, safe = true, audible = false, capturing = false;
  const commands = [];
  const contents = Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, hostWebContents: main.webContents,
    getType: () => 'webview', session: partition, isLoading: () => false, isCurrentlyAudible: () => audible,
    isBeingCaptured: () => capturing, executeJavaScript: async () => safe,
    debugger: { isAttached: () => attached, attach: () => { attached = true; }, detach: () => { attached = false; },
      sendCommand: async (command, options) => commands.push(options.state) } });
  const handlers = new Map(), listeners = new Map();
  const service = registerBrowserLifecycle({ app, ipcMain: { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => listeners.set(name, fn) },
    session: { fromPartition: () => partition }, webContents: { fromId: () => contents }, dialog: {} },
  { getMainWindow: () => main, BROWSER_PARTITION: 'test', idleMs: 0 });
  await Promise.resolve();
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  const activity = value => handlers.get('browser:tab-activity')(event, { id: 1, ...value });
  await activity({ active: false }); const state = service.tabs.get(1);
  for (const guard of ['active','protected','edited','downloads','exporting','capturing']) {
    state[guard] = true; await service.sleep(state); assert.equal(attached, false, guard); state[guard] = false;
  }
  audible = true; await service.sleep(state); assert.equal(attached, false); audible = false;
  capturing = true; await service.sleep(state); assert.equal(attached, false); capturing = false;
  safe = false; await service.sleep(state); assert.equal(attached, false); safe = true;
  attached = true; await service.sleep(state); assert.deepEqual(commands, []); attached = false;
  const item = new EventEmitter(); partition.emit('will-download', {}, item, contents);
  await service.sleep(state); assert.equal(attached, false); item.emit('done');
  await service.sleep(state); assert.equal(state.frozen, true);
  await activity({ active: true }); assert.equal(attached, false); assert.deepEqual(commands, ['frozen','active']);
  const capture = (options) => handlers.get('browser:capture-page')(event, 1, options);
  let finishCapture;
  const frameImage = (width, height) => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    resize: ({ width: w, height: h }) => frameImage(w, h),
    toPNG: () => Buffer.from(`png-${width}x${height}`),
    toDataURL: () => 'data:image/png;base64,test'
  });
  contents.capturePage = async (_rect, options) => {
    assert.deepEqual(options, { stayHidden: false, stayAwake: true });
    return new Promise(resolve => { finishCapture = resolve; });
  };
  const pending = capture(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.capturing, true);
  await assert.rejects(capture(), /SCREENSHOT_BUSY/);
  finishCapture(frameImage(2560, 1440));
  const first = await pending;
  assert.equal(first.unchanged, false);
  assert.equal(first.width, 1280);
  assert.equal(first.height, 720);
  assert.equal(first.downscaled, true);
  assert.match(first.dataUrl, /^data:image\/png;base64,/);
  assert.equal(state.capturing, false);
  // An identical frame is reported without transferring the image again.
  contents.capturePage = async () => frameImage(2560, 1440);
  const repeated = await capture();
  assert.equal(repeated.unchanged, true);
  assert.equal(repeated.dataUrl, undefined);
  const forced = await capture({ force: true });
  assert.equal(forced.unchanged, false);
  assert.match(forced.dataUrl, /^data:image\/png;base64,/);
  const fullSize = await capture({ force: true, fullSize: true });
  assert.equal(fullSize.width, 2560);
  assert.equal(fullSize.downscaled, false);
  contents.capturePage = async () => { throw new Error('capture failed'); };
  await assert.rejects(capture(), /capture failed/);
  assert.equal(state.capturing, false);
  contents.capturePage = async () => {
    contents.emit('did-start-navigation', {}, 'https://changed.test', false, true);
    return frameImage(2560, 1440);
  };
  await assert.rejects(capture(), /SCREENSHOT_PAGE_CHANGED/, 'never return a frame from a previous document');
  await assert.rejects(handlers.get('browser:capture-page')({ sender: {} }, 1), /无权/);
  const collaboration = request => handlers.get('browser:collaboration')(event, 1, request);
  assert.equal(collaboration({}).revision, 0);
  listeners.get('browser:tab-user-scroll')({ sender: { isDestroyed: () => false, getType: () => 'window' } });
  assert.equal(collaboration({}).revision, 0, 'foreign guests cannot impersonate user activity');
  listeners.get('browser:tab-user-scroll')({ sender: contents });
  assert.equal(collaboration({}).revision, 1);
  assert.equal(collaboration({ action: 'check', revision: 0 }).code, 'BROWSER_USER_ACTIVE');
  assert.throws(() => handlers.get('browser:collaboration')({ sender: {} }, 1, { action: 'evaluate', expression: '1' }), /无权/);
  listeners.get('browser:tab-edited')({ sender: contents }); assert.equal(state.edited, true);
  contents.emit('did-start-navigation', {}, 'https://test', false, true); assert.equal(state.edited, false);
  await assert.rejects(handlers.get('browser:tab-activity')({ sender: {} }, { id: 1 }), /无权/);
  contents.emit('destroyed'); assert.equal(service.tabs.size, 0); app.emit('will-quit');
});
