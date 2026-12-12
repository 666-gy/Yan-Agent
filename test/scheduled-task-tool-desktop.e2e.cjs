'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright');

const appRoot = path.resolve(__dirname, '..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-schedule-tool-desktop-'));
let app;
let created = false;
const requests = [];

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.end(JSON.stringify({ data: [{ id: 'fixture', object: 'model' }] }));
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta, finish = null) => res.write(
    `data: ${JSON.stringify({ id: 'fixture', model: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  );
  const tools = (body.tools || []).map(tool => tool.function?.name).filter(Boolean);
  if (tools.includes('yan_schedule_create_task') && !created) {
    created = true;
    send({
      role: 'assistant',
      tool_calls: [{
        index: 0,
        id: 'schedule_create',
        type: 'function',
        function: {
          name: 'yan_schedule_create_task',
          arguments: JSON.stringify({
            description: '提醒我玩游戏',
            frequency: 'daily',
            hour: 9,
            minute: 0
          })
        }
      }]
    });
    send({}, 'tool_calls');
  } else if (tools.includes('yan_schedule_connect') && !tools.includes('yan_schedule_create_task')) {
    send({
      role: 'assistant',
      tool_calls: [{
        index: 0,
        id: 'schedule_connect',
        type: 'function',
        function: { name: 'yan_schedule_connect', arguments: '{}' }
      }]
    });
    send({}, 'tool_calls');
  } else {
    send({ role: 'assistant', content: '已创建每日 09:00 的定时任务「提醒我玩游戏」。' });
    send({}, 'stop');
  }
  res.end('data: [DONE]\n\n');
});

(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    app = await _electron.launch({
      executablePath: require('electron'),
      args: [appRoot],
      cwd: appRoot,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: data }
    });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.evaluate(() => window.YanStartupHello?.skip?.());
    await page.locator('#yanStartupHello').waitFor({ state: 'detached', timeout: 5000 }).catch(() => {});
    await page.evaluate(async ({ baseUrl, workspace }) => {
      const saved = await api.connectionsSave({
        name: 'Scheduled tool fixture',
        apiKey: 'fixture',
        baseUrl,
        preset: 'openai',
        apiFormat: 'openai',
        customModels: ['fixture'],
        modelFlags: { fixture: { enabled: true } }
      });
      if (!saved.ok) throw new Error(saved.error);
      const model = (await api.listQuickModels()).models.find(item => item.id === 'fixture');
      state.config = await api.setModelRole(model.providerId, model.id, 'text', model.supplierId);
      renderModelBadge();
      await loadSession((await api.createSession(true, workspace)).id);
      window.__scheduleComplete = null;
      api.onOpenCodeCompleted(detail => { window.__scheduleComplete = detail; });
    }, { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, workspace: data });

    await page.evaluate(() => {
      setComposerText('创建一个每天 9 点提醒我玩游戏的定时任务');
      updateSendState();
    });
    await page.locator('#sendBtn').click();
    await page.waitForFunction(() => !!window.__scheduleComplete, { timeout: 60000 });
    const result = await page.evaluate(() => window.__scheduleComplete.result);
    assert.equal(result.status, 'done', JSON.stringify(result));
    assert.match(JSON.stringify(result), /定时任务/);
    assert.equal(await page.locator('#agentPermissionPanel:not(.hidden)').count(), 0);

    const tasks = await page.evaluate(async () => api.listScheduledTasks());
    assert.equal(tasks.length, 1, JSON.stringify(tasks));
    const task = tasks[0];
    assert.equal(task.description, '提醒我玩游戏');
    assert.equal(task.title, '提醒我玩游戏');
    assert.equal(task.workspace, '');
    assert.equal(task.modelSelection.modelId, '');
    assert.equal(task.effort, 'medium');
    assert.equal(task.frequency, 'daily');
    assert.equal(task.hour, 9);
    assert.equal(task.minute, 0);
    assert.equal(task.status, 'active');
    assert.ok(requests.some(body => JSON.stringify(body.messages).includes('提醒我玩游戏')));
    console.log('PASS real desktop chat -> yan_schedule connect -> create task with blank workspace/model');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await app?.close().catch(() => {});
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(data, { recursive: true, force: true });
  }
})();
