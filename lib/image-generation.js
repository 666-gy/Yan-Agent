'use strict';
const { requestMediaWithOptionalParameters } = require('./media-request-parameters');

const {
  isAgnesImageGenerationModel,
  isGptImageGenerationModel,
  isGrokImageGenerationModel
} = require('./model-capabilities');

const MAX_GENERATED_IMAGE_BYTES = 25 * 1024 * 1024;
const DEFAULT_IMAGE_GENERATION_TIMEOUT_MS = 5 * 60 * 1000;
const IMAGE_ASPECT_RATIOS = Object.freeze(['auto', '1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16', '21:9']);
const OPENAI_IMAGE_SIZES = Object.freeze({
  auto: 'auto',
  '1:1': '1024x1024',
  '4:3': '1536x1024',
  '3:4': '1024x1536',
  '3:2': '1536x1024',
  '2:3': '1024x1536',
  '16:9': '1536x1024',
  '9:16': '1024x1536',
  '21:9': '1536x1024'
});
const FLEXIBLE_IMAGE_SIZES = Object.freeze({
  auto: '1024x1024',
  '1:1': '1024x1024',
  '4:3': '1152x864',
  '3:4': '864x1152',
  '3:2': '1152x768',
  '2:3': '768x1152',
  '16:9': '1344x768',
  '9:16': '768x1344',
  '21:9': '1344x576'
});
const DOUBAO_IMAGE_SIZES = Object.freeze({
  auto: '1024x1024',
  '1:1': '1024x1024',
  '4:3': '1152x864',
  '3:4': '864x1152',
  '3:2': '1248x832',
  '2:3': '832x1248',
  '16:9': '1440x810',
  '9:16': '810x1440',
  '21:9': '1512x648'
});
const GLM_IMAGE_SIZES = Object.freeze({
  auto: '1280x1280',
  '1:1': '1280x1280',
  '4:3': '1472x1088',
  '3:4': '1088x1472',
  '3:2': '1568x1056',
  '2:3': '1056x1568',
  '16:9': '1728x960',
  '9:16': '960x1728',
  '21:9': '1728x960'
});
const GLM_COGVIEW_IMAGE_SIZES = Object.freeze({
  auto: '1024x1024',
  '1:1': '1024x1024',
  '4:3': '1152x864',
  '3:4': '864x1152',
  '3:2': '1152x768',
  '2:3': '768x1152',
  '16:9': '1344x768',
  '9:16': '768x1344',
  '21:9': '1344x576'
});
const SILICONFLOW_QWEN_IMAGE_SIZES = Object.freeze({
  auto: '1328x1328',
  '1:1': '1328x1328',
  '4:3': '1472x1140',
  '3:4': '1140x1472',
  '3:2': '1584x1056',
  '2:3': '1056x1584',
  '16:9': '1664x928',
  '9:16': '928x1664',
  '21:9': '1664x928'
});
// SenseNova accepts a fixed set of sizes instead of the usual OpenAI values.
// Match by model name because custom connections commonly use the `openai`
// adapter preset even when the upstream model is SenseNova.
const SENSENOVA_IMAGE_SIZES = Object.freeze({
  auto: '2048x2048',
  '1:1': '2048x2048',
  '4:3': '2368x1760',
  '3:4': '1760x2368',
  '3:2': '2496x1664',
  '2:3': '1664x2496',
  '16:9': '2752x1536',
  '9:16': '1536x2752',
  '21:9': '3072x1376'
});
const AI8_IMAGE_ENDPOINTS = Object.freeze({
  generations: 'https://ai8.my/v1/images/generations',
  edits: 'https://ai8.my/v1/images/edits'
});

function readApiError(payload, fallback) {
  return String(
    payload?.error?.message
    || payload?.base_resp?.status_msg
    || payload?.data?.base_resp?.status_msg
    || payload?.message
    || fallback
    || '图片生成失败'
  ).slice(0, 500);
}

function readMiniMaxPayloadError(payload) {
  const code = payload?.base_resp?.status_code ?? payload?.data?.base_resp?.status_code;
  if (code === undefined || code === null || String(code) === '' || Number(code) === 0) return '';
  return readApiError(payload, `MiniMax 图片接口返回错误码 ${code}`);
}

