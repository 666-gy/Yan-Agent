'use strict';
function createMediaRuntime(env = process.env) {

const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');

// Keep native tool registration independent from optional media runtimes.
// Image/video/vision modules are loaded only when their corresponding tool is
// actually called; dependencies are loaded only when a tool executes.
let mediaDependencies;
function getMediaDependencies() {
  return mediaDependencies ||= {
    detectImageType: require('./image-generation').detectImageType,
    generateImage: require('./image-generation').generateImage,
    generateVideo: require('./kernel-v2/media-generation').generateVideo,
    ...require('./vision-relay')
  };
}

const runtime = readRuntime();
const dataDir = path.resolve(String(env.YAN_MEDIA_DATA_DIR || process.cwd()));
const imageDir = path.join(dataDir, 'generated-images');
const videoDir = path.join(dataDir, 'generated-videos');
const manifestDir = path.join(dataDir, 'generated-media');
const imageFiles = require('./generated-image-files');
const mediaInputDirs = [imageDir, videoDir, path.join(dataDir, 'uploads')];

let manifestWriteQueue = Promise.resolve();
const MAX_INPUT_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_MEDIA_FILE_BYTES = 512 * 1024 * 1024;

function readRuntime() {
  try {
    const encoded = String(env.YAN_MEDIA_RUNTIME || '');
    return encoded ? JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) : {};
  } catch {
    return {};
  }
}

function isAssetId(value) {
  const id = String(value || '');
  if (id.length !== 32) return false;
  for (const character of id) {
    const code = character.charCodeAt(0);
    const digit = code >= 48 && code <= 57;
    const lowerHex = code >= 97 && code <= 102;
    if (!digit && !lowerHex) return false;
  }
  return true;
}

function assertInsideDataDir(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  const root = `${dataDir}${path.sep}`;
  if (!resolved.startsWith(root)) throw new Error('媒体资产路径无效');
  return resolved;
}

async function resolveDataFilePath(filePath) {
  const lexical = assertInsideDataDir(filePath);
  const resolved = await fsp.realpath(lexical);
  const resolvedDataDir = await fsp.realpath(dataDir).catch(() => dataDir);
  if (!isInsideDirectory(resolvedDataDir, resolved)) throw new Error('媒体资产路径无效');
  return resolved;
}

