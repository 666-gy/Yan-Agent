'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { manifestSchema } = require('./manifest');
const { readLimited } = require('./native-download');
const { parseRepositoryInput } = require('./repository-install');

const MAX_PAGES = 10; // GitHub search exposes at most 1,000 repositories.
function validate(item) {
  const parsed = parseRepositoryInput(item.repository);
  const manifest = manifestSchema.parse(item.manifest);
  if (parsed.ref || !/^YanPlugin-[a-z0-9-]{1,39}$/.test(parsed.repo) || parsed.repo !== manifest.id) throw new Error('插件仓库与清单不一致');
  return { repository: `${parsed.owner}/${parsed.repo}`, manifest };
}
const sourceRepository = source => /^github:([^@]+)@/.exec(source || '')?.[1]?.toLowerCase();

function createCommunityMarket({ dataDir, fetcher = fetch }) {
  const file = path.join(dataDir, 'plugins', 'community-market-cache.json');
  let entries = [], fetchedAt = 0, pending;
  try {
    const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
    entries = cache.plugins.slice(0, 1000).flatMap(item => { try { return [validate(item)]; } catch { return []; } });
    fetchedAt = Number(cache.fetchedAt) || 0;
  } catch { /* A missing or damaged cache is rediscovered. */ }
  function save(next) {
    const stamp = Date.now();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ fetchedAt: stamp, plugins: next }));
    fs.renameSync(tmp, file);
    entries = next; fetchedAt = stamp;
  }
  async function json(url, limit, signal) {
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), headers: { Accept: 'application/vnd.github+json' } });
    if (!response.ok) {
      await response.body?.cancel?.();
      const error = new Error(response.status === 403 || response.status === 429 ? 'GitHub 请求限流，请稍后重试或粘贴完整仓库地址' : `GitHub 请求失败：HTTP ${response.status}`);
      error.status = response.status; throw error;
    }
    return JSON.parse((await readLimited(response, limit)).toString('utf8'));
  }
  async function discover(term = '') {
    const signal = AbortSignal.timeout(45000);
    const found = new Map(), warnings = [], seen = new Set();
    let complete = false, failures = 0, incomplete = false;
    const words = term.trim().split(/\s+/).filter(Boolean).map(word => `"${word.replace(/["\\]/g, '')}"`).join(' ');
    const query = `${words || 'YanPlugin-'} in:name,description fork:true`;
    try {
      for (let page = 1; page <= MAX_PAGES; page++) {
        const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=100&page=${page}`;
        const data = await json(url, 4 * 1024 * 1024, signal);
        if (!Array.isArray(data.items)) throw new Error('GitHub 搜索响应无效');
        if (data.incomplete_results) { incomplete = true; warnings.push('GitHub 返回了不完整的搜索结果'); }
        const candidates = data.items.filter(repo => !repo.private && /^YanPlugin-[a-z0-9-]{1,39}$/.test(repo.name || '') && typeof repo.full_name === 'string');
        let cursor = 0;
        await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, async () => {
          while (cursor < candidates.length && !signal.aborted) {
            const repo = candidates[cursor++];
            let target;
            try { target = parseRepositoryInput(repo.full_name); } catch { continue; }
            if (target.ref || target.repo !== repo.name || seen.has(repo.full_name.toLowerCase())) continue;
            seen.add(repo.full_name.toLowerCase());
            try {
              // Discovery reads only metadata; preview/install pins and validates the full package.
              const raw = `https://raw.githubusercontent.com/${target.owner}/${target.repo}/${encodeURIComponent(repo.default_branch || 'HEAD')}/yan-plugin.json`;
              const manifest = await json(raw, 256 * 1024, signal);
              let item;
              try { item = validate({ repository: repo.full_name, manifest }); } catch { continue; }
              found.set(item.repository.toLowerCase(), item);
            } catch (error) { if (error.status !== 404 && !(error instanceof SyntaxError)) failures++; }
          }
        }));
        if (signal.aborted) throw new Error('社区发现超时');
        if (data.items.length < 100 || page * 100 >= data.total_count) { complete = !incomplete; break; }
      }
      if (!complete) warnings.push('搜索结果未全部获取，可输入插件名称缩小范围，或粘贴完整仓库地址');
    } catch (error) { warnings.push(error.message); }
    if (failures) warnings.push(`${failures} 个仓库暂时无法读取，已保留缓存`);
    const merged = new Map((term || !complete || failures ? entries : []).map(item => [item.repository.toLowerCase(), item]));
    for (const [key, item] of found) merged.set(key, item);
    // Do not erase the last good cache on network/search failure.
    if (found.size || (complete && !failures && !term)) save([...merged.values()].slice(-1000));
    return { plugins: [...found.values()], warnings: [...new Set(warnings)], fetchedAt, complete: complete && !failures };
  }
  function refresh() {
    if (!pending) pending = discover().finally(() => { pending = null; });
    return pending;
  }
  function list(base) {
    const repositories = new Set(base.filter(item => item.repository && item.catalogSource !== 'local').map(item => item.repository.toLowerCase()));
    const installed = base.filter(item => item.installed).map(item => item.installation || item);
    const community = entries.filter(item => !repositories.has(item.repository.toLowerCase())).map(item => {
      const current = installed.find(plugin => plugin.id === item.manifest.id && sourceRepository(plugin.source) === item.repository.toLowerCase());
      return { ...item.manifest, repository: item.repository, marketKey: `github:${item.repository.toLowerCase()}`, catalogSource: 'community', officialMarket: false,
        category: 'productivity', presentation: {}, installed: !!current, installation: current || null };
    });
    const represented = new Set(community.filter(item => item.installed).map(item => item.id));
    return [...base.filter(item => !(item.catalogSource === 'local' && represented.has(item.id))).map(item => item.catalogSource === 'local' ? { ...item, marketKey: `installed:${item.id}` } : item), ...community];
  }
  return { refresh, search: discover, list };
}
module.exports = { createCommunityMarket, sourceRepository };
