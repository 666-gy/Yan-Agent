'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { _electron } = require('playwright');

const root = path.resolve(__dirname, '..');
const data = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-scheduled-blank-'));
const requests = [];
let app;

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET') {
    res.end(JSON.stringify({ data: [{ id: 'fixture', object: 'model' }] }));
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  requests.push(JSON.parse(raw));
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta, finish = null) => res.write(
    `data: ${JSON.stringify({ id: 'fixture', model: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  );
  send({ role: 'assistant', content: '该玩游戏了！' });
  send({}, 'stop');
  res.end('data: [DONE]\n\n');
});

(async () => {
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    app = await _electron.launch({
      executablePath: require('electron'),
      args: [root],
      cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: data }
    });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);

    const created = await page.evaluate(async baseUrl => {
      window.YanStartupHello?.skip?.();
      const saved = await api.connectionsSave({
        name: 'Scheduled blank fixture',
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
      const task = await api.createScheduledTask({
        description: '提醒我玩游戏',
        workspace: '',
        modelSelection: { providerId: '', supplierId: '', modelId: '', name: '' },
        effort: 'medium',
        frequency: 'daily',
        hour: 9,
        minute: 0
      });
      showMainPage('scheduled-tasks');
      await refreshScheduledTasks();
      return { task, model };
    }, `http://127.0.0.1:${server.address().port}/v1`);

    assert.equal(created.task.workspace, '');
    assert.equal(created.task.modelSelection.modelId, '');

    // No session exists yet. Clicking the row must open the normal right-side
    // task page and attach a session to this same task, never create a second
    // scheduled task or require confirming the edit dialog.
    await page.locator(`[data-scheduled-task-id="${created.task.id}"]`).click();
    await page.waitForFunction(taskId => (
      state.currentSession?.scheduledTaskId === taskId
      && !document.querySelector('#pageChat')?.classList.contains('hidden')
    ), created.task.id);
    assert.equal(await page.evaluate(() => document.querySelector('#scheduledTaskDialog')?.open), false);
    const opened = await page.evaluate(async taskId => ({
      task: await api.getScheduledTask(taskId),
      tasks: await api.listScheduledTasks(),
      messages: state.currentSession.messages.map(message => ({
        role: message.role,
        content: message.content,
        scheduledTask: message.scheduledTask || null
      }))
    }), created.task.id);
    assert.equal(opened.tasks.length, 1, 'opening the task must not create a duplicate task');
    assert.ok(opened.task.sessionId, 'the existing task must gain the created session');
    assert.equal(opened.messages[0].content, '提醒我玩游戏');
    assert.match(opened.messages[1].content, /你的定时任务：提醒我玩游戏已建好。/);
    assert.equal(opened.messages[1].scheduledTask.id, created.task.id);

    const result = await page.evaluate(async taskId => {
      const task = await api.getScheduledTask(taskId);
      return runScheduledTask(task, { scheduledAt: Date.now(), trigger: 'manual' });
    }, created.task.id);
    assert.equal(result.ok, true, result.error);
    assert.ok(requests.some(body => JSON.stringify(body.messages).includes('<yan-scheduled-task-execution>')));
    assert.equal(await page.evaluate(() => state.currentSession.modelSelection.modelId), 'fixture');
    const after = await page.evaluate(async id => api.getScheduledTask(id), created.task.id);
    assert.equal(after.lastRunStatus, 'success');
    assert.ok(after.sessionId);
    console.log('PASS: agent-created task opens the right-side task page without duplication and runs via the default model');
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