function isInsideDirectory(rootPath, filePath) {
  const root = path.resolve(String(rootPath || ''));
  const target = path.resolve(String(filePath || ''));
  const relative = path.relative(root, target);
  return relative === ''
    || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

// The native runtime environment is config-stable on purpose (per-run values would restart the
// kernel); active-run workspaces arrive through the registry file instead.
function readRegistryEntries() {
  const registryPath = env.YAN_MEDIA_WORKSPACE_REGISTRY;
  if (!registryPath) return [];
  try {
    const data = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    return entries.map(entry => ({
      runId: String(entry?.runId || '').trim(),
      workspace: String(entry?.workspace || '').trim()
    })).filter(entry => entry.workspace);
  } catch {
    return [];
  }
}

async function resolveLocalImagePath(value, requestedWorkspace = '') {
  const raw = String(value || '').trim();
  if (!raw) throw new Error('请提供图片路径或 generated_image_id');
  // Blank runs have a kernel directory but no registered user workspace.
  // Paths returned by Yan's media stores can be resolved independently.
  if (path.isAbsolute(raw)) {
    const store = mediaInputDirs.find(dir => isInsideDirectory(dir, raw));
    if (store) {
      const resolved = await fsp.realpath(raw);
      const realDataDir = await fsp.realpath(dataDir);
      const expectedStore = path.join(realDataDir, path.relative(dataDir, store));
      if (!isInsideDirectory(expectedStore, resolved)) throw new Error('媒体资产路径无效');
      return resolved;
    }
  }
  const access = runtime.access || {};
  const registryEntries = readRegistryEntries();
  const requested = String(requestedWorkspace || '').trim();
  if (requested && registryEntries.length && !registryEntries.some(entry => (
    path.resolve(entry.workspace) === path.resolve(requested)
  ))) {
    throw new Error('指定工作区不是当前 Yan 任务的工作区');
  }
  if (!requested && !access.workspace && registryEntries.length > 1) {
    throw new Error('当前有多个并发工作区，请在 read_image 中明确传入 workspace');
  }
  const workspaces = [...new Set([
    requested,
    String(access.workspace || '').trim(),
    ...registryEntries.map(entry => entry.workspace)
  ].filter(Boolean))];
  const primary = workspaces[0] || '';
  const candidate = path.resolve(path.isAbsolute(raw) ? raw : path.join(primary || process.cwd(), raw));
  const resolved = await fsp.realpath(candidate);
  const resolvedDataDir = await fsp.realpath(dataDir).catch(() => dataDir);
  if (isInsideDirectory(resolvedDataDir, resolved)) return resolved;
  if (String(access.accessMode || '') !== 'full') {
    if (!workspaces.length) throw new Error('当前未选择工作区；请传入 Yan 已生成图片的 generated_image_id，或先选择工作区');
    const scopedWorkspaces = requested || String(access.workspace || '').trim()
      ? [requested || String(access.workspace || '').trim()]
      : workspaces;
    let insideAny = false;
    for (const workspace of scopedWorkspaces) {
      const resolvedWorkspace = await fsp.realpath(workspace).catch(() => path.resolve(workspace));
      if (isInsideDirectory(resolvedWorkspace, resolved)) {
        insideAny = true;
        break;
      }
    }
    if (!insideAny) throw new Error('图片不在当前工作区内，无法读取');
  }
  return resolved;
}

async function resolveImageInput(input = {}) {
  const generatedImageId = String(input.generated_image_id || '').trim().toLowerCase();
  if (generatedImageId) {
    const manifest = await readManifest(generatedImageId, 'image');
    if (!manifest.filePath || !fs.existsSync(manifest.filePath)) throw new Error('历史图片文件已经失效');
    return {
      filePath: manifest.filePath,
      name: manifest.name || path.basename(manifest.filePath),
      source: 'generated',
      generatedImageId
    };
  }
  const filePath = await resolveLocalImagePath(input.path, input.workspace);
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) throw new Error('指定路径不是图片文件');
  if (stat.size > MAX_INPUT_IMAGE_BYTES) throw new Error('输入图片不能超过 20MB');
  const file = await fsp.open(filePath, 'r');
  const header = Buffer.alloc(12);
  try { await file.read(header, 0, header.length, 0); }
  finally { await file.close(); }
  const type = getMediaDependencies().detectImageType(header);
  return { filePath, name: path.basename(filePath), mimeType: type.mimeType, source: 'local', generatedImageId: null };
}

async function readImage(input, signal) {
  const config = runtime.vision || {};
  if (runtime.access?.allowNetwork === false) throw new Error('当前已关闭网络权限，无法使用视觉中继');
  if (runtime.access?.allowFileRead === false) throw new Error('当前已关闭文件读取权限');
  const attempts = Array.isArray(config.models) ? config.models : [];
  if (!attempts.length) throw new Error('通用读图工具需要先在“设置 → 多模态链路”启用视觉中继模型');
  const image = await resolveImageInput(input);
  const prompt = String(input.prompt || '').trim() || '请准确描述图片中的可见内容、文字、界面元素、布局和空间关系。';
  let lastError = null;
  for (const [index, model] of attempts.entries()) {
    const modelId = String(model.modelId || '').trim();
    const baseUrl = String(model.baseUrl || config.baseUrl || '').trim();
    const apiKey = String(model.apiKey || config.apiKey || '').trim();
    if (!modelId || !baseUrl || !apiKey) continue;
    try {
      const result = await getMediaDependencies().describeImages({
        baseUrl,
        apiKey,
        modelId,
        attachments: [{ path: image.filePath, name: image.name, mimeType: image.mimeType }],
        userPrompt: prompt,
        maxTokens: 3000,
        signal
      });
      return {
        ok: true,
        message: '已读取图片',
        report: result.text,
        meta: {
          source: image.source,
          generatedImageId: image.generatedImageId,
          observerProvider: model.providerId || config.providerId || 'agnes',
          observerModel: modelId,
          fallback: index > 0,
          imageCount: result.imageCount,
          usage: result.usage || {}
        }
      };
    } catch (error) {
      lastError = error;
      if (getMediaDependencies().isRecoverableVisionRelayError(error) && attempts[index + 1]) continue;
      break;
    }
  }
  throw lastError || new Error('视觉中继未返回读图结果');
}

