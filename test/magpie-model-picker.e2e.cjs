'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');

const appRoot = path.resolve(__dirname, '..');
const secret = 'test-secret-never-log';
const magpie = {
  version: 1,
  enabled: true,
  apiFormat: 'openai',
  baseUrl: 'http://127.0.0.1:9/v1',
  apiKey: secret,
  model: 'group/team/deepseek-v4',
  models: [
    { id: 'group/team/deepseek-v4', name: 'DeepSeek Route', context: 64000, output: 8000, images: true, efforts: ['low', 'high'] },
    { id: 'group/team/other', name: 'Other Route', context: 128000, output: 16000, images: false, efforts: ['high', 'max'] }
  ]
};

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-magpie-picker-'));
  const dataDir = path.join(profile, 'YanData');
  fs.mkdirSync(dataDir, { recursive: true });
  const magpieFile = path.join(dataDir, 'magpie.json');
  fs.writeFileSync(magpieFile, JSON.stringify(magpie));
  let app;
  try {
    app = await electron.launch({
      executablePath: require('electron'), args: [appRoot], cwd: appRoot,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_USER_DATA_DIR: profile }
    });
    const page = await app.firstWindow();
    page.on('pageerror', error => console.error(error.message));
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.waitForFunction(() => state.magpie?.active === true, null, { timeout: 15000 });
    assert.equal(await page.locator('#modelPillName').textContent(), 'DeepSeek Route');

    // The settings subagent picker reuses the composer menu but lives in the
    // nested-sessions page.
    await page.evaluate(() => openSettings('nested-sessions'));
    await page.locator('#tab-nested-sessions.active').waitFor();
    await page.waitForTimeout(500);
    await page.locator('#nestedSubagentModelPill').click();
    await page.waitForFunction(() => !document.querySelector('#nestedSubagentModelMenuHost').classList.contains('hidden'));
    await page.locator('#nestedSubagentModelMenuHost [data-model-picker-model="group/team/deepseek-v4"]').waitFor();
    const subagentGroups = await page.evaluate(() => [...document.querySelectorAll('#nestedSubagentModelMenuHost .model-quick-group')].map(group => ({
      label: group.querySelector('.model-quick-group-label')?.textContent,
      items: [...group.querySelectorAll('.model-quick-item')].map(item => item.textContent.trim())
    })));
    assert.deepEqual(subagentGroups.map(group => group.label), ['Magpie']);
    assert.deepEqual(subagentGroups[0].items, ['DeepSeek Route✓', 'Other Route✓']);
    await page.locator('#nestedSubagentModelMenuHost [data-model-picker-model="group/team/deepseek-v4"]').click();
    await page.waitForFunction(() => state.config?.agent?.subagentModel?.modelId === 'group/team/deepseek-v4');
    assert.equal(await page.locator('#nestedSubagentModelPillName').textContent(), 'DeepSeek Route');

    // The settings main-model page uses the same catalog and active selection.
    await page.evaluate(() => openSettings('main-model'));
    await page.locator('#tab-main-model.active').waitFor();
    await page.locator('#mainModelList .main-model-group-name').filter({ hasText: 'Magpie' }).waitFor();
    const main = await page.evaluate(() => ({
      groups: [...document.querySelectorAll('#mainModelList .main-model-group-name')].map(item => item.textContent),
      active: [...document.querySelectorAll('#mainModelList .main-model-row.active')].map(item => ({
        provider: item.dataset.mainProvider,
        id: item.dataset.mainId
      }))
    }));
    assert.deepEqual(main.groups, ['Magpie']);
    assert.deepEqual(main.active, [{ provider: 'magpie-runtime', id: 'group/team/deepseek-v4' }]);

    // The composer picker shows the Magpie group and writes only Yan's own
    // preference; Magpie's independent file keeps its original selection.
    await page.evaluate(() => closeSettings());
    await page.waitForTimeout(200);
    await page.locator('#modelPill').click();
    await page.locator('#modelQuickMenu:not(.hidden)').waitFor();
    await page.locator('#modelQuickModelRoute').click();
    await page.locator('#modelQuickModelsView:not(.hidden)').waitFor();
    const composerGroups = await page.evaluate(() => [...document.querySelectorAll('#modelQuickList .model-quick-group')].map(group => ({
      label: group.querySelector('.model-quick-group-label')?.textContent,
      items: [...group.querySelectorAll('.model-quick-item')].map(item => item.textContent.trim())
    })));
    assert.deepEqual(composerGroups.map(group => group.label), ['Magpie']);
    assert.deepEqual(composerGroups[0].items, ['DeepSeek Route✓', 'Other Route✓']);
    await page.locator('#modelQuickList [data-model-picker-model="group/team/other"]').click();
    await page.waitForFunction(() => state.config?.agent?.magpieModelId === 'group/team/other');
    assert.equal(await page.locator('#modelPillName').textContent(), 'Other Route');
    assert.equal(JSON.parse(fs.readFileSync(magpieFile, 'utf8')).model, 'group/team/deepseek-v4');
    assert.equal(await page.evaluate(() => document.body.innerHTML.includes('test-secret-never-log')), false);
    console.log('PASS Magpie group in composer, subagent and main model pickers; Yan preference persists without rewriting magpie.json.');
  } finally {
    await app?.close();
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
