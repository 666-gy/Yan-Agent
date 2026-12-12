'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {
  generateImage,
  imageSizeForProvider,
  isSenseNovaImageModel,
  supportsGif
} = require('../lib/image-generation');

const PNG_HEADER_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
]).toString('base64');

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(payload)
  };
}

test('SenseNova model names use vendor-valid sizes behind an OpenAI connection', () => {
  assert.equal(isSenseNovaImageModel('openai', 'sensenova-u1-fast'), true);
  assert.deepEqual(
    ['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9']
      .map(aspect => imageSizeForProvider('openai', aspect, 'sensenova-u1-fast')),
    [
      '2048x2048',
      '2368x1760',
      '1760x2368',
      '2496x1664',
      '1664x2496',
      '2752x1536',
      '1536x2752',
      '3072x1376'
    ]
  );
});

test('generateImage applies SenseNova mapping before sending a normal ratio request', async () => {
  const requests = [];
  const result = await generateImage({
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    providerId: 'conn-sensenova',
    providerOptions: { adapterKind: 'openai' },
    model: 'sensenova-u1-fast',
    prompt: 'a test image',
    aspectRatio: '16:9',
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return jsonResponse({ data: [{ b64_json: PNG_HEADER_BASE64 }] });
    }
  });

  assert.equal(result.mimeType, 'image/png');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].size, '2752x1536');
  assert.equal(requests[0].model, 'sensenova-u1-fast');
});

test('image provider errors retain correction context without forcing an unretryable result', async () => {
  await assert.rejects(
    generateImage({
      baseUrl: 'https://example.test/v1',
      apiKey: 'test-key',
      providerId: 'openai',
      model: 'sensenova-u1-fast',
      prompt: 'a test image',
      aspectRatio: '1:1',
      fetchImpl: async () => jsonResponse({ error: { message: 'field Size invalid' } }, 400)
    }),
    error => {
      assert.equal(error.code, 'IMAGE_GENERATION_INVALID_REQUEST');
      assert.equal(error.status, 400);
      assert.match(error.message, /field Size invalid/);
      assert.match(error.message, /2048x2048/);
      assert.equal(Object.prototype.hasOwnProperty.call(error, 'retryable'), false);
      return true;
    }
  );
});

test('image generation negotiates a rejected response format while retaining accepted options', async () => {
  const requests = [];
  const result = await generateImage({
    baseUrl: 'https://example.test/v1', apiKey: 'test-key', providerId: 'openai',
    model: 'sensenova-u1-fast', prompt: 'test image', aspectRatio: '16:9',
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body); requests.push(body);
      return 'response_format' in body
        ? jsonResponse({ error: { message: 'response_format is a forbidden field' } }, 400)
        : jsonResponse({ data: [{ b64_json: PNG_HEADER_BASE64 }] });
    }
  });
  assert.equal(result.mimeType, 'image/png');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].response_format, 'b64_json');
  assert.deepEqual(requests[1], { model: 'sensenova-u1-fast', prompt: 'test image', n: 1, size: '2752x1536' });
});

test('image editing negotiates multipart options without removing the source image', async () => {
  const requests = [];
  await generateImage({
    baseUrl: 'https://example.test/v1', apiKey: 'test-key', providerId: 'openai',
    model: 'gpt-image-1', prompt: 'edit image', sourceImage: { buffer: Buffer.from(PNG_HEADER_BASE64, 'base64') },
    fetchImpl: async (_url, options) => {
      const body = options.body;
      requests.push({ size: body.get('size'), imageSize: body.get('image').size, prompt: body.get('prompt'), model: body.get('model') });
      return body.has('size')
        ? jsonResponse({ error: { message: 'size is a forbidden field' } }, 400)
        : jsonResponse({ data: [{ b64_json: PNG_HEADER_BASE64 }] });
    }
  });
  assert.equal(requests.length, 2);
  assert.equal(requests[1].size, null);
  assert.equal(requests[1].imageSize, 8);
  assert.equal(requests[1].prompt, 'edit image');
  assert.equal(requests[1].model, 'gpt-image-1');
});