function parseGeneratedImagePayload(payload, strategy) {
  if (strategy === 'responses') {
    const call = (payload?.output || []).find(item => item?.type === 'image_generation_call' && item.result);
    if (call?.result) return { base64: call.result, mimeType: 'image/png', revisedPrompt: '' };
  }

  const item = Array.isArray(payload?.data) ? payload.data[0] : null;
  if (item?.b64_json) {
    return {
      base64: item.b64_json,
      mimeType: item.mime_type || item.mimeType || 'image/png',
      revisedPrompt: item.revised_prompt || ''
    };
  }
  if (item?.url) {
    return { url: item.url, mimeType: item.mime_type || item.mimeType || '', revisedPrompt: item.revised_prompt || '' };
  }

  const candidates = [
    Array.isArray(payload?.images) ? payload.images[0] : null,
    Array.isArray(payload?.data?.images) ? payload.data.images[0] : null,
    Array.isArray(payload?.data?.image_urls) ? payload.data.image_urls[0] : null,
    Array.isArray(payload?.data?.image_base64) ? payload.data.image_base64[0] : null,
    Array.isArray(payload?.output?.results) ? payload.output.results[0] : null,
    Array.isArray(payload?.output?.choices?.[0]?.message?.content)
      ? payload.output.choices[0].message.content.find(content => content?.image || content?.url)
      : null
  ].filter(Boolean);
  for (const candidate of candidates) {
    const value = typeof candidate === 'string'
      ? candidate
      : candidate.url || candidate.image || candidate.b64_json || candidate.base64 || '';
    if (!value) continue;
    if (/^https?:\/\//i.test(String(value))) {
      return { url: String(value), mimeType: candidate.mime_type || candidate.mimeType || '', revisedPrompt: '' };
    }
    if (String(value).startsWith('data:')) {
      const comma = String(value).indexOf(',');
      const header = comma >= 0 ? String(value).slice(5, comma) : '';
      const mimeType = header.split(';')[0] || 'image/png';
      return { base64: comma >= 0 ? String(value).slice(comma + 1) : '', mimeType, revisedPrompt: '' };
    }
    return { base64: String(value), mimeType: candidate.mime_type || candidate.mimeType || 'image/png', revisedPrompt: '' };
  }
  throw new Error('图片接口没有返回可用的图像数据');
}

function detectImageType(buffer, hintedMimeType = '') {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mimeType: 'image/png', extension: 'png' };
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mimeType: 'image/jpeg', extension: 'jpg' };
  }
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mimeType: 'image/webp', extension: 'webp' };
  }
  if (buffer.length >= 6 && /^GIF8[79]a$/.test(buffer.subarray(0, 6).toString('ascii'))) {
    return { mimeType: 'image/gif', extension: 'gif' };
  }
  if (hintedMimeType === 'image/jpeg') return { mimeType: 'image/jpeg', extension: 'jpg' };
  throw new Error('图片接口返回了无法识别的文件格式');
}

function imageSizeForAspectRatio(aspectRatio) {
  return OPENAI_IMAGE_SIZES[aspectRatio] || OPENAI_IMAGE_SIZES['1:1'];
}

function isSenseNovaImageModel(providerId, model = '') {
  return /sensenova|sense[-_ ]?nova/i.test(`${String(providerId || '')}/${String(model || '')}`);
}

