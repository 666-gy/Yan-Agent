'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { OpenCodeV2Sidecar } = require('./sidecar');
const video = require('../video-generation');

const providerID = 'yan-media';
const maxVideoBytes = 512 * 1024 * 1024;
const nativeProcesses = new Set();
process.once('exit', () => {
  for (const sidecar of nativeProcesses) sidecar.killNow();
});

function adapter(options) {
  return String(options.providerOptions?.adapterKind || options.providerId || '').toLowerCase();
}

function mediaConfig(options, route) {
  const ref = { providerID, id: options.model };
  const modelPackage = '@opencode/ai/providers/' + route.provider + '/videos';
  const model = { type: 'video', package: modelPackage, disabled: false, ...(route.body && { body: route.body }) };
  const config = {
    providers: { [providerID]: { package: modelPackage,
      settings: { apiKey: options.apiKey, baseURL: route.baseUrl || options.baseUrl },
      ...(route.headers && { headers: route.headers }),
      models: { [options.model]: model } } },
    automations: false, compaction: { background: false }
  };
  return { ref, config };
}

async function withMediaKernel(options, route, operation) {
  const { ref, config } = mediaConfig(options, route);
  const timer = AbortSignal.timeout(video.DEFAULT_VIDEO_GENERATION_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timer]) : timer;
  signal.throwIfAborted();
  const privateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yan-oc-media-'));
  const sidecar = new OpenCodeV2Sidecar({ appRoot: options.appRoot || path.resolve(__dirname, '../..'), dataDir: privateDir });
  nativeProcesses.add(sidecar);
  try {
    await sidecar.start(config);
    // The HTTP listener becomes ready before the config provider publishes its catalog.
    // Only inspect the catalog during startup. Never retry a billable create request here.
    const deadline = Date.now() + 15000;
    for (;;) {
      signal.throwIfAborted();
      const models = await sidecar.client.model.list({ types: ['video'], location: {
        directory: path.join(sidecar.paths.config, 'opencode')
      } }, { signal });
      if (models.data.some(item => item.providerID === ref.providerID && item.id === ref.id)) break;
      if (Date.now() >= deadline) throw new Error('OpenCode 未加载所选媒体模型：' + options.model);
      await delay(100, undefined, { signal });
    }
    // Generation resolves the base-config location independently of model.list.
    // ModelNotFoundError is emitted by OC before contacting the provider.
    for (;;) {
      try { return await operation(sidecar.client.experimental, ref, signal, sidecar, config); }
      catch (error) {
        if (error.name !== 'ModelNotFoundError' || Date.now() >= deadline) throw error;
        await delay(150, undefined, { signal });
      }
    }
  } catch (error) {
    if (signal.aborted) {
      const cancelled = options.signal?.aborted;
      throw Object.assign(new Error('视频' + (cancelled ? '生成已由用户中止' : '生成等待超时')), {
        code: 'VIDEO_GENERATION_' + (cancelled ? 'CANCELLED' : 'TIMEOUT')
      });
    }
    throw error;
  } finally {
    await sidecar.close();
    nativeProcesses.delete(sidecar);
    await fs.rm(privateDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
  }
}

function validateOptions(options) {
  if (!String(options.prompt || '').trim()) throw new Error('媒体生成缺少提示词');
  if (!String(options.model || '').trim()) throw new Error('媒体生成缺少模型');
  if (!String(options.apiKey || '').trim()) throw new Error('请先配置媒体模型 API Key');
  if (!options.baseUrl) throw new Error('媒体生成缺少供应商地址');
}

function videoRoute(options) {
  const kind = adapter(options);
  const provider = { doubao: 'volcengine', grok: 'xai', minimax: 'minimax' }[kind];
  if (!provider) return;
  if (kind === 'minimax' && !/^minimax-h3$/i.test(options.model)) return;
  if (kind === 'minimax' && options.sound != null) throw new Error('MiniMax H3 原生协议没有独立声音开关');
  if (options.providerOptions?.videoGenerationUrl) {
    const expected = video.resolveProviderVideoRequest({ ...options, providerId: kind, durationSeconds: options.durationSeconds ?? 5,
      aspectRatio: options.aspectRatio || '16:9', resolution: options.resolution || '720p' }).createUrl;
    if (options.providerOptions.videoGenerationUrl !== expected) return;
  }
  const body = {};
  if (options.seed !== undefined && options.seed !== null && options.seed !== '') body.seed = Number(options.seed);
  if (options.negativePrompt) body.negative_prompt = options.negativePrompt;
  if (kind === 'doubao') body.watermark = false;
  if (kind === 'minimax') body.aigc_watermark = false;
  return { provider, body };
}