const GIF_HEADER_BASE64 = Buffer.concat([
  Buffer.from('GIF89a', 'ascii'),
  Buffer.alloc(26, 0)
]).toString('base64');

test('generateImage requests native GIF output with frame controls', async () => {
  const requests = [];
  const result = await generateImage({
    baseUrl: 'https://example.test/v1',
    apiKey: 'test-key',
    providerId: 'conn-weason-image',
    providerOptions: { adapterKind: 'openai' },
    model: 'gpt-image-2.6',
    prompt: 'looping whale girl',
    aspectRatio: '1:1',
    outputFormat: 'gif',
    frameCount: 12,
    frameDurationMs: 120,
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return jsonResponse({ data: [{ b64_json: GIF_HEADER_BASE64 }] });
    }
  });

  assert.equal(result.extension, 'gif');
  assert.equal(result.outputFormat, 'gif');
  assert.equal(result.frameCount, 12);
  assert.equal(result.frameDurationMs, 120);
  assert.deepEqual(requests[0], {
    model: 'gpt-image-2.6',
    prompt: 'looping whale girl',
    n: 1,
    output_format: 'gif',
    frame_count: 12,
    frame_duration_ms: 120,
    size: 'auto'
  });
});

test('generateImage rejects a still image returned for a GIF request', async () => {
  await assert.rejects(
    () => generateImage({
      baseUrl: 'https://example.test/v1',
      apiKey: 'test-key',
      providerId: 'conn-weason-image',
      providerOptions: { adapterKind: 'openai' },
      model: 'gpt-image-2.6',
      prompt: 'looping whale girl',
      outputFormat: 'gif',
      fetchImpl: async () => jsonResponse({ data: [{ b64_json: PNG_HEADER_BASE64 }] })
    }),
    /返回的是静态图片/
  );
});

for (const adapterKind of ['openai', 'gptl']) {
  test(`Weason ${adapterKind} agent tool accepts GIF requests and saves the direct provider result`, async t => {
    const fs = require('node:fs/promises'), os = require('node:os'), path = require('node:path');
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-weason-gif-'));
    const image = { baseUrl: 'https://weason.cn/v1', providerId: 'relay', providerOptions: { adapterKind },
      modelId: 'gpt-image-2.6-sunburst-official', apiKey: 'fixture' };
    const oldEnv = [process.env.YAN_MEDIA_RUNTIME, process.env.YAN_MEDIA_DATA_DIR];
    t.after(async () => {
      for (const [i, key] of ['YAN_MEDIA_RUNTIME', 'YAN_MEDIA_DATA_DIR'].entries()) {
        if (oldEnv[i] === undefined) delete process.env[key]; else process.env[key] = oldEnv[i];
      }
      await fs.rm(dataDir, { recursive: true, force: true });
    });
    process.env.YAN_MEDIA_RUNTIME = Buffer.from(JSON.stringify({ image })).toString('base64');
    process.env.YAN_MEDIA_DATA_DIR = dataDir;
    const tools = new Map();
    const { installMedia } = await import('../lib/kernel-v2/plugin/media.js');
    await installMedia({ location: { directory: dataDir }, session: { get: async () => ({ permissions: [] }) },
      tool: { transform: async fn => fn({ add: tool => tools.set(tool.name, tool) }) } });
    const tool = tools.get('yan_media_generate_image');
    const gif = 'R0lGODlhAQABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQAEgAAACwAAAAAAQABAAAIBAABBAQAIfkEARIAAQAsAAAAAAEAAQCBAAD/AAAAAAAAAAAACAQAAQQEADs=';
    const sent = [];
    t.mock.method(globalThis, 'fetch', async (url, request) => {
      assert.equal(url, 'https://weason.cn/v1/images/generations');
      sent.push(JSON.parse(request.body));
      return jsonResponse({ data: [{ b64_json: gif }] });
    });
    for (const count of [undefined, 8, 12]) {
      const frames = count === undefined ? {} : { frame_count: count, frame_duration_ms: 180 };
      const prompt = 'Hatsune Miku waving, seamless loop';
      const input = tool.input.parse({ prompt, aspect_ratio: '1:1', output_format: 'gif', ...frames });
      const result = JSON.parse((await tool.execute(input, { sessionID: 'fixture', signal: new AbortController().signal })).content);
      assert.equal(result.meta.outputFormat, 'gif');
      assert.deepEqual(await fs.readFile(result.meta.filePath), Buffer.from(gif, 'base64'));
      assert.deepEqual(sent.at(-1), { model: image.modelId, prompt, n: 1, output_format: 'gif', size: 'auto', ...frames });
    }
    assert.equal(sent.length, 3);
  });
}

