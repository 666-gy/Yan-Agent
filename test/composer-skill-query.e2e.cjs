'use strict';
// Regression for the `$` Skill picker: a query word must match as a contiguous
// run of characters, so `$ppt` cannot list every Skill that merely contains p.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');

const appRoot = path.resolve(__dirname, '..');
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-composer-skill-query-'));
const evidence = path.join(appRoot, 'output', 'playwright', 'composer-skill-query');
fs.mkdirSync(evidence, { recursive: true });

const fakeSkillIds = ['pig', 'pgi', 'ipg', 'igp', 'gip', 'gpi', 'ppt', 'prompt-optimizer'];
const fakeCatalog = ids => ids.map(id => ({ id, name: id, desc: 'sample skill', installed: true }));

(async () => {
  let application;
  try {
    application = await electron.launch({
      executablePath: require('electron'),
      args: [appRoot],
      cwd: appRoot,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: userDataDir }
    });
    const page = await application.firstWindow();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    const input = page.locator('#composerInput');
    await input.waitFor();

    const ranks = await page.evaluate(ids => {
      const saved = installedSkillCatalog;
      installedSkillCatalog = ids.map(id => ({ id, name: id, desc: 'sample skill', installed: true }));
      const rank = query => rankComposerSkills(curatedComposerSkillItems(), query).map(skill => skill.id);
      const result = { p: rank('p'), pp: rank('pp'), ppt: rank('ppt'), words: rank('p g') };
      installedSkillCatalog = saved;
      return result;
    }, fakeSkillIds);
    assert.equal(ranks.p.length, fakeSkillIds.length, 'a single letter still matches every Skill containing it');
    assert.deepEqual(ranks.pp, ['ppt'], 'a two-letter word must stay contiguous');
    assert.deepEqual(ranks.ppt, ['ppt'], 'ppt must not match prompt-optimizer through a subsequence');
    assert.deepEqual([...ranks.words].sort(), ['gip', 'gpi', 'igp', 'ipg', 'pgi', 'pig'], 'space-separated words must all match');

    await page.evaluate(ids => {
      window.__savedComposerSkillCatalog = installedSkillCatalog;
      installedSkillCatalog = ids.map(id => ({ id, name: id, desc: 'sample skill', installed: true }));
    }, fakeSkillIds);
    await input.fill('$p');
    await page.locator('#attachmentMenu:not(.hidden) #composerConfigList [data-composer-config^="skill:"]').first().waitFor();
    assert.equal(await page.locator('#composerConfigList [data-composer-config^="skill:"]').count(), 8, '$p lists every Skill containing p');
    await input.fill('$ppt');
    await page.locator('#composerConfigList [data-composer-config="skill:ppt"]').waitFor();
    assert.deepEqual(await page.locator('#composerConfigList .composer-add-action-name').allTextContents(), ['$ppt'], '$ppt lists only the Skill whose name contains ppt');
    assert.equal(await page.locator('#composerConfigList [data-composer-config^="skill:"]').count(), 1);
    await page.screenshot({ path: path.join(evidence, 'ppt-query.png') });

    await page.evaluate(() => {
      installedSkillCatalog = window.__savedComposerSkillCatalog || [];
      delete window.__savedComposerSkillCatalog;
      setComposerText('');
      setAttachmentMenuOpen(false);
    });
    assert.equal(errors.length, 0, errors.join('; '));
    console.log(JSON.stringify({ ok: true, p: ranks.p.length, pp: ranks.pp, ppt: ranks.ppt, words: ranks.words }));
  } finally {
    await application?.close();
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
