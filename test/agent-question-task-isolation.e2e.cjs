'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');

const appRoot = path.resolve(__dirname, '..');
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yan-question-task-isolation-'));
const evidenceDir = path.join(appRoot, '.yanagent', 'evidence');

(async () => {
  let application;
  try {
    application = await electron.launch({
      executablePath: require('electron'),
      args: [appRoot],
      cwd: appRoot,
      env: {
        ...process.env,
        YAN_E2E_MODE: '1',
        YAN_E2E_USER_DATA_DIR: userDataDir
      }
    });
    const page = await application.firstWindow();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => (
      window.__YAN_APP_READY__
      && typeof requestAgentQuestion === 'function'
      && typeof loadSession === 'function'
      && typeof createRunCtx === 'function'
    ));
    await page.locator('#yanStartupHello').waitFor({ state: 'detached', timeout: 5000 }).catch(async () => {
      await page.evaluate(() => {
        document.querySelector('#yanStartupHello')?.remove();
        document.querySelector('#app')?.removeAttribute('inert');
      });
    });

    const ids = await page.evaluate(async () => {
      const a = await api.createSession(true, '');
      a.messages = [{ role: 'user', content: 'task A' }];
      await api.saveSession(a);
      const b = await api.createSession(true, '');
      b.messages = [{ role: 'user', content: 'task B' }];
      await api.saveSession(b);
      await refreshSessions();
      return { a: a.id, b: b.id };
    });

    await page.evaluate(id => loadSession(id), ids.b);
    await page.evaluate(() => setComposerText('B draft stays'));
    assert.equal(await page.evaluate(() => state.currentSession.id), ids.b);

    // Scenario 0: the real event entry point must queue A's question without
    // switching the visible task away from B.
    await page.evaluate(({ a }) => {
      const runCtx = createRunCtx(a, true, '');
      runCtx.openCodeHandledRequests = new Set();
      window.__eventRunA = runCtx;
      applyOpenCodeEvent(runCtx, {
        type: 'question.asked',
        data: {
          id: 'ask-a-event',
          questions: [{ header: 'A', question: '事件入口的问题', options: [{ label: '好的' }] }]
        }
      });
    }, ids);
    await page.waitForFunction(
      id => agentQuestionForSession(id)?.requestId === 'ask-a-event',
      ids.a
    );
    assert.equal(await page.evaluate(() => state.currentSession.id), ids.b);
    assert.equal(await page.locator('#agentPermissionPanel').evaluate(panel => panel.classList.contains('hidden')), true);
    assert.equal(await page.evaluate(() => getComposerText()), 'B draft stays');
    await page.evaluate(id => {
      settleAgentQuestion({ cancelled: true }, { silent: true, request: agentQuestionForSession(id) });
    }, ids.a);
    assert.equal(await page.evaluate(id => agentQuestionForSession(id), ids.a), null);

    // Scenario 1: A asks while B is in front. B's composer and panel must not
    // be touched, and A's question must stay queued on A.
    await page.evaluate(({ a }) => {
      const runCtx = createRunCtx(a, true, '');
      runCtx.openCodeHandledRequests = new Set();
      window.__runA = runCtx;
      window.__askA = requestAgentQuestion({
        requestId: 'ask-a-background',
        sessionId: a,
        questions: [{ header: 'A', question: 'A 任务的问题', options: [{ label: '继续 A' }] }]
      }, runCtx);
    }, ids);

    const backgroundState = await page.evaluate(({ a, b }) => ({
      current: state.currentSession?.id,
      panelHidden: document.querySelector('#agentPermissionPanel').classList.contains('hidden'),
      questionPending: document.querySelector('#chatMainColumn').classList.contains('question-pending'),
      permissionPending: document.querySelector('#chatMainColumn').classList.contains('permission-pending'),
      rendered: agentQuestionRequest?.sessionId || '',
      queuedA: agentQuestionForSession(a)?.requestId || '',
      queuedB: agentQuestionForSession(b)?.requestId || '',
      composer: getComposerText()
    }), ids);
    assert.equal(backgroundState.current, ids.b, JSON.stringify(backgroundState));
    assert.equal(backgroundState.panelHidden, true, 'A background ask must not paint B panel');
    assert.equal(backgroundState.questionPending, false);
    assert.equal(backgroundState.permissionPending, false);
    assert.equal(backgroundState.rendered, '');
    assert.equal(backgroundState.queuedA, 'ask-a-background');
    assert.equal(backgroundState.queuedB, '');
    assert.equal(backgroundState.composer, 'B draft stays');

    // B's own question may use the surface; A's queued question stays intact.
    await page.evaluate(b => {
      window.__askB = requestAgentQuestion({
        requestId: 'ask-b-foreground',
        sessionId: b,
        questions: [{ header: 'B', question: 'B 任务的问题', options: [{ label: '继续 B' }] }]
      }, createRunCtx(b, true, ''));
    }, ids.b);
    await page.locator('#agentPermissionPanel[data-mode="question"]:not(.hidden)').waitFor();
    assert.equal(await page.locator('#agentPermissionTitle').textContent(), 'B 任务的问题');
    assert.equal(await page.evaluate(id => agentQuestionForSession(id)?.requestId || '', ids.a), 'ask-a-background');

    await page.locator('.agent-question-option').first().click();
    assert.deepEqual(
      await page.evaluate(async () => window.__askB),
      { answers: [['继续 B']], reject: false, cancelled: false }
    );
    assert.equal(await page.locator('#agentPermissionPanel').evaluate(panel => panel.classList.contains('hidden')), true);
    assert.equal(await page.evaluate(() => getComposerText()), 'B draft stays');

    // Scenario 2: opening A shows A's queued question; answering it resolves
    // only A's request and leaves B's draft intact when switching back.
    await page.evaluate(id => loadSession(id), ids.a);
    await page.locator('#agentPermissionPanel[data-mode="question"]:not(.hidden)').waitFor();
    assert.equal(await page.locator('#agentPermissionTitle').textContent(), 'A 任务的问题');
    await page.locator('.agent-question-option').first().click();
    assert.deepEqual(
      await page.evaluate(async () => window.__askA),
      { answers: [['继续 A']], reject: false, cancelled: false }
    );
    await page.evaluate(id => loadSession(id), ids.b);
    assert.equal(await page.locator('#agentPermissionPanel').evaluate(panel => panel.classList.contains('hidden')), true);
    assert.equal(await page.evaluate(() => getComposerText()), 'B draft stays');

    // Scenario 3: leaving a task with a visible question hides the surface but
    // never answers it; coming back restores the same pending question.
    await page.evaluate(id => loadSession(id), ids.a);
    await page.evaluate(a => {
      window.__askA2 = requestAgentQuestion({
        requestId: 'ask-a-restore',
        sessionId: a,
        questions: [{ header: 'A', question: '切走再回来的问题', options: [{ label: '保留' }] }]
      }, window.__runA);
    }, ids.a);
    await page.locator('#agentPermissionPanel[data-mode="question"]:not(.hidden)').waitFor();
    await page.evaluate(id => loadSession(id), ids.b);
    assert.equal(await page.locator('#agentPermissionPanel').evaluate(panel => panel.classList.contains('hidden')), true);
    assert.equal(await page.evaluate(() => document.querySelector('#chatMainColumn').classList.contains('permission-pending')), false);
    assert.equal(await page.evaluate(() => document.querySelector('#chatMainColumn').classList.contains('question-pending')), false);
    assert.equal(await page.evaluate(id => agentQuestionForSession(id)?.requestId || '', ids.a), 'ask-a-restore');
    assert.equal(await page.evaluate(() => getComposerText()), 'B draft stays');
    await page.evaluate(id => loadSession(id), ids.a);
    await page.locator('#agentPermissionPanel[data-mode="question"]:not(.hidden)').waitFor();
    assert.equal(await page.locator('#agentPermissionTitle').textContent(), '切走再回来的问题');
    await page.locator('.agent-question-option').first().click();
    assert.deepEqual(
      await page.evaluate(async () => window.__askA2),
      { answers: [['保留']], reject: false, cancelled: false }
    );

    fs.mkdirSync(evidenceDir, { recursive: true });
    await page.screenshot({ path: path.join(evidenceDir, 'agent-question-task-isolation.png') });
    assert.deepEqual(pageErrors, []);
    console.log(JSON.stringify({ ok: true, ids, backgroundState }));
  } finally {
    await application?.close().catch(() => {});
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
