'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspectPackage } = require('./creation');
const { manifestSchema } = require('./manifest');
const { readLimited } = require('./native-download');

// Community install path: the user pastes a repository, the client fetches it,
// recomputes every hash locally and only then hands the staged copy to the
// verified installer. Remote metadata is never trusted as the source of truth.
const API = 'https://api.github.com';
const RAW = 'https://raw.githubusercontent.com';
const TIMEOUT_MS = 20000;
const MAX_FILES = 1000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
const EXCLUDED = new Set(['.git', 'node_modules', '__pycache__']);

function parseRepositoryInput(input) {
  if (typeof input !== 'string') throw new Error('请输入插件仓库地址');
  let value = input.trim();
  if (!value) throw new Error('请输入插件仓库地址');
  value = value.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/^github\.com\//i, '');
  value = value.replace(/\/+$/, '');
  const [target, ref = ''] = value.split(/[#@]/);
  if (value.split(/[#@]/).length > 2) throw new Error('无效的版本引用');
  const parts = target.replace(/\.git$/i, '').split('/');
  if (parts.length !== 2) throw new Error('仓库地址格式应为 owner/YanPlugin-xxx');
  const [owner, repo] = parts;
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner)) throw new Error(`无效的 GitHub 账号：${owner || '(空)'}`);
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(repo)) throw new Error(`无效的仓库名：${repo || '(空)'}`);
  if (ref && !/^[A-Za-z0-9._/-]{1,200}$/.test(ref)) throw new Error(`无效的版本引用：${ref}`);
  return { owner, repo, ref };
}

function safePath(value) {
  if (typeof value !== 'string' || !value || value.length > 240) throw new Error('插件包含无效的文件路径');
  if (/[\\:\x00]/.test(value) || value.startsWith('/')) throw new Error(`插件包含不安全的路径：${value}`);
  const segments = value.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') throw new Error(`插件包含不安全的路径：${value}`);
    if (EXCLUDED.has(segment)) throw new Error(`插件包含不应发布的目录：${segment}`);
    if (/[. ]$/.test(segment) || RESERVED.test(segment)) throw new Error(`插件包含不安全的文件名：${value}`);
  }
  return value;
}

async function readJson(fetcher, url, what) {
  let response;
  try { response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/vnd.github+json' } }); }
  catch (error) { throw new Error(`${what}失败：${error.message}`); }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    if (response.status === 404) throw new Error(`${what}失败：仓库或版本不存在，或不是公开仓库`);
    if (response.status === 403) throw new Error(`${what}失败：GitHub 访问受限（可能超出匿名请求配额），请稍后重试`);
    throw new Error(`${what}失败：HTTP ${response.status}`);
  }
  const text = (await readLimited(response, MAX_JSON_BYTES)).toString('utf8');
  try { return JSON.parse(text); } catch { throw new Error(`${what}失败：返回内容不是有效 JSON`); }
}

async function resolveRevision(fetcher, { owner, repo, ref }) {
  const meta = await readJson(fetcher, `${API}/repos/${owner}/${repo}`, '读取仓库信息');
  if (meta?.private) throw new Error('仅支持公开仓库');
  const branch = ref || meta?.default_branch;
  if (!branch) throw new Error('无法确定仓库的默认分支');
  const commit = await readJson(fetcher, `${API}/repos/${owner}/${repo}/commits/${encodeURIComponent(branch)}`, '读取版本');
  const revision = commit?.sha;
  if (!/^[a-f0-9]{40}$/.test(revision || '')) throw new Error('无法固定仓库版本，请确认仓库地址与分支');
  return { revision, branch, defaultBranch: meta.default_branch };
}

async function listFiles(fetcher, { owner, repo, revision }) {
  const tree = await readJson(fetcher, `${API}/repos/${owner}/${repo}/git/trees/${revision}?recursive=1`, '读取文件列表');
  if (tree?.truncated) throw new Error('仓库文件过多，无法完整校验');
  if (!Array.isArray(tree?.tree)) throw new Error('仓库文件列表无效');
  const files = [];
  let bytes = 0;
  for (const entry of tree.tree) {
    if (entry.type === 'tree') continue;
    if (entry.type !== 'blob') throw new Error(`仓库包含不支持的内容类型：${entry.path || '(未知)'}`);
    if (entry.mode !== '100644' && entry.mode !== '100755') throw new Error(`仓库包含符号链接或子模块：${entry.path || '(未知)'}`);
    const filePath = safePath(entry.path);
    const size = Number(entry.size) || 0;
    if (size > MAX_FILE_BYTES) throw new Error(`文件超过大小限制：${filePath}`);
    bytes += size;
    if (bytes > MAX_TOTAL_BYTES) throw new Error('插件包超过 64 MB');
    if (files.length >= MAX_FILES) throw new Error('插件文件数量超过限制');
    files.push({ path: filePath, bytes: size, sha: entry.sha });
  }
  if (!files.length) throw new Error('仓库为空');
  return { files, bytes };
}

function decodeManifest(bytes, repo) {
  let raw;
  try { raw = JSON.parse(bytes.toString('utf8')); }
  catch { throw new Error('仓库根目录的 yan-plugin.json 不是有效 JSON'); }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`插件清单不符合 Yan 插件规范：${parsed.error.issues[0]?.message || '字段无效'}`);
  if (parsed.data.id !== repo) throw new Error(`仓库名必须与插件 ID 一致：仓库为 ${repo}，清单为 ${parsed.data.id}`);
  return parsed.data;
}