async function ensureStores() {
  await Promise.all([
    fsp.mkdir(imageDir, { recursive: true }),
    fsp.mkdir(videoDir, { recursive: true }),
    fsp.mkdir(manifestDir, { recursive: true })
  ]);
}

async function writeManifest(manifest) {
  manifestWriteQueue = manifestWriteQueue.catch(() => {}).then(async () => {
    await ensureStores();
    const target = path.join(manifestDir, `${manifest.assetId}.json`);
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
    try {
      await fsp.writeFile(temporary, JSON.stringify(manifest, null, 2), 'utf8');
      await fsp.rename(temporary, target);
    } finally {
      await fsp.rm(temporary, { force: true }).catch(() => {});
    }
  });
  return manifestWriteQueue;
}

async function readManifest(assetId, expectedType = '') {
  const id = String(assetId || '').trim().toLowerCase();
  if (!isAssetId(id)) throw new Error('历史媒体资产 ID 无效');
  let manifest;
  try {
    manifest = JSON.parse(await fsp.readFile(path.join(manifestDir, `${id}.json`), 'utf8'));
  } catch {
    if (expectedType === 'image') {
      const filePath = imageFiles.findImage(imageDir, id);
      if (filePath) {
        const stat = await fsp.stat(filePath);
        manifest = {
          assetId: id,
          type: 'image',
          filePath,
          name: path.basename(filePath),
          createdAt: stat.mtimeMs,
          prompt: ''
        };
      }
    }
    if (!manifest) throw new Error('历史媒体资产不存在或已经失效');
  }
  if (manifest.assetId !== id || (expectedType && manifest.type !== expectedType)) {
    throw new Error(`历史资产不是可用的${expectedType === 'image' ? '图片' : '视频'}`);
  }
  if (manifest.filePath) manifest.filePath = await resolveDataFilePath(manifest.filePath);
  return manifest;
}

function normalizePrompt(value) {
  const prompt = String(value || '').trim();
  if (!prompt) throw new Error('生成提示词不能为空');
  if (prompt.length > 4000) throw new Error('生成提示词不能超过 4000 个字符');
  return prompt;
}

async function readGenerationReferences(paths, workspace, imagesOnly) {
  if (!paths?.length) return [];
  if (!Array.isArray(paths) || paths.some(entry => typeof entry !== 'string' || !entry.trim())) {
    throw new Error('参考素材必须是有效的文件路径列表');
  }
  if (runtime.access?.allowFileRead === false) throw new Error('读取媒体参考文件的权限已关闭');
  const mediaTypes = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac' };
  const files = [];
  for (const entry of paths) {
    const file = await resolveLocalImagePath(entry, workspace);
    const stat = await fsp.stat(file);
    const limit = imagesOnly ? MAX_INPUT_IMAGE_BYTES : 100 * 1024 * 1024;
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('参考素材为空或超过大小限制');
    const extension = path.extname(file).toLowerCase();
    if (!['.png', '.jpeg', '.jpg', '.gif', '.webp'].includes(extension) && (imagesOnly || !mediaTypes[extension])) {
      throw new Error('不支持的媒体参考文件格式');
    }
    const buffer = await fsp.readFile(file);
    const mediaType = !imagesOnly && mediaTypes[path.extname(file).toLowerCase()];
    const mime = mediaType || getMediaDependencies().detectImageType(buffer).mimeType;
    files.push({ data: buffer.toString('base64'), mime, name: path.basename(file) });
  }
  return files;
}