async function generateVideo(options) {
  validateOptions(options);
  const aspect = options.aspectRatio || '16:9', resolution = options.resolution || '720p';
  const duration = Number(options.durationSeconds ?? 5);
  if (![...video.VIDEO_ASPECT_RATIOS, 'auto'].includes(aspect) || ![...video.VIDEO_RESOLUTIONS, '4k'].includes(resolution)
      || !Number.isSafeInteger(duration) || duration <= 0) throw new Error('不支持的视频比例、分辨率或时长');
  if (String(options.negativePrompt || '').length > 2000) throw new Error('反向提示词不能超过 2000 字符');
  if (options.seed != null && options.seed !== '' && (!/^\d+$/.test(String(options.seed)) || Number(options.seed) > 2147483647)) {
    throw new Error('随机种子必须是 0 到 2147483647 之间的整数');
  }
  const route = videoRoute(options);
  if (!route) {
    if (options.start || options.end || options.references?.length || options.sound != null) {
      throw new Error('当前视频协议无法传递首尾帧、参考素材或声音开关');
    }
    const result = await video.generateVideo({ ...options, strictParameters: true });
    return { ...result, backend: 'yan-provider' };
  }
  return withMediaKernel(options, route, async (client, model, signal, sidecar, config) => {
    const kind = adapter(options);
    const seconds = duration;
    const requestedResolution = kind === 'minimax' ? ({ '1080p': '2K', '720p': '768P' }[resolution] || resolution) : resolution;
    const requestedAspect = kind === 'minimax' ? ({ '3:2': '4:3', '2:3': '3:4' }[aspect] || aspect) : aspect;
    let job = await client.generate.video.create({ model, prompt: options.prompt, aspect: requestedAspect,
      resolution: requestedResolution, duration: seconds,
      ...(options.start && { start: options.start }), ...(options.end && { end: options.end }),
      ...(options.references?.length && { references: options.references }),
      ...(options.sound != null && { sound: options.sound }) }, { signal });
    let recovered = false;
    while (job.status === 'running') {
      await delay(1000, undefined, { signal });
      try {
        job = await sidecar.client.experimental.generate.video.get({ id: job.id }, { signal });
      } catch (error) {
        signal.throwIfAborted();
        if (sidecar.status().ok || recovered) throw error;
        recovered = true;
        await sidecar.start(config);
      }
    }
    if (job.status !== 'completed') throw new Error(job.error || 'OpenCode 视频生成失败');
    const [blob] = job.blobs;
    if (job.blobs.length !== 1 || !blob.bytes || blob.bytes > maxVideoBytes) throw new Error('视频数量或大小超出 Yan 资产限制');
    const directory = path.join(options.dataDir, 'generated-videos');
    await fs.mkdir(directory, { recursive: true });
    const extension = blob.mime === 'video/webm' ? 'webm' : blob.mime === 'video/quicktime' ? 'mov' : 'mp4';
    const localPath = path.join(directory, crypto.randomBytes(16).toString('hex') + '.' + extension);
    const response = await sidecar.fetchGeneratedBlob(blob.id, signal);
    if (!response.ok || !response.body) throw new Error('读取生成视频失败：HTTP ' + response.status);
    let size = 0;
    const counter = new Transform({ transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > blob.bytes) callback(new Error('视频超过声明的大小'));
      else callback(null, chunk);
    } });
    try {
      await pipeline(Readable.fromWeb(response.body), counter, createWriteStream(localPath, { flags: 'wx' }), { signal });
      if (size !== blob.bytes) throw new Error('视频下载不完整');
    } catch (error) { await fs.rm(localPath, { force: true }); throw error; }
    return { videoId: job.id, taskId: job.id, backend: 'opencode', model: options.model, providerId: kind, localPath,
      url: pathToFileURL(localPath).href, mimeType: blob.mime, size: blob.bytes,
      resolution: requestedResolution, aspectRatio: requestedAspect, seconds };
  });
}

module.exports = { generateVideo };
