'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright');

const appRoot = path.resolve(__dirname, '..');
const code = [
  'const test = {purpose:"frontend_acceptance", acceptance:{target:"check.html",check:"Confirm displays CONFIRMED"}, acceptance_level:"rigorous"};',
  'await tools.yan_browser_open_builtin_browser({...test, target_type: "file", url_or_path: "check.html"});',
  'const page = await tools.yan_browser_browser_observe({...test, mode: "interactive"});',
  'const button = page.items.find(item => item.name === "Confirm");',
  'if (!button) throw Error("Missing <button>");',
  'await tools.yan_browser_browser_click({...test, ref: button.ref});',
  'await tools.yan_browser_browser_screenshot(test);',
  'const text = await tools.yan_browser_browser_observe({...test, mode: "text"});',
  'return {confirmed: text.output.includes("CONFIRMED")};'
].join('\n');
const modelId = 'fixture-vision';
const requests = [];
let steps = [['yan_browser_connect', {}], ['yan_code_mode', { code }]];
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: modelId, object: 'model' }] }));
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
    id: 'fixture', model: modelId, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }]
  }) + '\n\n');
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const names = body.tools?.map(tool => tool.function?.name) || [];
  if (names.includes('yan_code_mode')) requests.push(body);
  if (names.includes('yan_code_mode') && steps.length) {
    const [tool, args] = steps.shift();
    send({ role: 'assistant', tool_calls: [{ index: 0, id: tool, type: 'function',
      function: { name: tool, arguments: JSON.stringify(args) } }] });
    send({}, 'tool_calls');
  } else {
    send({ role: 'assistant', content: 'DESKTOP_CHECK_DONE' });
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});

