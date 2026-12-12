'use strict';

const fs = require('fs');
const path = require('path');

// This is a runtime input, never a member of the persistent/public Yan config.
const PROVIDER_ID = 'magpie-runtime';
const SUPPLIER_ID = 'magpie';
const MAX_BYTES = 2 * 1024 * 1024;
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
function invalid() { throw new Error('Magpie 配置无效，请重新连接或删除 magpie.json 后重试。'); }
function text(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && value === value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}
function tokens(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 10000000 ? value : undefined;
}
function modelEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !text(entry.id, 512)) return null;
  const efforts = Array.isArray(entry.efforts)
    ? [...new Set(entry.efforts.filter(value => EFFORTS.includes(value)))] : [];
  const capabilities = {
    imageInput: entry.images === true,
    vision: entry.images === true,
    reasoning: efforts.some(value => value !== 'none'),
    reasoningEffortLevels: efforts,
    ...(tokens(entry.context) ? { contextWindow: tokens(entry.context) } : {}),
    ...(tokens(entry.output) ? { maxOutputTokens: tokens(entry.output) } : {})
  };
  return {
    id: entry.id,
    name: text(entry.name, 512) ? entry.name : entry.id,
    modelType: 'text',
    providerId: PROVIDER_ID,
    providerName: 'Magpie',
    supplierId: SUPPLIER_ID,
    supplierName: 'Magpie',
    source: 'magpie',
    capabilities,
    ...(tokens(entry.context) ? { contextWindow: tokens(entry.context) } : {}),
    ...(tokens(entry.output) ? { maxOutputTokens: tokens(entry.output) } : {})
  };
}
function readMagpieConfig(dataDir, preferredModelId = '') {
  let raw;
  try {
    const file = path.join(dataDir, 'magpie.json');
    if (fs.statSync(file).size > MAX_BYTES) invalid();
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    invalid();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  // Magpie restores absent fields by removing them; an empty object is off.
  if (!Object.keys(raw).length || raw.enabled === false) return null;
  if (raw.version !== 1 || raw.enabled !== true || raw.apiFormat !== 'openai'
    || !text(raw.model, 512) || !text(raw.apiKey, 8192) || !text(raw.baseUrl, 2048)
    || !Array.isArray(raw.models) || raw.models.length > 10000) invalid();
  let url;
  try { url = new URL(raw.baseUrl); } catch { invalid(); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) invalid();
  const catalog = [];
  const seen = new Set();
  for (const entry of raw.models) {
    const model = modelEntry(entry);
    if (!model || seen.has(model.id)) continue;
    seen.add(model.id);
    catalog.push(model);
  }
  const defaultModel = catalog.find(entry => entry.id === raw.model);
  if (!defaultModel) invalid();
  const preferred = typeof preferredModelId === 'string' ? preferredModelId.trim() : '';
  const selected = (preferred && catalog.find(entry => entry.id === preferred)) || defaultModel;
  return {
    selection: {
      providerId: PROVIDER_ID,
      supplierId: SUPPLIER_ID,
      modelId: selected.id,
      modelType: 'text',
      name: selected.name,
      capabilities: selected.capabilities
    },
    models: catalog,
    defaultModelId: raw.model,
    preferredModelId: selected.id === preferred ? preferred : '',
    connection: { baseUrl: url.href.replace(/\/$/, ''), apiKey: raw.apiKey },
    contextWindow: selected.contextWindow,
    apiFormat: 'openai'
  };
}

// Public, credential-free projection used by the model pickers and settings.
function magpieStatus(dataDir, preferredModelId = '') {
  let snapshot;
  try {
    snapshot = readMagpieConfig(dataDir, preferredModelId);
  } catch (error) {
    return { active: false, error: String(error?.message || error) };
  }
  if (!snapshot) return { active: false };
  return {
    active: true,
    providerId: PROVIDER_ID,
    providerName: 'Magpie',
    supplierId: SUPPLIER_ID,
    supplierName: 'Magpie',
    selected: { ...snapshot.selection, configName: 'Magpie' },
    models: snapshot.models,
    defaultModelId: snapshot.defaultModelId
  };
}

module.exports = { readMagpieConfig, magpieStatus, PROVIDER_ID, SUPPLIER_ID };