async function generateImageAsset(input, signal) {
  const config = runtime.image;
  if (!config) throw new Error('当前没有选择可用的生图模型');
  if (runtime.access?.allowNetwork === false) throw new Error('当前已关闭网络权限，无法使用图片模型');
  const prompt = normalizePrompt(input.prompt);
  const sourceAssetId = String(input.source_asset_id || '').trim().toLowerCase();
  const sourcePath = String(input.source_path || '').trim();
  const referencePaths = input.reference_paths || [];
  if (!Array.isArray(referencePaths) || referencePaths.length + Number(Boolean(sourceAssetId || sourcePath)) > 8) {
    throw new Error('一次最多使用 8 张输入图');
  }
  if (sourceAssetId && sourcePath) throw new Error('source_asset_id 与 source_path 只能提供一个');
  if ((sourceAssetId || sourcePath) && runtime.access?.allowFileRead === false) throw new Error('当前已关闭文件读取权限');
  let sourceImage = null;
  let sourceManifest = null;
  if (sourceAssetId || sourcePath) {
    if (sourceAssetId) sourceManifest = await readManifest(sourceAssetId, 'image');
    const image = await resolveImageInput({ generated_image_id: sourceAssetId, path: sourcePath, workspace: input.workspace });
    const stat = await fsp.stat(image.filePath);
    if (!stat.isFile() || stat.size > MAX_INPUT_IMAGE_BYTES) throw new Error('输入必须为不超过 20MB 的图片文件');
    const buffer = await fsp.readFile(image.filePath);
    const type = getMediaDependencies().detectImageType(buffer);
    sourceImage = { buffer, mimeType: type.mimeType, name: image.name };
  }
  const result = await getMediaDependencies().generateImage({
    strictParameters: true,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    providerId: config.providerId,
    strategy: config.strategy,
    model: config.modelId,
    imageEndpoints: config.imageEndpoints || {},
    providerOptions: config.providerOptions || {},
    prompt,
    aspectRatio: String(input.aspect_ratio || sourceManifest?.aspectRatio || '1:1'),
    outputFormat: input.output_format,
    resolution: input.resolution,
    references: await readGenerationReferences(referencePaths, input.workspace, true),
    frameCount: input.frame_count,
    frameDurationMs: input.frame_duration_ms,
    sourceImage,
    signal
  });
  await ensureStores();
  const assetId = crypto.randomBytes(16).toString('hex');
  const extension = String(result.extension || 'png').toLowerCase();
  const name = imageFiles.imageName(input.title, prompt, extension);
  const filePath = await imageFiles.writeImage(imageDir, assetId, name, result.buffer);
  const manifest = {
    assetId,
    type: 'image',
    filePath,
    backend: result.backend,
    name,
    size: result.buffer.length,
    mimeType: result.mimeType,
    createdAt: Date.now(),
    providerId: config.providerId,
    model: config.modelId,
    prompt,
    aspectRatio: String(input.aspect_ratio || sourceManifest?.aspectRatio || '1:1'),
    outputFormat: result.outputFormat || 'png',
    frameCount: result.frameCount ?? null,
    frameDurationMs: result.frameDurationMs ?? null,
    sourceAssetId: sourceAssetId || '',
    sourcePath: sourcePath || '',
    edited: result.edited === true
  };
  try { await writeManifest(manifest); }
  catch (error) {
    await fsp.unlink(filePath);
    await fsp.rmdir(path.dirname(filePath));
    throw error;
  }
  return {
    ok: true,
    message: result.outputFormat === 'gif'
      ? 'GIF 动图已生成'
      : (result.edited ? '图片已基于参考图片完成修改' : '图片已生成'),
    meta: {
      mediaType: 'image',
      backend: result.backend,
      generatedImageId: assetId,
      name,
      filePath,
      providerId: config.providerId,
      model: config.modelId,
      sourceAssetId: sourceAssetId || null,
      sourcePath: sourcePath || null,
      aspectRatio: manifest.aspectRatio,
      outputFormat: manifest.outputFormat,
      frameCount: manifest.frameCount,
      frameDurationMs: manifest.frameDurationMs,
      edited: result.edited === true,
      readBackRequired: false
    }
  };
}