(async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-code-mode-'));
  const workspace = path.join(profile, 'project');
  fs.mkdirSync(workspace);
  const html = '<!doctype html><title>Code-Mode</title><button onclick="document.querySelector(\'output\').textContent=\'CONFIRMED\'">Confirm</button><output>Ready</output>';
  require('./helpers/intelligent-ui-profile.cjs')(profile);
  let app;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    app = await _electron.launch({ executablePath: require('electron'), args: [appRoot], cwd: appRoot,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.locator('#settingsBtn').click();
    const tab = page.locator('#settings-tab-code-mode');
    assert.equal(await tab.evaluate(el => el.previousElementSibling.dataset.tab), 'intelligent-ui');
    await tab.click();
    assert.equal(await page.locator('#settingsSectionDescription').textContent(), '');
    const toggle = page.locator('#codeModeEnabled');
    assert.equal(await toggle.isChecked(), false);
    const [labelBox, switchBox] = await Promise.all([page.locator('#codeModeLabel').boundingBox(), toggle.boundingBox()]);
    assert.ok(switchBox.x > labelBox.x + labelBox.width && Math.abs(switchBox.y + switchBox.height / 2 - labelBox.y - labelBox.height / 2) < 3);
    await toggle.check();
    await page.waitForFunction(() => state.config.experiments.codeMode === true);
    await page.evaluate(() => closeSettings());
    const sessionId = await page.evaluate(async ({ baseUrl, workspace, modelId }) => {
      const saved = await api.connectionsSave({ name: 'Code-Mode fixture', apiKey: 'fixture', baseUrl,
        preset: 'openai', apiFormat: 'openai', customModels: [modelId], modelFlags: { [modelId]: { enabled: true, vision: true } } });
      if (!saved.ok) throw new Error(saved.error);
      const model = (await api.listQuickModels()).models.find(item => item.id === modelId);
      state.config = await api.setModelRole(model.providerId, model.id, 'text', model.supplierId);
      renderModelBadge();
      await selectAccessMode('full');
      state.config = await api.setConfig({ general: { ...state.config.general, blankWorkspace: workspace } });
      const session = await api.createSession(true, '');
      if (session.workspace) throw Error('Expected a Blank session');
      await loadSession(session.id);
      api.onOpenCodeCompleted(detail => { window.codeModeComplete = detail.result; });
      return session.id;
    }, { baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1', workspace, modelId });
    const chatDirectory = path.join(workspace, require('node:crypto').createHash('sha256').update(sessionId).digest('hex'));
    fs.mkdirSync(chatDirectory, { recursive: true });
    fs.writeFileSync(path.join(chatDirectory, 'check.html'), html);
    await page.locator('#composerInput').fill('Test check.html in the built-in browser. Click Confirm and report what appears.');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => !!window.codeModeComplete, null, { timeout: 60000 });
    const result = await page.evaluate(() => window.codeModeComplete);
    const batch = result.toolCalls.find(item => item.name === 'yan_code_mode');
    assert.equal(batch?.ok, true, batch?.output || result.error || JSON.stringify(result.toolCalls));
    assert.equal(JSON.parse(batch.output).confirmed, true);
    assert.equal(requests.length, 3);
    const last = requests[2].messages;
    assert.match(JSON.stringify(requests[0].messages), /主动用 yan_code_mode/);
    assert.match(JSON.stringify(requests[1].messages), /浏览器工具已就绪/);
    assert.doesNotMatch(JSON.stringify(last), /yanCodeModeSteps|yanCodeModeGuidance/);
    assert.ok(last.some(message => Array.isArray(message.content) && message.content.some(part => part.image_url?.url?.startsWith('data:image/'))));
    assert.ok(!JSON.stringify(last).includes('snapshotId'), 'intermediate observation stays local');
    const calls = batch.metadata.yanCodeMode.calls;
    assert.deepEqual(calls.map(call => call.name), ['yan_browser_open_builtin_browser', 'yan_browser_browser_observe',
      'yan_browser_browser_click', 'yan_browser_browser_screenshot', 'yan_browser_browser_observe']);
    assert.ok(calls.every(call => call.status === 'completed'));
    assert.equal(calls[3].files.length, 1);

    // The Js entry belongs to the work process, not the final reply.
    assert.equal(await page.locator('.msg-body .code-mode-row').count(), 0, 'Js must stay out of the settled reply');
    const js = page.getByRole('button', { name: 'Js', exact: true });
    const dialog = page.getByRole('dialog', { name: '模型原始返回' });
    const openWorkHistory = async () => {
      await page.evaluate(async () => {
        const msg = [...document.querySelectorAll('.msg')].reverse().find(item => item.querySelector('.msg-actions .agent-work-toggle'));
        const toggle = msg?.querySelector('.msg-actions .agent-work-toggle');
        if (toggle && toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
        await new Promise(resolve => setTimeout(resolve, 50));
        const group = msg?.querySelector('.agent-work-batch');
        if (group && !group.open) group.querySelector('summary')?.click();
      });
      await js.waitFor();
    };
    const checkDialog = async () => {
      await openWorkHistory();
      assert.equal(await js.evaluate(el => el.closest('.agent-work-history') !== null), true, 'Js lives in work history');
      await js.hover();
      assert.equal(await js.evaluate(el => getComputedStyle(el).backgroundColor), 'rgba(0, 0, 0, 0)', 'Js has no hover plate');
      await js.click();
      await dialog.waitFor();
      assert.equal(await dialog.locator('.code-mode-source code').textContent(), code);
      assert.equal(await dialog.locator('.code-mode-entry').count(), calls.length);
      const clicked = dialog.locator('.code-mode-entry').nth(2);
      assert.ok((await clicked.locator('code').first().textContent()).includes(calls[2].input.ref));
      assert.match(await dialog.locator('.code-mode-entry').last().locator('code').last().textContent(), /CONFIRMED/);
      await dialog.locator('.code-mode-source code span[style]').first().waitFor();
      await dialog.locator('.code-mode-entry [data-code-extension="json"] code span[style]').first().waitFor();
      // The copy hit area must stay on the button; the code body and its
      // horizontal scrollbar remain clickable and draggable.
      const source = dialog.locator('.code-mode-source > .md-code-block pre');
      const before = await source.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x, y: rect.y, bottom: rect.bottom, width: rect.width, scrollLeft: el.scrollLeft, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth };
      });
      const hit = await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest?.('.md-code-copy'), { x: before.x + 120, y: before.y + 30 });
      assert.equal(hit, false, 'code body must not sit under the copy button');
      await page.mouse.click(before.x + 120, before.y + 30);
      assert.equal(await dialog.locator('.md-code-copy').first().getAttribute('data-state'), 'idle');
      if (before.scrollWidth > before.clientWidth) {
        const y = before.bottom - 7;
        await page.mouse.move(before.x + 20, y);
        await page.mouse.down();
        await page.mouse.move(before.x + 160, y, { steps: 8 });
        await page.mouse.up();
        assert.ok(await source.evaluate(el => el.scrollLeft) > before.scrollLeft, 'horizontal scrollbar drags');
        assert.equal(await dialog.locator('.md-code-copy').first().getAttribute('data-state'), 'idle');
      }
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      assert.equal(await js.evaluate(el => document.activeElement === el), true);
    };
    await checkDialog();
    // Load the persisted conversation with Code-Mode switched off.
    await page.evaluate(() => openSettings('code-mode'));
    await toggle.uncheck();
    await page.waitForFunction(() => state.config.experiments.codeMode === false);
    await page.reload();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(async id => { closeSettings(); await loadSession(id); }, sessionId);
    await checkDialog();
    // Session tools require an actual observed call with matching arguments before the desktop accepts it.
    const uiSource = 'root = Stack([TextContent("Code-Mode UI delivered")])';
    const uiScript = [
      'await tools.yan_session_intelligent_ui_creator({action:"start", title:"Example", purpose:"Display the result", placement:"final"});',
      'const result = await tools.yan_session_intelligent_ui_creator({action:"render", format:"openui", code:' + JSON.stringify(uiSource) + '});',
      'return result.ok;'
    ].join('\n');
    steps = [['yan_session_connect', {}], ['yan_code_mode', { code: uiScript }]];
    await page.evaluate(async dir => {
      state.config = await api.setConfig({ experiments: { codeMode: true, intelligentUi: true } });
      await loadSession((await api.createSession(true, dir)).id);
      api.onOpenCodeCompleted(detail => { window.codeModeComplete = detail.result; });
    }, workspace);
    await page.locator('#composerInput').fill('Use Intelligent UI to display the result.');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => !!window.codeModeComplete, null, { timeout: 45000 });
    const uiBatch = await page.evaluate(() => window.codeModeComplete.toolCalls.find(call => call.name === 'yan_code_mode'));
    assert.equal(uiBatch?.ok, true, uiBatch?.output);
    assert.equal(uiBatch.output, 'true');
    const uiCalls = uiBatch.metadata.yanCodeMode.calls;
    assert.ok(uiCalls[1].input.task_id);
    await page.frameLocator('.intelligent-ui-frame').frameLocator('iframe').getByText('Code-Mode UI delivered').waitFor();
    console.log('PASS settings, real browser click and screenshot in one model result, highlighted receipts, history and session-owned UI delivery.');
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
