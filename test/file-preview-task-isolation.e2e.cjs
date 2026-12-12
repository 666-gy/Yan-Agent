'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const scratch = path.join(root, '.yanagent');
  fs.mkdirSync(scratch, { recursive: true });
  const temp = fs.mkdtempSync(path.join(scratch, 'file-preview-'));
  const workspace = path.join(temp, 'workspace');
  let app;
  try {
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'a.md'), '# First report');
    fs.writeFileSync(path.join(workspace, 'b.md'), '# Second report');
    fs.writeFileSync(path.join(workspace, 'notes.txt'), 'Task B notes');
    const env = { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: path.join(temp, 'profile'), YAN_DISABLE_SINGLE_INSTANCE: '1' };
    delete env.ELECTRON_RUN_AS_NODE;
    app = await electron.launch({ executablePath: require('electron'), args: [root], cwd: root, env });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(() => window.YanStartupHello?.skip());
    const [a, b] = await page.evaluate(async folder => {
      const a = await api.createSession(true, folder);
      const b = await api.createSession(true, folder);
      return [a.id, b.id];
    }, workspace);
    const switchTo = id => page.evaluate(id => loadSession(id), id);
    const complete = name => page.evaluate(file => openCompletedMarkdown(state.currentSession, {
      status: 'done', runId: 'completed', textContent: `[Report](<${file}>)`
    }), path.join(workspace, name).replaceAll('\\', '/'));
    const labels = page.locator('#rightSidebarTabStrip [data-rs-tab] .rs-work-tab-label');
    const heading = page.locator('#rs-files.active .pf-markdown h1');
    await switchTo(a);
    await complete('a.md');
    assert.equal(await heading.innerText(), 'First report');
    await switchTo(b);
    await complete('b.md');
    assert.equal(await heading.innerText(), 'Second report');
    await switchTo(a);
    assert.deepEqual(await labels.allTextContents(), ['a.md']);
    assert.ok(await heading.isVisible());
    assert.equal(await heading.innerText(), 'First report');
    await switchTo(b);
    assert.deepEqual(await labels.allTextContents(), ['b.md']);
    assert.equal(await heading.innerText(), 'Second report');
    await page.evaluate(file => window.YanProjectFiles.openLocal(file), path.join(workspace, 'notes.txt'));
    await switchTo(a);
    await page.locator('#rightSidebarTabStrip [data-rs-close-tab]').click();
    await switchTo(b);
    assert.deepEqual(await labels.allTextContents(), ['b.md', 'notes.txt']);
    assert.equal(await page.locator('#rs-files.active .pf-editor').inputValue(), 'Task B notes');
    await switchTo(a);
    assert.deepEqual(await labels.allTextContents(), []);
    console.log('PASS: completed Markdown and text previews stay with their task; closing one leaves the other intact');
  } finally {
    await app?.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