function imageSizeForProvider(providerId, aspectRatio, model = '') {
  const provider = String(providerId || '').toLowerCase();
  const modelId = String(model || '').toLowerCase();
  if (isSenseNovaImageModel(providerId, model)) {
    return SENSENOVA_IMAGE_SIZES[aspectRatio] || SENSENOVA_IMAGE_SIZES['1:1'];
  }
  if (provider === 'stepfun') {
    const portrait = ['3:4', '2:3', '9:16'].includes(aspectRatio);
    const landscape = ['4:3', '3:2', '16:9', '21:9'].includes(aspectRatio);
    if (modelId === 'step-2x-large') {
      if (portrait) return '800x1280';
      if (landscape) return '1280x800';
      return '1024x1024';
    }
    // step-image-edit-2 defines size as height x width.
    if (portrait) return aspectRatio === '9:16' ? '1360x768' : '1184x896';
    if (landscape) return aspectRatio === '16:9' || aspectRatio === '21:9' ? '768x1360' : '896x1184';
    return '1024x1024';
  }
  if (provider === 'doubao') {
    return DOUBAO_IMAGE_SIZES[aspectRatio] || DOUBAO_IMAGE_SIZES['1:1'];
  }
  if (provider === 'glm' && modelId === 'glm-image') {
    return GLM_IMAGE_SIZES[aspectRatio] || GLM_IMAGE_SIZES['1:1'];
  }
  if (provider === 'glm' && modelId.includes('cogview')) {
    return GLM_COGVIEW_IMAGE_SIZES[aspectRatio] || GLM_COGVIEW_IMAGE_SIZES['1:1'];
  }
  if (provider === 'siliconflow' && modelId.includes('qwen-image')) {
    return SILICONFLOW_QWEN_IMAGE_SIZES[aspectRatio] || SILICONFLOW_QWEN_IMAGE_SIZES['1:1'];
  }
  if (['agnes', 'qwen', 'glm', 'stepfun', 'siliconflow'].includes(provider)) {
    return FLEXIBLE_IMAGE_SIZES[aspectRatio] || FLEXIBLE_IMAGE_SIZES['1:1'];
  }
  return imageSizeForAspectRatio(aspectRatio);
}

function imageAspectRatioForProvider(providerId, aspectRatio) {
  const value = aspectRatio === 'auto' ? '1:1' : aspectRatio;
  if (String(providerId || '').toLowerCase() === 'minimax') return value;
  return aspectRatio;
}

function imageAdapterKind(providerId, providerOptions) {
  const kind = String(providerOptions?.adapterKind || providerId || '').trim().toLowerCase();
  // GPTL selects the text transport; its image API still uses the OpenAI shape.
  // Share this normalization between tool capabilities and actual requests.
  return kind === 'gptl' ? 'openai' : kind;
}

function supportsGif({ providerId, providerOptions, model, modelId, strategy }) {
  const kind = imageAdapterKind(providerId, providerOptions);
  const name = model || modelId || '';
  return strategy !== 'responses' && ['openai', 'stepfun', 'agnes'].includes(kind) && /^gpt-image-/i.test(name);
}

function requestedImageSize(provider, aspect, model, resolution) {
  const standard = imageSizeForProvider(provider, aspect, model);
  if (!resolution) return standard;
  if (!['1K', '2K', '4K'].includes(resolution)) throw new Error('未知图片分辨率档位');
  const tier = Number(resolution.slice(0, -1)) * 1024;
  if (provider === 'stepfun' || isSenseNovaImageModel(provider, model) || /^(?:gpt-image-1|chatgpt-image|dall-e)/i.test(model)) {
    let size = standard === 'auto' ? '1024x1024' : standard;
    if (/^dall-e-2/i.test(model)) size = '1024x1024';
    if (/^dall-e-3/i.test(model)) size = size.replace('1536', '1792');
    const [width, height] = size.split('x').map(Number);
    if (Math.abs(Math.log2(Math.sqrt(width * height) / tier)) > 0.5) throw new Error('所选模型固定尺寸无法提供 ' + resolution);
    return size;
  }
  if (provider === 'grok') {
    if (resolution === '4K') throw new Error('Grok 支持 1K 或 2K');
    return standard;
  }
  if (provider === 'minimax' && resolution !== '1K' && model !== 'image-01') throw new Error('此 MiniMax 模型只支持 1K');
  const glmImage = /^glm-image/i.test(model);
  const limits = {
    openai: { grid: 16, ...(/^gpt-image-/i.test(model) && { maxEdge: 3840, maxPixels: 8294400 }) },
    glm: { grid: glmImage ? 32 : 16, minEdge: glmImage ? 1024 : 512, maxEdge: 2048, maxPixels: glmImage ? 2 ** 22 : 2 ** 21 },
    qwen: { grid: 16, maxPixels: 2048 ** 2 },
    minimax: { grid: 8, minEdge: 512, maxEdge: 2048 }
  }[provider];
  if (!limits) throw new Error('当前供应商协议不支持分辨率档位');
  const [a, b] = (aspect === 'auto' ? '1:1' : aspect).split(':').map(Number);
  const ratio = Math.sqrt(a / b), width = tier * ratio, height = tier / ratio;
  const upper = Math.min((limits.maxEdge ?? Infinity) / Math.max(width, height), Math.sqrt(limits.maxPixels ?? Infinity) / tier);
  const lower = (limits.minEdge ?? 0) / Math.min(width, height);
  const scale = Math.min(upper, Math.max(lower, 1));
  const round = upper <= 1 ? Math.floor : lower >= 1 ? Math.ceil : Math.round;
  const snap = edge => round(Number((edge * scale / limits.grid).toFixed(6))) * limits.grid;
  const w = snap(width), h = snap(height);
  if (provider !== 'openai' && (lower > upper || Math.abs(Math.log2(Math.sqrt(w * h) / tier)) > 0.5)) {
    throw new Error('该模型不能按此比例提供 ' + resolution);
  }
  return w + 'x' + h;
}