function videoExtension(contentType) {
  const normalized = String(contentType || '').toLowerCase();
  if (normalized.includes('webm')) return 'webm';
  if (normalized.includes('quicktime')) return 'mov';
  return 'mp4';
}

async function persistVideo(url, assetId, signal, headers = {}) {
  const parsed = new URL(String(url || ''));
  if (parsed.protocol !== 'https:') return null;
  const response = await fetch(parsed.href, { signal, headers });
  if (!response.ok || !response.body) return null;
  const declaredSize = Number(response.headers.get('content-length')) || 0;
  if (declaredSize > MAX_MEDIA_FILE_BYTES) return null;
  const extension = videoExtension(response.headers.get('content-type'));
  const filePath = path.join(videoDir, `${assetId}.${extension}`);
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
      if (bytes > MAX_MEDIA_FILE_BYTES) {
        const error = new Error('生成视频超过 512MB 限制');
        error.code = 'MEDIA_SIZE_LIMIT';
        callback(error);
        return;
      }
      callback(null, chunk);
    }
  });
  try {
    await pipeline(Readable.fromWeb(response.body), limiter, fs.createWriteStream(filePath), { signal });
    const stat = await fsp.stat(filePath);
    if (stat.size > MAX_MEDIA_FILE_BYTES) throw new Error('生成视频超过 512MB 限制');
    return {
      filePath,
      name: `generated_${Date.now()}_${assetId.slice(0, 6)}.${extension}`,
      size: stat.size,
      mimeType: extension === 'webm' ? 'video/webm' : (extension === 'mov' ? 'video/quicktime' : 'video/mp4')
    };
  } catch (error) {
    await fsp.rm(filePath, { force: true }).catch(() => {});
    throw error;
  }
}

