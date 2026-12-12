'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { generateImage } = require('../lib/image-generation');
const { generateVideo } = require('../lib/kernel-v2/media-generation');
const { createMediaRuntime } = require('../lib/media-tools-runtime');

test('Yan handles image edits and GIF settings directly while OC executes videos once', { timeout: 90000 }, async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB', 'base64');
  const gif = Buffer.from('GIF89a fixture');
  const clip = Buffer.from('video fixture');
  const posts = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') {
      const json = req.headers['content-type']?.includes('application/json') ? JSON.parse(raw) : null;
      posts.push({ url: req.url, raw, json, auth: req.headers.authorization });
      if (req.url === '/v1/images/generations' || req.url === '/v1/images/edits') {
        const bytes = json?.output_format === 'gif' ? gif : png;
        return res.end(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }));
      }
      if (req.url === '/v1/contents/generations/tasks') return res.end(JSON.stringify({ id: 'upstream-one' }));
      if (req.url === '/api/v1/services/aigc/multimodal-generation/generation') {
        assert.equal(req.headers['x-dashscope-workspace'], 'fixture-workspace');
        return res.end(JSON.stringify({ request_id: 'qwen-fixture', output: { choices: [
          { message: { content: [{ image: 'data:image/png;base64,' + png.toString('base64') }] } }
        ] } }));
      }
    }
    if (req.url === '/v1/contents/generations/tasks/upstream-one') {
      return res.end(JSON.stringify({ id: 'upstream-one', status: 'succeeded', content: { video_url: base + '/clip' } }));
    }
    if (req.url === '/v1/clip') { res.setHeader('content-type', 'video/mp4'); return res.end(clip); }
    if (req.url === '/v1/image') { res.setHeader('content-type', 'image/png'); return res.end(png); }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-native-media-test-'));
  const common = { dataDir, baseUrl: base, apiKey: 'fixture-key', prompt: 'fixture', aspectRatio: '16:9' };
  try {
    const image = { ...common, providerId: 'conn-custom', providerOptions: { adapterKind: 'openai' }, model: 'gpt-image-2.6' };
    const edited = await generateImage({ ...image, sourceImage: { buffer: png, mimeType: 'image/png', name: 'source.png' } });
    assert.deepEqual(edited.buffer, png);
    assert.equal(posts[0].url, '/v1/images/edits');
    assert.ok(posts[0].raw.includes(png));
    for (const value of ['gpt-image-2.6', 'fixture', 'size']) assert.ok(posts[0].raw.includes(value));
    const animated = await generateImage({ ...image, outputFormat: 'gif', frameCount: 4, frameDurationMs: 125 });
    assert.deepEqual(animated.buffer, gif);
    assert.equal(posts[1].json.frame_count, 4);
    assert.equal(posts[1].json.frame_duration_ms, 125);
    assert.equal(posts[1].json.output_format, 'gif');
    const runtime = createMediaRuntime({ YAN_MEDIA_DATA_DIR: dataDir,
      YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify({ access: { allowFileRead: true, workspace: dataDir },
        video: { ...common, providerId: 'doubao', modelId: 'seedance-fixture' } })).toString('base64') });
    await fs.writeFile(path.join(dataDir, 'start.png'), png);
    const video = await runtime.execute('generate_video', { prompt: common.prompt, aspect_ratio: '9:16',
      resolution: '1080p', duration_seconds: 10, seed: 0, negative_prompt: 'blur', start_path: 'start.png', sound: false });
    assert.deepEqual(await fs.readFile(video.meta.filePath), clip);
    assert.equal(posts.length, 3);
    assert.ok(posts.every(item => item.auth === 'Bearer fixture-key'));
    assert.deepEqual(posts[2].json, { model: 'seedance-fixture', content: [{ type: 'text', text: 'fixture' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + png.toString('base64') }, role: 'first_frame' }],
      duration: 10, ratio: '9:16', resolution: '1080p', seed: 0, negative_prompt: 'blur', watermark: false, generate_audio: false });
    const qwen = await generateImage({ ...common, providerId: 'qwen', model: 'qwen-image-fixture', resolution: '2K',
      providerOptions: { workspaceId: 'fixture-workspace' } });
    assert.deepEqual(qwen.buffer, png);
    assert.equal(qwen.backend, 'yan-provider');
    assert.equal(qwen.providerRequestId, 'qwen-fixture');
    assert.match(posts[3].json.parameters.size, /^\d+\*\d+$/);
    assert.equal(posts[3].json.parameters.watermark, false);
    assert.equal(posts[3].json.parameters.prompt_extend, true);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('compatibility protocols preserve explicit fields or reject before billable work', async () => {
  const common = { baseUrl: 'https://fixture.invalid/v1', apiKey: 'local', prompt: 'clip', model: 'agnes-video-v2',
    providerId: 'agnes', durationSeconds: 5, resolution: '720p', seed: 0, negativePrompt: 'blur' };
  const calls = [];
  const fetchImpl = async (_url, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json({ error: { message: 'seed is not a supported request parameter' } }, { status: 400 });
  };
  await assert.rejects(generateVideo({ ...common, fetchImpl }), /seed/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].seed, 0);
  assert.equal(calls[0].negative_prompt, 'blur');
  assert.equal(calls[0].num_frames, 121);
  await assert.rejects(generateVideo({ ...common, fetchImpl, sound: false }), /声音/);
  await assert.rejects(generateVideo({ ...common, fetchImpl, providerId: 'openai' }), /随机种子/);
  assert.equal(calls.length, 1);
});

test('vendor routes send the selected model, credential and size to the configured endpoint', { timeout: 90000 }, async () => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'fixture rejection' } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  const cases = [
    [generateImage, 'glm', 'glm-image', '/v1/images/generations', 'size', undefined],
    [generateImage, 'stepfun', 'step-2x-large', '/v1/images/generations', 'size', '1280x800'],
    [generateImage, 'minimax', 'image-01', '/v1/image_generation', 'aspect_ratio', '16:9'],
    [generateImage, 'grok', 'grok-imagine-image', '/v1/images/generations', 'resolution', '1k'],
    [generateVideo, 'grok', 'grok-imagine-video', '/v1/videos/generations', 'resolution', '720p'],
    [generateVideo, 'minimax', 'MiniMax-H3', '/v2/video_generation', 'resolution', '768P']
  ];
  try {
    for (const [generate, providerId, model, url, field, expected] of cases) {
      const count = requests.length;
      await assert.rejects(generate({ baseUrl, apiKey: 'audit-key', prompt: 'audit', providerId, model, aspectRatio: '16:9' }));
      assert.equal(requests.length, count + 1, providerId + '/' + model);
      const request = requests.at(-1);
      assert.equal(request.url, url);
      assert.equal(request.auth, 'Bearer audit-key');
      assert.equal(request.body.model, model);
      if (expected) assert.equal(request.body[field], expected);
      else assert.match(request.body[field], /^\d+x\d+$/);
    }
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});
