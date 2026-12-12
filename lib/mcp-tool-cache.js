'use strict';

// Tool metadata for user-installed MCP servers, kept outside config.json so
// caching it never changes the kernel config signature or restarts a run.
const fs = require('fs');
const path = require('path');

const CACHE_FILE = 'mcp-tool-cache.json';

function cachePath(dataDir) {
  return path.join(String(dataDir || ''), CACHE_FILE);
}

function normalize(tools = []) {
  return (Array.isArray(tools) ? tools : []).map(tool => ({
    name: String(tool?.name || '').trim(),
    description: String(tool?.description || '').trim()
  })).filter(tool => tool.name);
}

function read(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(cachePath(dataDir), 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function get(dataDir, id) {
  return normalize(read(dataDir)[id] || []);
}

function write(dataDir, id, tools) {
  if (!id) return [];
  const cache = read(dataDir);
  cache[id] = normalize(tools);
  try {
    fs.mkdirSync(path.dirname(cachePath(dataDir)), { recursive: true });
    fs.writeFileSync(cachePath(dataDir), `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.warn('[mcp-tool-cache] 写入失败：', error?.message || error);
  }
  return cache[id];
}

function remove(dataDir, id) {
  const cache = read(dataDir);
  if (!Object.prototype.hasOwnProperty.call(cache, id)) return;
  delete cache[id];
  try {
    fs.writeFileSync(cachePath(dataDir), `${JSON.stringify(cache, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.warn('[mcp-tool-cache] 清理失败：', error?.message || error);
  }
}

module.exports = { CACHE_FILE, cachePath, get, write, remove };