function providerRoot(baseUrl) {
  let root = String(baseUrl || '').trim();
  while (root.endsWith('/')) root = root.slice(0, -1);
  return root;
}

function dashscopeNativeRoot(baseUrl, workspaceId = '') {
  const parsed = new URL(providerRoot(baseUrl));
  const workspace = String(workspaceId || '').trim();
  if (workspace && parsed.hostname === 'dashscope.aliyuncs.com') {
    return `https://${workspace}.cn-beijing.maas.aliyuncs.com/api/v1`;
  }
  if (workspace && parsed.hostname === 'dashscope-intl.aliyuncs.com') {
    return `https://${workspace}.ap-southeast-1.maas.aliyuncs.com/api/v1`;
  }
  return `${parsed.origin}/api/v1`;
}

function resolveImageEndpoint({ baseUrl, providerId, strategy, model, isEdit = false, imageEndpoints = {}, providerOptions = {} }) {
  const root = providerRoot(baseUrl);
  const provider = String(providerId || '').toLowerCase();
  if (strategy === 'responses') return `${root}/responses`;
  const sharedImageEndpoint = ['agnes', 'qwen', 'minimax', 'doubao', 'siliconflow'].includes(provider);
  const custom = isEdit
    ? (imageEndpoints?.edits || (sharedImageEndpoint ? imageEndpoints?.generations : ''))
    : imageEndpoints?.generations;
  if (String(custom || '').trim()) return String(custom).trim();
  if (provider === 'agnes' && isAgnesImageGenerationModel(model)) {
    const generations = String(imageEndpoints?.generations || '').trim();
    return generations || `${root}/images/generations`;
  }
  const usesAi8Images = root === 'https://ai8.my/v1' && (
    (providerId === 'grok' && isGrokImageGenerationModel(model))
    || (providerId === 'openai' && isGptImageGenerationModel(model))
  );
  if (usesAi8Images) {
    return AI8_IMAGE_ENDPOINTS[isEdit ? 'edits' : 'generations'];
  }
  if (provider === 'qwen') return `${dashscopeNativeRoot(root, providerOptions.workspaceId)}/services/aigc/multimodal-generation/generation`;
  if (provider === 'minimax') return `${root}/image_generation`;
  if (provider === 'siliconflow' || (provider === 'doubao' && isEdit)) return `${root}/images/generations`;
  return `${root}/images/${isEdit ? 'edits' : 'generations'}`;
}

function normalizeImageNetworkError(error, { elapsedMs = 0, isEdit = false } = {}) {
  const causeCode = String(error?.cause?.code || error?.code || '').trim().toUpperCase();
  const message = String(error?.message || '');
  const isFetchFailure = /fetch failed/i.test(message)
    || ['UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND'].includes(causeCode);
  if (!isFetchFailure) return error;

  const action = isEdit ? '图片编辑' : '图片生成';
  const seconds = Math.max(1, Math.round(Number(elapsedMs) / 1000));
  let detail = '网络连接被中转站或上游服务中断';
  if (causeCode === 'ENOTFOUND') detail = '无法解析中转站地址';
  else if (causeCode === 'UND_ERR_HEADERS_TIMEOUT') detail = '等待中转站响应超时';
  else if (causeCode === 'UND_ERR_BODY_TIMEOUT') detail = '接收中转站响应超时';

  const likelyGatewayTimeout = seconds >= 150 && seconds <= 210;
  const diagnosis = likelyGatewayTimeout
    ? `请求在等待 ${seconds} 秒后断开，接近中转站常见的 180 秒上游超时`
    : `请求在等待 ${seconds} 秒后失败`;
  const normalized = new Error(`${action}失败：${detail}。${diagnosis}；为避免重复扣费，Yan Agent 未自动重试。`);
  normalized.code = likelyGatewayTimeout ? 'IMAGE_GENERATION_UPSTREAM_TIMEOUT' : 'IMAGE_GENERATION_NETWORK_ERROR';
  normalized.causeCode = causeCode || undefined;
  return normalized;
}