async function downloadFile(fetcher, { owner, repo, revision }, file, destination) {
  const encoded = file.path.split('/').map(encodeURIComponent).join('/');
  let response;
  try { response = await fetcher(`${RAW}/${owner}/${repo}/${revision}/${encoded}`, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch (error) { throw new Error(`下载失败：${file.path}（${error.message}）`); }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(`下载失败：${file.path}（HTTP ${response.status}）`);
  }
  const bytes = await readLimited(response, file.bytes + 1);
  if (bytes.length !== file.bytes) throw new Error(`文件大小与仓库记录不一致：${file.path}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, bytes, { flag: 'wx' });
  return bytes;
}

function createRepositoryInstaller({ store, fetcher = fetch } = {}) {
  if (!store) throw new Error('插件存储未就绪');
  async function resolve(input, { expectedRevision } = {}) {
    const parsed = parseRepositoryInput(input);
    const { revision, defaultBranch } = await resolveRevision(fetcher, parsed);
    if (expectedRevision && revision !== expectedRevision) throw new Error('插件在预览后已更新，请重新预览');
    const { files, bytes } = await listFiles(fetcher, { ...parsed, revision });
    const manifestFile = files.find(file => file.path === 'yan-plugin.json');
    if (!manifestFile) throw new Error('仓库根目录缺少 yan-plugin.json');
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-repo-preview-'));
    try {
      const raw = await downloadFile(fetcher, { ...parsed, revision }, manifestFile, path.join(stage, 'yan-plugin.json'));
      const manifest = decodeManifest(raw, parsed.repo);
      return { owner: parsed.owner, repo: parsed.repo, revision, defaultBranch, manifest, fileCount: files.length, bytes, files };
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }

  async function preview(input) {
    const resolved = await resolve(input);
    return {
      repository: `${resolved.owner}/${resolved.repo}`, revision: resolved.revision, defaultBranch: resolved.defaultBranch,
      fileCount: resolved.fileCount, bytes: resolved.bytes,
      manifest: { id: resolved.manifest.id, name: resolved.manifest.name, version: resolved.manifest.version, description: resolved.manifest.description }
    };
  }

  async function install(input, { expectedDigest, expectedRevision, previousRecord, repositoryRef = parseRepositoryInput(input).ref } = {}) {
    const resolved = await resolve(input, { expectedRevision });
    const repository = `${resolved.owner}/${resolved.repo}`;
    const assertSource = () => {
      const current = store.get(resolved.manifest.id);
      if (previousRecord && (!current || current.epoch !== previousRecord.epoch || current.digest !== previousRecord.digest || current.source !== previousRecord.source)) throw new Error('插件状态在更新期间发生变化，请重试');
      const source = /^github:([^@]+)@/.exec(current?.source || '')?.[1];
      if (current && source?.toLowerCase() !== repository.toLowerCase()) throw new Error('已安装另一个来源的同名插件，请先卸载后再选择此仓库');
    };
    assertSource();
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-repo-install-'));
    try {
      for (const file of resolved.files) await downloadFile(fetcher, { owner: resolved.owner, repo: resolved.repo, revision: resolved.revision }, file, path.join(stage, file.path));
      const report = inspectPackage(stage);
      if (report.manifest.id !== resolved.repo) throw new Error(`仓库名必须与插件 ID 一致：仓库为 ${resolved.repo}，清单为 ${report.manifest.id}`);
      if (report.fileCount !== resolved.files.length) throw new Error('下载的文件与仓库记录不一致，请重试');
      if (expectedDigest && report.digest !== expectedDigest) throw new Error('插件内容在预览后发生变化，请重新预览');
      assertSource();
      const plugin = store.install(stage, report.digest, { originalSource: `github:${resolved.owner}/${resolved.repo}@${resolved.revision}`, repositoryRef });
      return { plugin, repository: `${resolved.owner}/${resolved.repo}`, revision: resolved.revision, digest: report.digest };
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }

  async function updateInstalled(id) {
    const previous = store.get(id);
    if (!previous) throw new Error('插件未安装');
    const source = /^github:([^@]+)@([a-f0-9]{40})$/.exec(previous.source || '');
    if (!source) throw new Error('此插件没有可用的 GitHub 更新来源');
    const parsed = parseRepositoryInput(source[1]);
    if (parsed.ref || parsed.repo !== id) throw new Error('插件更新来源与 ID 不一致');
    const ref = previous.repositoryRef || '';
    const { revision } = await resolveRevision(fetcher, { ...parsed, ref });
    if (revision === source[2]) return { updated: false, plugin: store.describe(previous) };
    // Pin the candidate before downloading; a moving branch cannot change this update.
    const result = await install(`${source[1]}@${revision}`, { expectedRevision: revision, previousRecord: previous, repositoryRef: ref });
    return { updated: true, plugin: result.plugin };
  }

  return { preview, install, updateInstalled, parse: parseRepositoryInput };
}

module.exports = { createRepositoryInstaller, parseRepositoryInput, MAX_FILES, MAX_TOTAL_BYTES };
