'use strict';
// Simulate HTTP only: production discovery, installer, IPC and preload stay intact.
const revision = 'a'.repeat(40);
function createNetwork() {
  const state = { offline: false, officialOffline: false, requests: [], revision, version: '1.0.0' };
  const manifest = { schemaVersion: 1, id: 'YanPlugin-demo', name: 'Community Demo', version: '1.0.0', description: 'A community plugin absent from the official catalog', instructions: 'instructions.md' };
  const files = { 'yan-plugin.json': Buffer.from(JSON.stringify(manifest)), 'instructions.md': Buffer.from('# Demo\n') };
  const repositories = ['alice', 'bob'].map(owner => ({ full_name: `${owner}/YanPlugin-demo`, name: 'YanPlugin-demo', default_branch: 'main' }));
  const json = value => new Response(JSON.stringify(value));
  state.fetch = async url => {
    files['yan-plugin.json'] = Buffer.from(JSON.stringify({ ...manifest, version: state.version }));
    url = String(url); state.requests.push(url);
    if (url.endsWith('/catalog.json')) return state.officialOffline ? new Response('', { status: 503 }) : json({ plugins: [] });
    if (state.offline) return new Response('', { status: 403 });
    if (url.includes('/search/repositories?')) {
      const query = new URL(url).searchParams.get('q');
      const items = /missing/.test(query) ? [] : repositories;
      return json({ items, total_count: items.length, incomplete_results: false });
    }
    if (/api.github.com\/repos\/(alice|bob)\/YanPlugin-demo$/.test(url)) return json({ default_branch: 'main', private: false });
    if (url.includes('/commits/')) return json({ sha: state.revision });
    if (url.includes('/git/trees/')) return json({ tree: Object.entries(files).map(([path, data]) => ({ path, mode: '100644', type: 'blob', size: data.length, sha: 'b'.repeat(40) })) });
    const match = /raw.githubusercontent.com\/(alice|bob)\/YanPlugin-demo\/[^/]+\/(.+)$/.exec(url);
    if (match && files[match[2]]) return new Response(files[match[2]]);
    throw new Error(`Unexpected network request: ${url}`);
  };
  return state;
}
module.exports = { createNetwork, revision };