async function readJsonResponse(response, { providerId = '', model = '', size = '' } = {}) {
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    const status = Number(response.status) || 0;
    const details = [`HTTP ${status}: ${readApiError(payload, text)}`];
    if (size) details.push(`已发送尺寸 ${size}`);
    const error = new Error(details.join('；'));
    error.status = status;
    error.providerId = String(providerId || '');
    error.model = String(model || '');
    error.code = status === 400 || status === 422
      ? 'IMAGE_GENERATION_INVALID_REQUEST'
      : status === 401 || status === 403
        ? 'IMAGE_GENERATION_AUTH_ERROR'
        : status === 404
          ? 'IMAGE_GENERATION_ENDPOINT_NOT_FOUND'
          : `IMAGE_GENERATION_HTTP_${status}`;
    throw error;
  }
  return payload;
}

async function downloadGeneratedImage(url, fetchImpl, signal) {
  const parsed = new URL(String(url || ''));
  if (parsed.protocol !== 'https:') throw new Error('图片接口返回了不安全的下载地址');
  const response = await fetchImpl(parsed.href, { method: 'GET', signal });
  if (!response.ok) throw new Error(`下载生成图片失败：HTTP ${response.status}`);
  const contentLength = Number(response.headers?.get?.('content-length')) || 0;
  if (contentLength > MAX_GENERATED_IMAGE_BYTES) throw new Error('生成图片超过 25MB 限制');
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_GENERATED_IMAGE_BYTES) throw new Error('生成图片超过 25MB 限制');
  return { buffer, mimeType: response.headers?.get?.('content-type') || '' };
}

