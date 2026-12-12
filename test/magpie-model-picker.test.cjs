'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerProviderIpc } = require('../lib/main/provider-ipc');

function magpieConfig() {
  return {
    version: 1,
    enabled: true,
    apiFormat: 'openai',
    baseUrl: 'http://127.0.0.1:9999/v1',
    apiKey: 'test-secret-never-log',
    model: 'group/team/deepseek-v4',
    models: [
      { id: 'group/team/deepseek-v4', name: 'DeepSeek Route', context: 64000, output: 8000, images: true, efforts: ['low', 'high'] },
      { id: 'group/team/other', name: 'Other Route', context: 128000, output: 16000, images: false, efforts: ['high', 'max'] }
    ]
  };
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-magpie-picker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'magpie.json'), JSON.stringify(magpieConfig()));
  const cfg = {
    api: { connections: [], providerSuppliers: {}, providerActiveSupplierIds: {} },
    agent: {},
    agentModel: { providerId: 'normal', supplierId: 'official', modelId: 'normal-model', modelType: 'text' },
    media: {}
  };
  const handlers = new Map();
  const published = [];
  let saved = null;
  const deps = {
    MODEL_PROVIDERS: { normal: { name: 'Normal', apiFormat: 'openai' } },
    providerConfig: {
      ensureProviderConfigs() {},
      getEnabledConnections: () => [],
      getProviderSupplier: () => null,
      getProviderSuppliers: () => [],
      getProviderSupplierCatalog: () => [],
      getProviderSupplierApiCatalog: () => [],
      providerCapabilityPresetId: () => 'openai',
      isConfiguredSupplier: () => false,
      getProviderModels: () => [],
      getProviderConnectionForSupplier: () => ({}),
      getProviderConnection: () => ({}),
      providerAdapterPreset: () => '',
      getChildReadableAppRoot: () => dir,
      getRoleSupplierId: () => ''
    },
    configStore: {
      loadConfig: () => cfg,
      saveConfig: value => { saved = JSON.parse(JSON.stringify(value)); },
      publicConfig: value => JSON.parse(JSON.stringify(value))
    },
    modelState: {
      normalizeAgentModelSelection: () => ({
        providerId: 'normal', supplierId: 'official', modelId: 'normal-model', modelType: 'text'
      }),
      publishModelState: value => published.push(value),
      setActiveModelRole: () => { throw new Error('normal role path must not run while Magpie is active'); }
    },
    EMPTY_MEDIA_CAPABILITIES: {},
    PROVIDER_MEDIA_CAPABILITIES: {},
    PROVIDER_MEDIA_ADAPTERS: {},
    STATIC_PROVIDER_SUPPLEMENTAL_MODELS: {}
  };
  registerProviderIpc({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    paths: { stableDataDir: dir }
  }, deps);
  return { dir, cfg, handlers, published, saved: () => saved };
}

test('quick and main model lists expose Magpie as a selectable group', t => {
  const f = fixture(t);
  const quick = f.handlers.get('models:quick-list')();
  assert.equal(quick.magpie.active, true);
  assert.equal(quick.activeProviderId, 'magpie-runtime');
  assert.equal(quick.activeSupplierId, 'magpie');
  const provider = quick.providers.find(item => item.providerId === 'magpie-runtime');
  assert.ok(provider);
  assert.equal(provider.providerName, 'Magpie');
  assert.equal(provider.suppliers[0].supplierName, 'Magpie');
  assert.deepEqual(provider.suppliers[0].models.map(model => model.id), [
    'group/team/deepseek-v4', 'group/team/other'
  ]);
  assert.equal(provider.suppliers[0].models.find(model => model.selected).id, 'group/team/deepseek-v4');
  assert.equal(JSON.stringify(quick).includes('test-secret-never-log'), false);
  assert.equal(JSON.stringify(quick).includes('apiKey'), false);

  const main = f.handlers.get('models:main-list')();
  assert.deepEqual(main.models.map(model => model.id), ['group/team/deepseek-v4', 'group/team/other']);
  assert.deepEqual(main.current, {
    providerId: 'magpie-runtime', supplierId: 'magpie', modelId: 'group/team/deepseek-v4'
  });
  assert.equal(main.magpie.active, true);
});

test('Yan persists the chosen Magpie model and blocks normal text switches while connected', t => {
  const f = fixture(t);
  const result = f.handlers.get('model:role-set')({}, {
    providerId: 'magpie-runtime', supplierId: 'magpie', modelId: 'group/team/other', modelType: 'text'
  });
  assert.equal(result.agent.magpieModelId, 'group/team/other');
  assert.equal(f.saved().agent.magpieModelId, 'group/team/other');
  assert.equal(f.published.length, 1);

  const quick = f.handlers.get('models:quick-list')();
  assert.equal(quick.magpie.selected.modelId, 'group/team/other');
  const provider = quick.providers.find(item => item.providerId === 'magpie-runtime');
  assert.equal(provider.suppliers[0].models.find(model => model.selected).id, 'group/team/other');

  const unknown = f.handlers.get('model:role-set')({}, {
    providerId: 'magpie-runtime', modelId: 'missing/route', modelType: 'text'
  });
  assert.match(unknown.error, /不在当前 Magpie 模型目录/);

  const blocked = f.handlers.get('model:role-set')({}, {
    providerId: 'normal', supplierId: 'official', modelId: 'normal-model', modelType: 'text'
  });
  assert.match(blocked.error, /Magpie 正在接管/);
  assert.equal(f.cfg.agentModel.modelId, 'normal-model', 'the saved fallback stays intact');
});

test('disconnecting Magpie restores the saved fallback without leaking credentials', t => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.dir, 'magpie.json'));
  const quick = f.handlers.get('models:quick-list')();
  assert.equal(quick.magpie.active, false);
  assert.equal(quick.providers.some(item => item.providerId === 'magpie-runtime'), false);
  assert.equal(quick.models.some(model => model.providerId === 'magpie-runtime'), false);
  const main = f.handlers.get('models:main-list')();
  assert.equal(main.magpie.active, false);
  assert.equal(main.current.providerId, 'normal');
});
