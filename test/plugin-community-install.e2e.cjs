'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { _electron } = require('playwright');
const root = path.resolve(__dirname, '..');
(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-community-ui-'));
  fs.mkdirSync(path.join(profile, 'YanData'));
  fs.writeFileSync(path.join(profile, 'YanData/config.json'), JSON.stringify({ general: { startupAnimation: false } }));
  let app;
  try {
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    await app.evaluate(({ net }, helper) => {
      global.communityNetwork = process.mainModule.require(helper).createNetwork();
      const original = net.fetch.bind(net);
      net.fetch = (url, options) => /api.github.com\/search\/repositories|api.github.com\/repos\/(alice|bob)\/YanPlugin-demo|raw.githubusercontent.com\/(alice|bob)\/YanPlugin-demo|yan-agent-plugin-market/.test(String(url))
        ? global.communityNetwork.fetch(String(url), options) : original(url, options);
    }, path.join(root, 'test/helpers/community-plugin-network.cjs'));
    const page = await app.firstWindow(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => window.__YAN_APP_READY__ && window.YanPluginsPage);
    await page.evaluate(async () => { switchSidebarNav('plugins'); await window.YanPluginsPage.show(); });
    const alice = '[data-plugin-open="github:alice/yanplugin-demo"]';
    const bob = '[data-plugin-open="github:bob/yanplugin-demo"]';
    await page.locator(alice).waitFor(); await page.locator(bob).waitFor();
    // Official catalog is empty; these cards came from real discovery + IPC.
    await page.locator('#pluginInstallBtn').click();
    await page.locator('#pluginInstallInput').fill('demo');
    await page.locator('#pluginInstallConfirm').click();
    await page.locator('.plugin-install-result').first().waitFor();
    assert.equal(await page.locator('.plugin-install-result').count(), 2);
    await page.locator('.plugin-install-result').filter({ hasText: 'alice/YanPlugin-demo' }).click();
    await page.waitForFunction(() => document.getElementById('pluginInstallConfirm').textContent === '确认安装');
    assert.match(await page.locator('#pluginInstallPreview').textContent(), /alice\/YanPlugin-demo/);
    assert.equal((await page.evaluate(() => window.yan.pluginsList())).plugins.some(item => item.id === 'YanPlugin-demo'), false);
    await page.locator('#pluginInstallConfirm').click();
    await page.locator('#pluginInstallDialog').waitFor({ state: 'hidden' });
    const installed = (await page.evaluate(() => window.yan.pluginsList())).plugins.find(item => item.id === 'YanPlugin-demo');
    assert.equal(installed.enabled, false); assert.match(installed.source, /^github:alice\//);
    await page.locator(`${alice} [data-plugin-action="open"]`).click();
    await app.evaluate(() => { global.communityNetwork.revision = 'c'.repeat(40); global.communityNetwork.version = '1.1.0'; });
    await page.locator('[data-plugin-action="check-update"]').click();
    await page.waitForFunction(() => document.querySelector('.plugin-version-actions')?.textContent.includes('1.1.0'));
    assert.equal((await page.evaluate(() => window.yan.pluginsList())).plugins.find(item => item.id === 'YanPlugin-demo').version, '1.1.0');
    await page.locator('[data-plugin-action="back"]').click();
    // Same ID from another owner is never treated as this installation.
    await page.locator(`${bob} [data-plugin-action="install"]`).click();
    await page.waitForFunction(() => document.getElementById('pluginInstallConfirm').textContent === '确认安装');
    await page.locator('#pluginInstallConfirm').click();
    await page.locator('#pluginInstallError').waitFor({ state: 'visible' });
    assert.match(await page.locator('#pluginInstallError').textContent(), /另一个来源/);
    await page.locator('#pluginInstallCloseBtn').click();
    await app.evaluate(() => { global.communityNetwork.offline = true; global.communityNetwork.officialOffline = true; });
    const failed = await page.evaluate(() => window.yan.pluginsOfficialMarketRefresh());
    assert.equal(failed.ok, true); assert.ok(failed.warnings.length >= 2);
    await page.evaluate(() => window.YanPluginsPage.show());
    await page.locator(alice).waitFor(); await page.locator(bob).waitFor();
    assert.deepEqual(errors, []);
    fs.mkdirSync(path.join(root, 'output'), { recursive: true });
    await page.screenshot({ path: path.join(root, 'output/plugin-community-market.png') });
    console.log('PASS: real IPC refresh, name search, repository preview, disabled install, owner collision, offline cache');
  } finally {
    await app?.close();
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
