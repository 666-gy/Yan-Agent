'use strict';

// The asset ID locates the image independently of its human-readable filename.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

test('image filenames use the actual image format and stay valid on Windows', () => {
  const { imageName } = require('../lib/generated-image-files');
  assert.strictEqual(imageName('大肥鱼:挥手.png', '', 'gif'), '大肥鱼 挥手.gif');
  assert.strictEqual(imageName('CON', '', 'png'), '_CON.png');
  assert.strictEqual(imageName('../', '大肥鱼打球。第二句', 'webp'), '大肥鱼打球.webp');
  assert.strictEqual(imageName('鲸'.repeat(60), '', 'png'), '鲸'.repeat(48) + '.png');
});

function stubModule(file, exports) {
  const resolved = require.resolve(file);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

function runtimeEnv(dataDir, withVideo) {
  const runtime = { image: { baseUrl: 'https://example.invalid/v1', apiKey: 'k', providerId: 'p', modelId: 'm' },
    vision: { enabled: false } };
  if (withVideo) runtime.video = { baseUrl: 'https://example.invalid/v1', apiKey: 'k', providerId: 'p', modelId: 'm' };
  return { YAN_MEDIA_DATA_DIR: dataDir, YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify(runtime)).toString('base64') };
}

test('generate_image meta carries the absolute on-disk file path', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-media-path-'));
  stubModule('../lib/image-generation', {
    ...require('../lib/image-generation'),
    generateImage: async () => ({ buffer: PNG, extension: 'png', mimeType: 'image/png' })
  });
  try {
    const { createMediaRuntime } = require('../lib/media-tools-runtime');
    const runtime = createMediaRuntime(runtimeEnv(dataDir, false));
    const input = { prompt: '画一只抱着饭盆的鲸鱼娘', title: '大肥鱼的搞怪图' };
    const result = await runtime.execute('generate_image', input, new AbortController().signal);
    const { meta } = result;
    assert.strictEqual(result.ok, true);
    assert.ok(meta.filePath, 'meta.filePath is required');
    assert.ok(path.isAbsolute(meta.filePath), 'meta.filePath must be absolute');
    assert.ok(fs.existsSync(meta.filePath), 'meta.filePath must exist on disk');
    assert.strictEqual(fs.statSync(meta.filePath).size, PNG.length);
    assert.strictEqual(meta.name, '大肥鱼的搞怪图.png');
    assert.strictEqual(path.basename(meta.filePath), meta.name);
    const second = await runtime.execute('generate_image', input, new AbortController().signal);
    assert.notStrictEqual(second.meta.filePath, meta.filePath);
    const store = require('../lib/main/generated-media-store').registerGeneratedMediaStore({
      dataDir, app: { getPath: () => path.join(dataDir, 'temp') }, generatedImages: new Map(), generatedImageViewers: new Map()
    });
    const direct = await store.registerGeneratedImage({ prompt: '胖鲸打篮球。背景是球场。', extension: 'png', mimeType: 'image/png', buffer: PNG });
    store.loadGeneratedImageStore();
    assert.strictEqual(store.getGeneratedImageAsset(direct.assetId).name, '胖鲸打篮球.png');
    assert.strictEqual(store.getGeneratedImageAsset(meta.generatedImageId).name, meta.name);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('generate_video meta always reports a filePath field', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-media-path-'));
  stubModule('../lib/kernel-v2/media-generation', {
    generateVideo: async () => ({ url: 'https://example.invalid/out.mp4', seconds: 5, resolution: '720p' })
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const { createMediaRuntime } = require('../lib/media-tools-runtime');
    const runtime = createMediaRuntime(runtimeEnv(dataDir, true));
    const result = await runtime.execute('generate_video', { prompt: 'a wave' }, new AbortController().signal);
    assert.strictEqual(result.ok, true);
    assert.ok('filePath' in result.meta, 'meta.filePath key must exist even when download fails');
    assert.strictEqual(result.meta.generatedVideoUrl, 'https://example.invalid/out.mp4');
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