async function generateVideoAsset(input, signal) {
  const config = runtime.video;
  if (!config) throw new Error('当前没有选择可用的生视频模型');
  if (runtime.access?.allowNetwork === false) throw new Error('当前已关闭网络权限，无法使用视频模型');
  const requestedPrompt = normalizePrompt(input.prompt);
  const sourceAssetId = String(input.source_asset_id || '').trim().toLowerCase();
  const sourceManifest = sourceAssetId ? await readManifest(sourceAssetId, 'video') : null;
  const aspectRatio = String(input.aspect_ratio || sourceManifest?.aspectRatio || '16:9');
  const durationSeconds = Number(input.duration_seconds ?? sourceManifest?.durationSeconds ?? 5);
  const resolution = String(input.resolution || sourceManifest?.resolution || '720p');
  const negativePrompt = String(input.negative_prompt ?? sourceManifest?.negativePrompt ?? '');
  const seed = input.seed ?? sourceManifest?.seed;
  const prompt = sourceManifest
    ? [
        'Create a revised version of the previous generated video.',
        `Previous generation brief: ${String(sourceManifest.prompt || '').trim()}`,
        `Requested revision: ${requestedPrompt}`,
        'Preserve every unspecified subject, scene, style, composition, and motion detail from the previous brief.'
      ].join('\n')
    : requestedPrompt;
  const result = await getMediaDependencies().generateVideo({
    dataDir,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
    providerId: config.providerId,
    providerOptions: config.providerOptions || {},
    model: config.modelId,
    prompt: prompt.slice(0, 4000),
    aspectRatio,
    durationSeconds,
    resolution,
    start: input.start_path ? (await readGenerationReferences([input.start_path], input.workspace, true))[0] : undefined,
    end: input.end_path ? (await readGenerationReferences([input.end_path], input.workspace, true))[0] : undefined,
    references: await readGenerationReferences(input.reference_paths, input.workspace, false),
    sound: input.sound,
    negativePrompt,
    seed,
    signal
  });
  await ensureStores();
  const assetId = crypto.randomBytes(16).toString('hex');
  let stored = null;
  if (result.localPath) {
    stored = { filePath: result.localPath, name: path.basename(result.localPath), size: result.size, mimeType: result.mimeType };
  } else {
    try { stored = await persistVideo(result.url, assetId, signal, result.downloadHeaders || {}); } catch {}
  }
  const manifest = {
    assetId,
    type: 'video',
    backend: result.backend,
    filePath: stored?.filePath || '',
    name: stored?.name || `generated_${Date.now()}_${assetId.slice(0, 6)}.mp4`,
    size: stored?.size || 0,
    mimeType: stored?.mimeType || 'video/mp4',
    createdAt: Date.now(),
    providerId: config.providerId,
    model: config.modelId,
    prompt: requestedPrompt,
    effectivePrompt: prompt.slice(0, 4000),
    url: result.url,
    aspectRatio: result.aspectRatio || aspectRatio,
    durationSeconds: result.seconds || durationSeconds,
    resolution,
    effectiveResolution: result.resolution || resolution,
    negativePrompt,
    seed,
    sourceAssetId: sourceAssetId || '',
    revisionMode: sourceManifest ? 'contextual-regeneration' : 'new'
  };
  await writeManifest(manifest);
  return {
    ok: true,
    message: sourceManifest ? '视频已继承上一版设定完成修改' : '视频已生成',
    meta: {
      mediaType: 'video',
      backend: result.backend,
      generatedVideoId: assetId,
      generatedVideoUrl: result.url,
      filePath: manifest.filePath || null,
      name: manifest.name,
      providerId: config.providerId,
      model: config.modelId,
      sourceAssetId: sourceAssetId || null,
      revisionMode: manifest.revisionMode,
      aspectRatio: manifest.aspectRatio,
      durationSeconds: manifest.durationSeconds,
      resolution: manifest.resolution
    }
  };
}

