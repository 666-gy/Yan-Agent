'use strict';
const path = require('node:path');
const { createMcpRuntimeConfig } = require('../../lib/main/mcp-runtime-config');

function modelRuntime(root, selection, routes) {
  const route = (providerId, supplierId) => routes.find(item => item.providerId === providerId
    && (!supplierId || item.supplierId === supplierId));
  return createMcpRuntimeConfig({
    dataDir: root, appRoot: path.resolve(__dirname, '../..'), skillsDir: root,
    MODEL_PROVIDERS: Object.fromEntries(routes.map(item => [item.providerId, { name: item.providerId, apiFormat: 'openai' }])),
    DEFAULT_INPUT_TOKENS_PER_SECOND: 10000, normalizeInputTokensPerSecond: () => 10000,
    modelState: { normalizeAgentModelSelection: () => selection },
    providerConfig: {
      getRoleSupplierId: (_cfg, _role, id) => route(id)?.supplierId,
      getProviderSupplier: (_cfg, id, supplier) => route(id, supplier),
      isConfiguredSupplier: (_cfg, _id, supplier) => !!supplier?.apiKey,
      getProviderConnectionForSupplier: (_cfg, id, supplier) => route(id, supplier),
      getProviderModels: (_cfg, id, supplier) => route(id, supplier)?.models || [],
      providerAdapterPreset: (_cfg, _id, model) => model.startsWith('glm-') ? 'glm' : '',
      getChildReadableAppRoot: () => root
    },
    mcpServerBuilders: { buildYanMediaEnvironment: () => ({}) }
  });
}
module.exports = { modelRuntime };