test('Blank can edit its previous generated image and uploaded attachments with another workspace registered', async t => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-blank-edit-'));
  const dataDir = path.join(root, 'YanData');
  const workspace = path.join(root, 'other-workspace');
  const blankDirectory = path.join(root, 'blank');
  const uploads = path.join(dataDir, 'uploads');
  await Promise.all([uploads, workspace, blankDirectory].map(dir => fs.mkdir(dir, { recursive: true })));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const registry = path.join(dataDir, 'registry.json');
  await fs.writeFile(registry, JSON.stringify({ entries: [{ runId: 'other-run', workspace }] }));
  const runtime = { access: { workspace: '', accessMode: 'request', allowFileRead: true },
    image: { baseUrl: 'https://fixture.invalid/v1', providerId: 'openai', modelId: 'gpt-image-2.6', apiKey: 'fixture' } };
  for (const [key, value] of Object.entries({ YAN_MEDIA_DATA_DIR: dataDir, YAN_MEDIA_WORKSPACE_REGISTRY: registry,
    YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify(runtime)).toString('base64') })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const tools = new Map();
  const permissions = [];
  const { installMedia } = await import('../lib/kernel-v2/plugin/media.js');
  await installMedia({ location: { directory: blankDirectory }, session: { get: async () => ({ permissions }) },
    tool: { transform: async fn => fn({ add: tool => tools.set(tool.name, tool) }) } });
  const tool = tools.get('yan_media_generate_image');
  const execute = async input => JSON.parse((await tool.execute(tool.input.parse(input),
    { sessionID: 'blank', signal: new AbortController().signal })).content);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    requests.push({ url, body });
    return jsonResponse({ data: [{ b64_json: PNG_HEADER_BASE64 }] });
  });

  const original = await execute({ prompt: 'Q版鲸鱼娘', title: '大肥鱼的搞怪图' });
  assert.equal(path.basename(original.meta.filePath), '大肥鱼的搞怪图.png');
  const png = await fs.readFile(original.meta.filePath);
  const attachment = path.join(uploads, '标注.png');
  await fs.writeFile(attachment, png);
  for (const source of [{ reference_paths: [original.meta.filePath] }, { source_path: attachment }]) {
    const result = await execute({ prompt: '给鲸鱼娘加上大铁盆', resolution: '2K', ...source });
    assert.equal(result.message, '图片已基于参考图片完成修改');
    assert.equal(result.meta.edited, true);
    const { url, body } = requests.at(-1);
    assert.equal(url, 'https://fixture.invalid/v1/images/edits');
    assert.equal(body.get('size'), '2048x2048');
    assert.deepEqual(Buffer.from(await body.get('image').arrayBuffer()), png);
  }
  const external = path.join(workspace, 'private.png');
  await fs.writeFile(external, png);
  const callWithReference = file => execute({ prompt: '改图', reference_paths: [file] });
  await assert.rejects(() => callWithReference(external), /工作区/);
  await assert.rejects(() => callWithReference(registry), /工作区/);
  const redirect = path.join(uploads, 'redirect');
  await fs.symlink(workspace, redirect, 'junction');
  await assert.rejects(() => callWithReference(path.join(redirect, 'private.png')), /媒体资产路径无效|工作区/);
  permissions.push({ action: 'read', effect: 'deny' });
  await assert.rejects(() => callWithReference(original.meta.filePath), /未授权读取/);
  assert.equal(requests.length, 3, 'one generation and two edits reached the provider');
});

