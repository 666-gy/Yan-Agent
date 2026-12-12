'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-cancel-receipt-'));
  let app, started;
  const providerStarted = new Promise(resolve => { started = resolve; });
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'fixture', object: 'model' }] }));
    let raw = '';
    for await (const chunk of req) raw += chunk;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.flushHeaders();
    if (JSON.parse(raw).messages?.at(-1)?.content?.includes?.('hold this request')) { started(); return; }
    res.end('data: ' + JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0,
      delta: { role: 'assistant', content: 'SECOND_TURN_DONE' }, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n');
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    app = await _electron.launch({ executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_DISABLE_SINGLE_INSTANCE: '1', YAN_E2E_USER_DATA_DIR: profile } });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(async baseUrl => {
      const r = await api.connectionsSave({ name: 'Cancel receipt', preset: 'openai', apiFormat: 'openai',
        apiKey: 'fixture', baseUrl, customModels: ['fixture'], modelFlags: { fixture: { enabled: true } } });
      if (!r.ok) throw Error(r.error);
      const model = (await api.listQuickModels()).models.find(item => item.id === 'fixture');
      state.config = await api.setModelRole(model.providerId, model.id, 'text', model.supplierId);
      await loadSession((await api.createSession(true, '')).id);
    }, 'http://127.0.0.1:' + server.address().port + '/v1');
    const box = page.locator('#composerInput');
    await box.fill('hold this request');
    await page.locator('#sendBtn').click();
    let timer;
    try { await Promise.race([providerStarted, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Provider never started')), 15000); })]); }
    finally { clearTimeout(timer); }
    const id = await page.evaluate(() => getRunCtx(state.currentSession.id).runId);
    await app.evaluate(({ BrowserWindow }, runId) => {
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      const send = wc.send.bind(wc);
      wc.send = (channel, detail, ...rest) => {
        if (channel === 'opencode:completed' && detail?.runId === runId) { globalThis.droppedCancelCompletion = true; return; }
        return send(channel, detail, ...rest);
      };
    }, id);
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => !getRunCtx(state.currentSession.id), null, { timeout: 20000 });
    assert.equal(await app.evaluate(() => globalThis.droppedCancelCompletion), true);
    const stopped = await page.evaluate(runId => state.currentSession.messages.filter(m => m.agentRun?.runId === runId)
      .map(m => ({ status: m.agentRun.status, session: m.agentRun.openCodeSessionId })), id);
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0].status, 'interrupted');
    assert.ok(stopped[0].session);
    await box.fill('continue from the stop');
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => !getRunCtx(state.currentSession.id) && state.currentSession.messages.at(-1)?.content?.includes('SECOND_TURN_DONE'));
    assert.equal(await page.evaluate(() => state.currentSession.openCodeSessionId), stopped[0].session);
    console.log('PASS dropped completion recovered once and next message completed in the same kernel session');
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.promises.rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