function toolDefinitions() {
  const tools = [];
  if (runtime.vision?.enabled !== false) {
    tools.push({
      name: 'read_image',
      description: 'Read visual facts from a local or prior Yan-generated image through the configured visual relay when the task actually depends on image contents. Use this for user-provided images, explicit visual analysis or verification, and later tasks with unknown visible details. Do not call it as a routine read-back after generate_image succeeds; generation success already proves completion. Revisions should pass generatedImageId directly to generate_image as source_asset_id. The result is a visual evidence report, not a claim that the primary model directly saw the image.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute path, or a path relative to the current Yan workspace.' },
          workspace: { type: 'string', description: 'Optional absolute workspace path. Required when multiple Yan tasks run concurrently.' },
          generated_image_id: { type: 'string', description: 'generatedImageId returned by a previous Yan image generation.' },
          prompt: { type: 'string', description: 'What visual facts should the configured relay inspect or verify.' }
        },
        additionalProperties: false
      }
    });
  }
  if (runtime.image) {
    const gif = require('./image-generation').supportsGif(runtime.image);
    const animation = gif
      ? 'For an animated GIF, call this tool once with output_format="gif" and describe the motion in the prompt. Omit resolution for automatic sheet sizing. Report a provider rejection with its actual error.'
      : 'This image protocol offers still output only.';
    tools.push({
      name: 'generate_image',
      description: 'Generate or edit an image with the configured secondary image model. Supply a short descriptive title for the saved file. Yan maps aspect_ratio to provider dimensions. ' + animation + ' For revisions, pass the earlier generatedImageId as source_asset_id. Summarize successful generation directly without a routine read_image call.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Complete image generation or editing brief.' },
          title: { type: 'string', description: 'Give each image a short descriptive filename in the user’s language, naming the subject and action (e.g. 大肥鱼端盆求 token). Omit the extension. For edits, describe the new version.' },
          aspect_ratio: { type: 'string', enum: ['auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9'] },
          resolution: { type: 'string', enum: ['1K', '2K', '4K'], description: 'Image resolution tier when the selected model supports it.' },
          reference_paths: { type: 'array', items: { type: 'string' }, maxItems: 8, description: 'Ordered local reference images, up to eight inputs including the edit source.' },
          output_format: { type: 'string', enum: gif ? ['png', 'gif'] : ['png'], description: 'Optional output format. GIF is generation-only on supported connections.' },
          ...(gif ? {
            frame_count: { type: 'integer', minimum: 2, maximum: 64, description: 'Optional GIF frame count. Omit for the provider default.' },
            frame_duration_ms: { type: 'integer', minimum: 20, maximum: 2000, description: 'Optional GIF frame delay in milliseconds.' }
          } : {}),
          source_asset_id: { type: 'string', description: 'Optional generatedImageId from a previous Yan media tool result. Mutually exclusive with source_path, and not supported for GIF output.' },
          source_path: { type: 'string', description: 'Local or uploaded image to edit, including a marked-up image from the Yan image editor. Use the supplied attachment path; no import or shell conversion is needed. Annotation arrows, circles and selection overlays are guidance to remove in the output unless the user asks otherwise. Mutually exclusive with source_asset_id.' },
          workspace: { type: 'string', description: 'Current task workspace for local image access, required when multiple workspaces are active.' }
        },
        required: ['prompt'],
        additionalProperties: false
      }
    });
  }
  if (runtime.video) {
    tools.push({
      name: 'generate_video',
      description: 'Generate a video with the configured secondary video model. For revisions of a video generated earlier in this Yan conversation, pass its generatedVideoId as source_asset_id so Yan can inherit the prior brief and settings without download or re-upload. After the tool returns, continue the same turn and summarize the result.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Complete new video brief or requested changes.' },
          aspect_ratio: { type: 'string', enum: ['auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9'] },
          duration_seconds: { type: 'integer', minimum: 1, description: 'Requested seconds; supported lengths depend on the model.' },
          resolution: { type: 'string', enum: ['480p', '720p', '1080p', '4k'] },
          start_path: { type: 'string', description: 'Local first-frame image.' },
          end_path: { type: 'string', description: 'Local last-frame image.' },
          reference_paths: { type: 'array', items: { type: 'string' }, description: 'Ordered local image, video or audio references.' },
          sound: { type: 'boolean', description: 'Generate sound if supported. Omit to use the model default.' },
          negative_prompt: { type: 'string' },
          seed: { type: 'integer', minimum: 0, maximum: 2147483647 },
          source_asset_id: { type: 'string', description: 'Optional generatedVideoId from a previous Yan media tool result.' }
        },
        required: ['prompt'],
        additionalProperties: false
      }
    });
  }
  return tools;
}

return { toolDefinitions, async execute(name, input, signal) {
 if (runtime.access?.allowNetwork === false) throw new Error('当前已关闭网络权限');
 if (!toolDefinitions().some(tool => tool.name === name)) throw new Error('媒体模型或视觉中继未配置：' + name);
 if (name === 'read_image') return readImage(input, signal);
 if (name === 'generate_image') return generateImageAsset(input, signal);
 if (name === 'generate_video') return generateVideoAsset(input, signal);
 throw new Error('未知媒体工具：' + name);
} };
}
module.exports = { createMediaRuntime };