async function generateImage({
  baseUrl,
  apiKey,
  providerId,
  strategy,
  model,
  prompt,
  aspectRatio = '1:1',
  resolution,
  references = [],
  outputFormat = '',
  frameCount,
  frameDurationMs,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_IMAGE_GENERATION_TIMEOUT_MS,
  signal,
  sourceImage,
  strictParameters = false,
  imageEndpoints,
  providerOptions = {}
}) {
  if (!String(apiKey || '').trim()) throw new Error('请先配置 API Key');
  if (!String(model || '').trim()) throw new Error('生图请求缺少模型');
  if (!String(prompt || '').trim()) throw new Error('生图提示词不能为空');
  if (!IMAGE_ASPECT_RATIOS.includes(aspectRatio)) throw new Error('不支持的图片比例');
  if (typeof fetchImpl !== 'function') throw new Error('当前运行环境不支持网络请求');
  const requestedFormat = String(outputFormat || '').trim().toLowerCase();
  if (requestedFormat && !['png', 'gif'].includes(requestedFormat)) throw new Error('不支持的图片输出格式');
  const gifRequested = requestedFormat === 'gif';
  const gifFrameCount = frameCount === undefined || frameCount === null || frameCount === ''
    ? null
    : Number(frameCount);
  const gifFrameDurationMs = frameDurationMs === undefined || frameDurationMs === null || frameDurationMs === ''
    ? null
    : Number(frameDurationMs);
  if (gifRequested) {
    if (gifFrameCount != null && (!Number.isInteger(gifFrameCount) || gifFrameCount < 2 || gifFrameCount > 64)) {
      throw new Error('GIF 帧数必须是 2 到 64 之间的整数');
    }
    if (gifFrameDurationMs != null && (!Number.isInteger(gifFrameDurationMs) || gifFrameDurationMs < 20 || gifFrameDurationMs > 2000)) {
      throw new Error('GIF 每帧时长必须是 20 到 2000 毫秒之间的整数');
    }
  } else if (gifFrameCount != null || gifFrameDurationMs != null) throw new Error('帧参数只适用于 GIF');
  // User-defined connections carry an explicit adapter preset; request shape
  // branches on it instead of the synthetic connection provider id.
  providerId = imageAdapterKind(providerId, providerOptions);
  if (!Array.isArray(references) || references.length + Number(Boolean(sourceImage)) > 8) throw new Error('一次最多使用 8 张输入图');
  const inputs = [...(sourceImage ? [sourceImage] : []), ...references].map(item => {
    const buffer = item?.buffer ? Buffer.from(item.buffer) : Buffer.from(item?.data || '', 'base64');
    if (!buffer.length || buffer.length > 20 * 1024 * 1024) throw new Error('输入图片须为 1 字节至 20MB');
    return { buffer, ...detectImageType(buffer, item.mimeType || item.mime), name: item.name };
  });
  const startedAt = Date.now();

  const controller = new AbortController();
  const externalSignal = signal && typeof signal.addEventListener === 'function' ? signal : null;
  let abortKind = null;
  const abortRequest = (kind) => {
    if (abortKind) return;
    abortKind = kind;
    controller.abort();
  };
  const onExternalAbort = () => abortRequest('cancelled');
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => abortRequest('timeout'), timeoutMs);
  try {
    const provider = String(providerId || '').toLowerCase();
    const isResponses = strategy === 'responses';
    const isGptImageModel = /^gpt-image-/i.test(String(model || ''));
    const isAgnesImageModel = String(providerId || '').toLowerCase() === 'agnes'
      && isAgnesImageGenerationModel(model);
    const isAgnesImage21 = isAgnesImageModel && /^agnes-image-2\.1-/i.test(String(model || ''));
    if (gifRequested && !supportsGif({ providerId, model, strategy })) {
      throw new Error('当前图片协议无法发送原生 GIF 参数。');
    }
    if (gifRequested && resolution) throw new Error('GIF 使用自动拼版尺寸，请省略 resolution');
    const providerImageSize = requestedImageSize(provider, aspectRatio, model, resolution);
    const requestSize = isAgnesImage21
      ? '1K'
      : provider === 'qwen'
        ? providerImageSize.replace('x', '*')
        : ['grok', 'minimax'].includes(provider)
          ? ''
          : providerImageSize;
    const isEdit = inputs.length > 0;
    if (gifRequested && isEdit) {
      throw new Error('GIF 动图只支持新图生成，不支持基于参考图编辑；请改用不带 source_path / source_asset_id 的生成请求');
    }
    if (inputs.length > 1 && !isResponses && !['openai', 'grok', 'qwen'].includes(provider)) throw new Error('该图片协议只支持一张参考图');
    if (isEdit && !isResponses && !isAgnesImageModel && !['openai', 'stepfun', 'qwen', 'minimax', 'grok', 'glm', 'siliconflow', 'doubao'].includes(provider)) {
      throw new Error('该协议不支持传递参考图');
    }
    if (isEdit && provider === 'glm') {
      throw new Error('GLM 当前图片适配器不支持参考图编辑');
    }
    const usesMultipart = !isResponses && isEdit && ['openai', 'stepfun'].includes(provider);
    const endpoint = resolveImageEndpoint({ baseUrl, providerId, strategy, model, isEdit, imageEndpoints, providerOptions });
    const promptText = String(prompt).trim();
    const dataUrls = inputs.map(input => `data:${input.mimeType};base64,${input.buffer.toString('base64')}`);
    const [sourceDataUrl] = dataUrls;
    let body = isResponses
      ? {
          model,
          input: isEdit
            ? [{
                role: 'user',
                content: [
                  { type: 'input_text', text: promptText },
                  ...dataUrls.map(image_url => ({ type: 'input_image', image_url }))
                ]
              }]
            : promptText,
          tools: [{
            type: 'image_generation',
            size: resolution || isSenseNovaImageModel(providerId, model)
              ? providerImageSize
              : imageSizeForAspectRatio(aspectRatio),
            ...(isEdit ? { action: 'edit' } : {})
          }]
        }
      : isAgnesImageModel
        ? {
            model,
            prompt: promptText,
            ...(isAgnesImage21
              ? { size: '1K', ratio: aspectRatio === 'auto' ? '1:1' : aspectRatio }
              : { size: providerImageSize }),
            extra_body: {
              ...(isEdit
                ? { image: [sourceDataUrl] }
                : {}),
              response_format: 'b64_json'
            }
          }
        : provider === 'qwen'
          ? {
              model,
              input: {
                messages: [{
                  role: 'user',
                  content: [
                    ...dataUrls.map(image => ({ image })),
                    { text: promptText }
                  ]
                }]
              },
              parameters: {
                size: providerImageSize.replace('x', '*'),
                n: 1,
                prompt_extend: true,
                watermark: false
              }
            }
          : provider === 'grok'
            ? {
                model,
                prompt: promptText,
                n: 1,
                aspect_ratio: aspectRatio,
                resolution: (resolution || '1K').toLowerCase(),
                ...(inputs.length > 1 ? { images: dataUrls.map(url => ({ url, type: 'image_url' })) }
                  : isEdit ? { image: { url: sourceDataUrl } } : {})
              }
            : provider === 'minimax'
              ? {
                  model,
                  prompt: promptText,
                  ...(resolution && resolution !== '1K' ? { width: Number(providerImageSize.split('x')[0]), height: Number(providerImageSize.split('x')[1]) }
                    : { aspect_ratio: imageAspectRatioForProvider(provider, aspectRatio) }),
                  response_format: 'url',
                  n: 1,
                  ...(isEdit
                    ? { subject_reference: [{ type: 'character', image_file: sourceDataUrl }] }
                    : {})
                }
              : provider === 'siliconflow'
                ? {
                    model,
                    prompt: promptText,
                    ...(!String(model || '').toLowerCase().includes('qwen-image-edit')
                      ? {
                          image_size: providerImageSize,
                          batch_size: 1
                        }
                      : {}),
                    num_inference_steps: 20,
                    guidance_scale: 7.5,
                    ...(isEdit ? { image: sourceDataUrl } : {})
                  }
                : provider === 'glm'
                  ? {
                      model,
                      prompt: promptText,
                      size: providerImageSize
                    }
                  : provider === 'doubao'
                    ? {
                        model,
                        prompt: promptText,
                        size: providerImageSize,
                        response_format: 'b64_json',
                        watermark: false,
                        ...(isEdit ? { image: sourceDataUrl } : {})
                      }
                    : {
                        model,
                        prompt: promptText,
                        n: 1,
                        ...(!isGptImageModel ? { response_format: 'b64_json' } : {}),
                        ...(gifRequested
                          ? {
                              output_format: 'gif',
                              ...(gifFrameCount != null && { frame_count: gifFrameCount }),
                              ...(gifFrameDurationMs != null && { frame_duration_ms: gifFrameDurationMs }),
                              size: 'auto'
                            }
                          : { size: providerImageSize, ...(requestedFormat === 'png' && isGptImageModel && { output_format: 'png' }) })
                      };

    if (usesMultipart) {
      if (typeof FormData !== 'function' || typeof Blob !== 'function') {
        throw new Error('当前运行环境不支持图片编辑请求');
      }
      const form = new FormData();
      form.append('model', String(model));
      form.append('prompt', promptText);
      form.append('n', '1');
      if (!isGptImageModel) form.append('response_format', 'b64_json');
      form.append('size', providerImageSize);
      if (requestedFormat === 'png' && isGptImageModel) form.append('output_format', 'png');
      for (const input of inputs) form.append(inputs.length === 1 ? 'image' : 'image[]',
        new Blob([input.buffer], { type: input.mimeType }), input.name || 'input.' + input.extension);
      body = form;
    }

    let response;
    const payload = await requestMediaWithOptionalParameters(body,
      strictParameters || gifRequested || resolution ? [] : ['n', 'size', 'response_format', 'aspect_ratio', 'resolution', 'batch_size',
        'num_inference_steps', 'guidance_scale', 'watermark', 'ratio',
        'extra_body.response_format', 'parameters.size', 'parameters.n',
        'parameters.prompt_extend', 'parameters.watermark', 'tools.0.size'], async requestBody => {
        response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${String(apiKey).trim()}`,
            ...(provider === 'qwen' && providerOptions.workspaceId && { 'X-DashScope-WorkSpace': providerOptions.workspaceId }),
            ...(provider === 'qwen' && providerOptions.workspaceId
              ? { 'X-DashScope-WorkSpace': String(providerOptions.workspaceId) }
              : {}),
            ...(usesMultipart ? {} : { 'Content-Type': 'application/json' })
          },
          body: usesMultipart ? requestBody : JSON.stringify(requestBody),
          signal: controller.signal
        });
        const hasSize = usesMultipart ? requestBody.has('size')
          : requestBody.size || requestBody.parameters?.size || requestBody.tools?.[0]?.size;
        return readJsonResponse(response, { providerId, model, size: hasSize ? (gifRequested ? 'auto' : requestSize) : '' });
      });
    const providerRequestId = String(
      payload?.request_id
      || payload?.requestId
      || response.headers?.get?.('x-request-id')
      || response.headers?.get?.('x-dashscope-request-id')
      || ''
    ).trim();
    if (provider === 'minimax') {
      const payloadError = readMiniMaxPayloadError(payload);
      if (payloadError) throw new Error(payloadError);
    }
    const parsed = parseGeneratedImagePayload(payload, strategy);
    let buffer;
    let hintedMimeType = parsed.mimeType;
    if (parsed.base64) {
      buffer = Buffer.from(String(parsed.base64), 'base64');
    } else {
      const downloaded = await downloadGeneratedImage(parsed.url, fetchImpl, controller.signal);
      buffer = downloaded.buffer;
      hintedMimeType = downloaded.mimeType || hintedMimeType;
    }
    if (!buffer.length) throw new Error('图片接口返回了空文件');
    if (buffer.length > MAX_GENERATED_IMAGE_BYTES) throw new Error('生成图片超过 25MB 限制');
    const type = detectImageType(buffer, hintedMimeType);
    if (gifRequested && type.extension !== 'gif') {
      throw new Error('已请求 GIF 动图，但生图接口返回的是静态图片：中转站可能没有透传 output_format=gif，或不支持该模型的 GIF 输出');
    }
    if (requestedFormat === 'png' && type.extension !== 'png') throw new Error('所选模型未按请求输出 PNG');
    return {
      ...type,
      buffer,
      revisedPrompt: parsed.revisedPrompt || '',
      edited: isEdit,
      backend: 'yan-provider',
      outputFormat: type.extension,
      frameCount: gifRequested ? gifFrameCount : null,
      frameDurationMs: gifRequested ? gifFrameDurationMs : null,
      providerRequestId,
      providerUsage: payload?.usage && typeof payload.usage === 'object'
        ? {
            imageCount: Number(payload.usage.image_count) || 0,
            size: String(payload.usage.size || '')
          }
        : null
    };
  } catch (error) {
    if (abortKind === 'cancelled') {
      const cancelled = new Error('图片生成已由用户中止');
      cancelled.code = 'IMAGE_GENERATION_CANCELLED';
      throw cancelled;
    }
    if (abortKind === 'timeout') {
      const suffix = '请求可能已被供应商接收，请先核对生成记录，避免重复提交。';
      const timedOut = new Error(`图片生成等待超过 ${Math.ceil(timeoutMs / 60000)} 分钟。${suffix}`);
      timedOut.code = 'IMAGE_GENERATION_TIMEOUT';
      throw timedOut;
    }
    throw normalizeImageNetworkError(error, { elapsedMs: Date.now() - startedAt, isEdit: inputs.length > 0 });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

module.exports = {
  DEFAULT_IMAGE_GENERATION_TIMEOUT_MS,
  AI8_IMAGE_ENDPOINTS,
  IMAGE_ASPECT_RATIOS,
  MAX_GENERATED_IMAGE_BYTES,
  detectImageType,
  generateImage,
  imageSizeForAspectRatio,
  imageSizeForProvider,
  isSenseNovaImageModel,
  normalizeImageNetworkError,
  parseGeneratedImagePayload,
  resolveImageEndpoint,
  supportsGif
};
