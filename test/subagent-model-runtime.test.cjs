'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { modelRuntime } = require('./helpers/subagent-model-runtime.cjs');
const { translateConfig } = require('../lib/kernel-v2/config');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-subagent-model-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const selection = { providerId: 'parent', supplierId: 'official', modelId: 'test-parent' };
  const routes = [
    { id: 'official', providerId: 'parent', supplierId: 'official', apiKey: 'parent-key', baseUrl: 'https://parent.example/v1',
      models: [{ id: 'test-parent' }, { id: 'glm-child', capabilities: { imageInput: true } }] },
    { id: 'official', providerId: 'child', supplierId: 'official', apiKey: 'child-key', baseUrl: 'https://child.example/v1',
      models: [{ id: 'test-child' }] },
    { id: 'other', providerId: 'parent', supplierId: 'other', apiKey: 'other-key', baseUrl: 'https://other.example/v1',
      models: [{ id: 'test-parent' }] }
  ];
  const runtime = modelRuntime(root, selection, routes);
  const build = child => runtime.getOpenCodeRuntimeConfig({ api: {}, agent: { subagentModel: child } }, { magpie: null, mcpServers: [] });
  return { build, selection };
}

test('cross-connection child is registered before startup with its own credentials', t => {
  const { build } = fixture(t);
  const config = build({ providerId: 'child', supplierId: 'official', modelId: 'test-child' });
  const kernel = translateConfig(config);
  assert.equal(kernel.model, 'parent/test-parent');
  assert.equal(kernel.providers.parent.settings.apiKey, 'parent-key');
  assert.equal(kernel.providers.child.settings.apiKey, 'child-key');
  assert.equal(kernel.providers.child.settings.baseURL, 'https://child.example/v1');
  assert.ok(kernel.providers.child.models[config.yanSubagentModel.modelId]);
  assert.deepEqual(build({ providerId: 'child', supplierId: 'official', modelId: 'test-child' }), config);
});

test('same connection with a different adapter preserves both routes', t => {
  const { build } = fixture(t);
  const config = build({ providerId: 'parent', supplierId: 'official', modelId: 'glm-child' });
  const child = config.provider[config.yanSubagentModel.providerId];
  assert.notEqual(child.npm, config.provider.parent.npm);
  assert.equal(child.options.yanGlmmCompatibility, true);
  assert.ok(config.provider.parent.models['test-parent']);
  assert.equal(config.yanSubagentModel.supportsImageInput, true);
});

test('same model on a different supplier does not inherit the parent credentials', t => {
  const { build } = fixture(t);
  const config = build({ providerId: 'parent', supplierId: 'other', modelId: 'test-parent' });
  assert.equal(config.provider[config.yanSubagentModel.providerId].options.apiKey, 'other-key');
  assert.equal(config.provider.parent.options.apiKey, 'parent-key');
});

test('following parent or selecting the identical model does not add an override', t => {
  const { build, selection } = fixture(t);
  for (const child of [null, selection]) {
    const config = build(child);
    assert.deepEqual(Object.keys(config.provider), ['parent']);
    assert.equal(config.yanSubagentModel, undefined);
  }
});

test('unavailable child selections fail clearly rather than silently use a different model', t => {
  const { build } = fixture(t);
  for (const child of [
    { providerId: 'removed', modelId: 'test-child' },
    { providerId: 'child', modelId: 'removed' },
    { providerId: 'parent', supplierId: 'removed', modelId: 'test-parent' }
  ]) assert.throws(() => build(child), /子代理模型配置不可用/);
});
