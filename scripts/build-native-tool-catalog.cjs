'use strict';
// Capture the union of the two native editing surfaces. Only loopback is used;
// the fixture never calls a tool and never loads a user's providers or MCPs.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { OpenCodeV2Adapter } = require('../lib/kernel-v2/adapter');
const { buildOpenCodeConfig } = require('../lib/kernel-policy');
const { stageDeepSeekProviderModule } = require('../lib/provider-staging');
const appRoot = path.resolve(__dirname, '..');

async function captureCatalog() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-native-tools-'));
  const adapter = new OpenCodeV2Adapter({ appRoot, dataDir: root });
  const byModel = new Map();
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    byModel.set(body.model, (body.tools || []).map(tool => tool.function.name));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'catalog', model: body.model, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    for (const modelId of ['gpt-catalog', 'catalog-other']) {
      const options = { providerId: 'catalog', modelId, apiKey: 'fixture', dsml: false, accessMode: 'full', mcpServers: [],
        baseUrl: `http://127.0.0.1:${server.address().port}/v1`, deepSeekProviderModule: stageDeepSeekProviderModule({ appRoot, dataDir: root }) };
      const config = buildOpenCodeConfig(options);
      config.yanMediaEnvironment = { YAN_MEDIA_RUNTIME: Buffer.from(JSON.stringify({ vision: { enabled: true }, image: {}, video: {} })).toString('base64') };
      const result = await adapter.run({ ...options, openCodeConfig: config, workspace: root, hasUserWorkspace: true, prompt: 'Reply Done.' });
      if (result.status !== 'done' || !byModel.get(modelId)?.includes('read')) throw new Error(result.error || `Missing tool catalog for ${modelId}`);
    }
    return [...new Set([...byModel.values()].flat())].sort();
  } finally {
    await adapter.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}
module.exports = { captureCatalog };
if (require.main === module) captureCatalog().then(ids => {
  fs.writeFileSync(path.join(appRoot, 'lib/kernel-v2/native-tool-catalog.json'), JSON.stringify(ids, null, 2) + '\n');
  console.log(`Captured ${ids.length} native tools`);
}).catch(error => { console.error(error); process.exitCode = 1; });