test('a capable endpoint receives the requested GIF controls only, with automatic sheet size', async () => {
  for (const frameCount of [undefined, 12, 8]) {
    const calls = [];
    await generateImage({ baseUrl: 'https://weason.cn/v1', model: 'gpt-image-2.6-sunburst-official',
      imageEndpoints: { generations: 'https://fixture.invalid/images' }, providerId: 'openai',
      apiKey: 'fixture', prompt: 'fixture', aspectRatio: '16:9', outputFormat: 'gif', frameCount,
      fetchImpl: async (url, request) => {
        assert.equal(url, 'https://fixture.invalid/images');
        calls.push(JSON.parse(request.body)); return jsonResponse({ data: [{ b64_json: GIF_HEADER_BASE64 }] });
      } });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].size, 'auto');
    assert.equal(calls[0].frame_count, frameCount);
    assert.equal(calls[0].frame_duration_ms, undefined);
  }
});

for (const adapterKind of ['openai', 'gptl']) {
  test(`Yan ${adapterKind} multipart edits retain reference order, resolution and PNG format without GIF fields`, async () => {
    const source = Buffer.from(PNG_HEADER_BASE64, 'base64');
    const result = await generateImage({ model: 'gpt-image-2.6-sunburst-official', baseUrl: 'https://weason.cn/v1',
      providerId: 'relay', providerOptions: { adapterKind }, apiKey: 'fixture', prompt: 'fixture', resolution: '2K', outputFormat: 'png',
      sourceImage: { buffer: source, name: 'first.png' }, references: [{ name: 'second.png', data: PNG_HEADER_BASE64 }],
      fetchImpl: async (url, { body }) => {
        assert.equal(url, 'https://weason.cn/v1/images/edits');
        assert.deepEqual(body.getAll('image[]').map(file => file.name), ['first.png', 'second.png']);
        assert.equal(body.get('size'), '2048x2048'); assert.equal(body.get('output_format'), 'png');
        assert.equal(body.has('frame_count'), false);
        return jsonResponse({ data: [{ b64_json: PNG_HEADER_BASE64 }] });
      } });
    assert.equal(result.backend, 'yan-provider');
    assert.equal(result.edited, true);
  });
}

test('generateImage rejects GIF combined with a reference image', async () => {
  await assert.rejects(
    () => generateImage({
      baseUrl: 'https://example.test/v1',
      apiKey: 'test-key',
      providerId: 'conn-weason-image',
      providerOptions: { adapterKind: 'openai' },
      model: 'gpt-image-2.6',
      prompt: 'animate this',
      outputFormat: 'gif',
      sourceImage: { buffer: Buffer.from(PNG_HEADER_BASE64, 'base64') },
      fetchImpl: async () => jsonResponse({ data: [{ b64_json: GIF_HEADER_BASE64 }] })
    }),
    /只支持新图生成/
  );
});

test('GPTL GIF capability uses the image protocol while preserving model and strategy restrictions', () => {
  const image = { providerId: 'relay', providerOptions: { adapterKind: 'gptl' }, modelId: 'gpt-image-2.6-sunburst-official', strategy: 'images' };
  assert.equal(supportsGif(image), true);
  assert.equal(supportsGif({ providerId: 'gptl', model: image.modelId }), true);
  assert.equal(supportsGif({ ...image, strategy: 'responses' }), false);
  assert.equal(supportsGif({ ...image, modelId: 'dall-e-3' }), false);
  assert.equal(supportsGif({ ...image, providerOptions: { adapterKind: 'qwen' } }), false);
  const { createMediaRuntime } = require('../lib/media-tools-runtime');
  const runtime = createMediaRuntime({ YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify({ image })).toString('base64') });
  const tool = runtime.toolDefinitions().find(tool => tool.name === 'generate_image');
  assert.match(tool.description, /animated GIF/);
  assert.doesNotMatch(tool.description, /still output only/);
  assert.deepEqual(tool.inputSchema.properties.output_format.enum, ['png', 'gif']);
  assert.ok(tool.inputSchema.properties.frame_count);
  assert.ok(tool.inputSchema.properties.frame_duration_ms);
});
