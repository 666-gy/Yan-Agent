const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { _electron: electron } = require('playwright');

const root = path.resolve(__dirname, '..');
const scratch = path.join(root, '.yanagent');
fs.mkdirSync(scratch, { recursive: true });
const userData = fs.mkdtempSync(path.join(scratch, 'agent-library-test-'));

(async () => {
  let app;
  try {
    app = await electron.launch({
      executablePath: require('electron'), args: [root], cwd: root,
      env: { ...process.env, YAN_E2E_MODE: '1', YAN_E2E_USER_DATA_DIR: userData },
    });
    const page = await app.firstWindow();
    await page.waitForFunction(() => window.__YAN_APP_READY__);
    await page.locator('#yanStartupHello').waitFor({ state: 'detached', timeout: 5000 }).catch(async () => {
      await page.evaluate(() => {
        document.querySelector('#yanStartupHello')?.remove();
        document.querySelector('#app')?.removeAttribute('inert');
      });
    });
    const navs = await page.locator('#appRail [data-nav]').evaluateAll(nodes => nodes.map(node => node.dataset.nav));
    const index = navs.indexOf('agent-library');
    assert.equal(navs[index - 1], 'plugins');
    assert.equal(navs[index + 1], 'code-review');
    assert.deepEqual(await page.locator('#agentLibraryNavBtn svg').evaluateAll(nodes => nodes.map(node => node.dataset.keylineIcon)), ['library-big', 'library-big']);
    await page.evaluate(async () => {
      state.config = await api.setConfig({ customAgents: [
        { id: 'custom-library-test', name: '资料整理 <助手>', description: '列表测试', systemPrompt: '# 整理资料\n\n**要求**\n\n- 保留原文\n- 核对来源\n\n```js\nconst value = "<safe>";\n```\n\n<script>window.promptInjected = true</script>', tools: [] },
        { id: 'custom-library-second', name: '代码检查', description: '列表测试', systemPrompt: '检查代码', tools: ['read'] },
      ], mcpServers: [
        { id: 'mcp_e2e_external', name: 'E2E External', description: '测试外部 MCP', enabled: false, command: '', args: [], tools: [{ name: 'search', description: '搜索外部数据' }] },
      ] });
    });
    for (const open of [false, true]) {
      await page.evaluate(open => setLeftSidebarOpen(open), open);
      await page.locator('#agentLibraryNavBtn').click();
      assert.equal(await page.locator('#pageAgentLibrary').isVisible(), true);
      await page.waitForFunction(() => document.querySelectorAll('#agentLibraryList .agent-library-row').length === 2);
      assert.deepEqual(await page.locator('.agent-library-row span').allTextContents(), ['资料整理 <助手>', '代码检查']);
      assert.equal(await page.locator('.agent-library-row svg[data-keyline-icon="planet"]').count(), 2);
      assert.equal(await page.locator('#agentLibraryList [role="button"][tabindex="0"]').count(), 2);
      assert.equal(await page.locator('#pageAgentLibrary .workbench-empty-copy').textContent(), '管理或移除你创建的智能体');
      assert.equal(await page.locator('#pageAgentLibrary .workbench-empty-visual svg').getAttribute('data-keyline-icon'), 'library-big');
      const centered = await page.locator('#pageAgentLibrary').evaluate(el => {
        const page = el.getBoundingClientRect();
        const stage = el.querySelector('.workbench-empty-stage').getBoundingClientRect();
        const icon = el.querySelector('.workbench-empty-visual svg').getBoundingClientRect();
        const copy = el.querySelector('.workbench-empty-copy').getBoundingClientRect();
        return Math.abs(stage.height - page.height) < 2
          && Math.abs(icon.x + icon.width / 2 - page.x - page.width / 2) < 2
          && copy.top > icon.bottom;
      });
      assert.equal(centered, true);
      assert.equal(await page.locator('.sidebar-brand-name').textContent(), '智能体库');
      assert.equal(await page.locator('#agentLibraryNavBtn').getAttribute('aria-current'), 'page');
      assert.equal(await page.locator('#agentLibraryNavBtn .rail-icon-fill').evaluate(el => getComputedStyle(el).display), 'block');
      assert.equal(await page.locator('#app').evaluate(el => el.classList.contains('sidebar-hidden')), !open);
      for (const selector of ['#pageChat', '#pagePlugins', '#pageCodeReview', '#pageScheduledTasks', '#sidebarTasksPanel', '#agentSidebarNav', '#customizationSidebarNav', '#codeReviewSidebarPanel', '#scheduledTasksSidebarPanel']) {
        assert.equal(await page.locator(selector).isVisible(), false, selector);
      }
      await page.locator('#appRail [data-nav="tasks"]').click();
      assert.equal(await page.locator('#pageAgentLibrary').isVisible(), false);
      assert.equal(await page.locator('#pageChat').isVisible(), true);
      assert.equal(await page.locator('#agentLibraryNavBtn .rail-icon-stroke').evaluate(el => getComputedStyle(el).display), 'block');
    }
    await page.locator('#agentLibraryNavBtn').click();
    await page.locator('#appRail [data-nav="plugins"]').click();
    assert.equal(await page.locator('#pageAgentLibrary').isVisible(), false);
    assert.equal(await page.locator('#pagePlugins').isVisible(), true);
    await page.locator('#agentLibraryNavBtn').click();
    await page.waitForFunction(() => document.querySelectorAll('.agent-library-row').length === 2);
    await page.evaluate(() => {
      state.config.customAgents.push({ id: 'standard', name: '内置模式' });
      renderAgentLibrarySidebar();
    });
    assert.equal(await page.locator('.agent-library-row').count(), 2);
    const row = page.locator('.agent-library-row').first();
    await row.hover();
    const style = await row.evaluate(el => {
      const css = getComputedStyle(el);
      const parent = el.parentElement.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return { radius: css.borderRadius, cursor: css.cursor, background: css.backgroundColor, aligned: rect.x === parent.x && Math.abs(rect.width - parent.width) < 1 };
    });
    assert.equal(style.radius, '0px');
    assert.equal(style.cursor, 'pointer');
    assert.equal(style.aligned, true);
    assert.notEqual(style.background, 'rgba(0, 0, 0, 0)');
    await row.click();
    assert.equal(await page.evaluate(() => currentMainPage), 'agent-library');
    assert.equal(await page.locator('#agentLibraryName').textContent(), '资料整理 <助手>');
    assert.equal(await page.locator('#agentLibraryDescription').textContent(), '列表测试');
    assert.equal(await page.locator('#agentLibraryPrompt h1').textContent(), '整理资料');
    assert.equal(await page.locator('#agentLibraryPrompt strong').textContent(), '要求');
    assert.equal(await page.locator('#agentLibraryPrompt li').count(), 2);
    assert.ok((await page.locator('#agentLibraryPrompt pre').textContent()).includes('const value = "<safe>";'));
    assert.equal(await page.locator('#agentLibraryPrompt script').count(), 0);
    assert.equal(await page.locator('#agentLibraryToggleView').isEnabled(), true);
    assert.equal(await page.locator('#agentLibraryCloseDetail').isVisible(), true);
    assert.equal(await page.locator('#agentLibraryCloseDetail').getAttribute('aria-label'), '关闭智能体详情');
    const closeStyle = await page.locator('#agentLibraryCloseDetail').evaluate(el => ({ width: el.offsetWidth, height: el.offsetHeight, radius: getComputedStyle(el).borderRadius }));
    assert.equal(closeStyle.width, closeStyle.height);
    assert.notEqual(closeStyle.radius, '0px');
    await page.locator('#agentLibraryCloseDetail').click();
    assert.equal(await page.locator('#pageAgentLibrary .workbench-empty-stage').isVisible(), true);
    assert.equal(await page.locator('#agentLibraryContent').isVisible(), false);
    assert.equal(await page.evaluate(() => selectedLibraryAgentId), '');
    assert.equal(await page.locator('.agent-library-row[aria-current="true"]').count(), 0);
    await row.click();
    assert.equal(await page.locator('#agentLibraryName').textContent(), '资料整理 <助手>');
    await page.locator('.agent-library-row').nth(1).click();
    assert.equal(await page.locator('#agentLibraryPrompt').textContent(), '检查代码');
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('#agentLibraryToggleView').click();
    await page.waitForFunction(() => document.querySelector('#agentLibraryTools [data-tool-kind="tool"]'));
    assert.equal(await page.locator('#agentLibraryPromptTitle').textContent(), '工具暴露');
    assert.equal(await page.locator('.agent-tool-card').count(), 1);
    assert.equal(await page.locator('#agentLibraryTools .skill-card-name').textContent(), 'read');
    const grouped = await page.evaluate(async () => {
      const config = await api.getConfig();
      const agent = config.customAgents.find(item => item.id === 'custom-library-second');
      agent.tools = ['read', 'yan_browser_browser_click', 'yan_browser_browser_observe', 'yan_skills_read_skill'];
      await api.setConfig({ customAgents: config.customAgents });
      return api.getCustomAgentExposure(agent.id);
    });
    assert.deepEqual(grouped.filter(row => row.kind === 'mcp').map(row => row.id).sort(), ['yan_browser', 'yan_skills']);
    assert.equal(grouped.filter(row => row.kind === 'tool').length, 1);
    assert.ok(grouped.find(row => row.id === 'yan_browser').description.length > 10);
    assert.equal(grouped.filter(row => row.kind === 'skill').length, 0);
    assert.equal(grouped.filter(row => row.kind === 'mcp').map(row => row.id).sort().join(','), 'yan_browser,yan_skills');
    for (const [kind, icon] of [['tool', 'wrench']]) {
      assert.ok(await page.locator(`#agentLibraryTools [data-tool-kind="${kind}"] svg[data-keyline-icon="${icon}"]`).count() > 0);
    }
    assert.equal(await page.locator('#agentLibraryTools button:not(:disabled)').count(), 0);
    const cards = page.locator('.agent-tool-card');
    assert.equal(await page.locator('#agentLibraryTools').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 2);
    assert.equal(await page.locator('.agent-tool-card .skill-card-desc').first().evaluate(el => getComputedStyle(el).textOverflow), 'ellipsis');
    await page.locator('#agentLibraryToggleView').click();
    assert.equal(await page.locator('#agentLibraryPrompt').isVisible(), true);
    await row.click();
    assert.equal(await page.locator('#pageAgentLibrary .workbench-empty-stage').isVisible(), false);
    const promptFile = path.join(userData, 'YanData', 'agent-prompts', 'custom-library-test.md');
    assert.equal(fs.existsSync(promptFile), true);
    assert.ok(fs.readFileSync(promptFile, 'utf8').includes('# 整理资料'));
    await app.evaluate(({ shell }) => {
      global.__yanRevealedPrompts = [];
      shell.showItemInFolder = filePath => { global.__yanRevealedPrompts.push(filePath); };
    });
    assert.equal(await page.locator('.agent-library-pill-group > button').count(), 2);
    assert.equal(await page.locator('.agent-library-pill-group').evaluate(el => getComputedStyle(el).borderRadius), '999px');
    assert.equal(await page.locator('#agentLibraryEditPrompt').isEnabled(), true);
    assert.equal(await page.locator('#agentLibraryEditPrompt span').textContent(), '修改系统提示词');
    assert.equal(await page.locator('#agentLibraryEditTools').isEnabled(), true);
    assert.equal(await page.locator('#agentLibraryEditTools span').textContent(), '调整工具暴露');
    assert.equal(await page.locator('#agentLibraryEditPrompt svg').getAttribute('data-keyline-icon'), 'folder-open');
    assert.equal(await page.locator('#agentLibraryEditTools svg').getAttribute('data-keyline-icon'), 'wrench');
    const actionEvidence = path.join(scratch, 'evidence');
    fs.mkdirSync(actionEvidence, { recursive: true });
    await page.screenshot({ path: path.join(actionEvidence, 'agent-library-prompt-actions.png') });
    await page.locator('#agentLibraryEditPrompt').click();
    let revealed = [];
    for (let attempt = 0; attempt < 60 && revealed.length === 0; attempt += 1) {
      revealed = await app.evaluate(() => global.__yanRevealedPrompts || []);
      if (revealed.length === 0) await page.waitForTimeout(50);
    }
    assert.equal(revealed.length, 1);
    assert.equal(revealed[0], promptFile);
    fs.writeFileSync(promptFile, '# 手动修改\n\n新的提示词\n', 'utf8');
    const editedPrompt = await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-test').systemPrompt);
    assert.equal(editedPrompt, '# 手动修改\n\n新的提示词');
    await page.locator('.agent-library-row').nth(1).click();
    await page.locator('#agentLibraryEditTools').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === true);
    assert.equal(await page.locator('#agentToolsTitle').textContent(), '更改工具暴露');
    assert.equal(await page.locator('#agentToolsCloseBtn').isVisible(), true);
    assert.equal(await page.locator('.agent-tools-tab[aria-selected="true"] span').textContent(), 'Tools');
    assert.equal(await page.locator('.agent-tools-tab').count(), 2);
    assert.equal(await page.locator('#agentToolsPanel').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length), 2);
    const toolRow = page.locator('#agentToolsPanel .agent-tools-row').first();
    assert.equal(await toolRow.evaluate(el => getComputedStyle(el).borderRadius), '0px');
    assert.equal(await toolRow.locator('.agent-tools-name').count(), 1);
    assert.equal(await toolRow.locator('.agent-tools-desc').evaluate(el => getComputedStyle(el).textOverflow), 'ellipsis');
    assert.equal(await toolRow.locator('input.switch').count(), 1);
    assert.equal(await page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="bash_status"]').count(), 1);
    assert.equal(await page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="workflow_plan"]').count(), 1);
    assert.equal(await page.locator('#agentToolsConfirmBtn').evaluate(el => getComputedStyle(el).borderRadius), '999px');
    assert.equal(await page.locator('#agentToolsCancelBtn').evaluate(el => getComputedStyle(el).borderRadius), '999px');
    await page.screenshot({ path: path.join(actionEvidence, 'agent-tools-dialog-tools.png') });
    await page.locator('#agentToolsTabMcp').click();
    const browserRow = page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="yan_browser"]');
    assert.equal(await browserRow.count(), 1);
    assert.equal(await browserRow.locator('.switch').isChecked(), true);
    assert.equal(await browserRow.locator('.switch').evaluate(el => el.indeterminate), false);
    await page.screenshot({ path: path.join(actionEvidence, 'agent-tools-dialog-mcp.png') });
    const originalTools = await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools.slice().sort());
    await page.locator('#agentToolsCancelBtn').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === false);
    assert.deepEqual(await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools.slice().sort()), originalTools);
    await page.locator('#agentLibraryEditTools').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === true);
    await page.locator('#agentToolsConfirmBtn').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === false);
    assert.deepEqual(await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools.slice().sort()), originalTools);
    await page.locator('#agentLibraryEditTools').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === true);
    const writeSwitch = page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="write"] .switch');
    assert.equal(await writeSwitch.isChecked(), false);
    await writeSwitch.check();
    await page.locator('#agentToolsConfirmBtn').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === false);
    let savedTools = await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools);
    assert.ok(savedTools.includes('write'));
    assert.ok(savedTools.includes('yan_browser_browser_click'));
    assert.equal(savedTools.includes('yan_browser_browser_fill'), false);
    await page.locator('#agentLibraryEditTools').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === true);
    await page.locator('#agentToolsTabMcp').click();
    await page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="yan_browser"] .switch').uncheck();
    await page.locator('#agentToolsConfirmBtn').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === false);
    savedTools = await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools);
    assert.equal(savedTools.some(id => id.startsWith('yan_browser_')), false);
    assert.ok(savedTools.includes('yan_skills_read_skill'));
    await page.locator('#agentLibraryEditTools').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === true);
    await page.locator('#agentToolsTabMcp').click();
    const externalRow = page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="mcp_e2e_external"]');
    assert.equal(await externalRow.count(), 1);
    assert.equal(await externalRow.locator('.switch').isEnabled(), true);
    await externalRow.locator('.switch').check();
    await page.locator('#agentToolsConfirmBtn').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === false);
    savedTools = await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools);
    assert.ok(savedTools.includes('mcp_e2e_external_search'));
    await page.locator('#agentLibraryEditTools').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === true);
    await page.locator('#agentToolsTabMcp').click();
    await page.locator('#agentToolsPanel .agent-tools-row[data-tool-id="mcp_e2e_external"] .switch').uncheck();
    await page.locator('#agentToolsConfirmBtn').click();
    await page.waitForFunction(() => document.querySelector('#agentToolsDialog')?.open === false);
    savedTools = await page.evaluate(async () => (await api.getConfig()).customAgents.find(agent => agent.id === 'custom-library-second').tools);
    assert.equal(savedTools.some(id => id.startsWith('mcp_e2e_external_')), false);
    const cacheResult = await page.evaluate(async () => api.cacheMcpTools('mcp_e2e_external', [{ name: 'search', description: '缓存后的描述' }]));
    assert.equal(cacheResult.ok, true);
    const cachedTools = await page.evaluate(async () => (await api.getCustomAgentToolCatalog('custom-library-second')).mcpServers.find(server => server.id === 'mcp_e2e_external').tools);
    assert.equal(cachedTools[0].description, '缓存后的描述');
    if (await page.locator('#agentLibraryPromptTitle').textContent() !== '工具暴露') await page.locator('#agentLibraryToggleView').click();
    await page.waitForFunction(() => document.querySelectorAll('#agentLibraryTools .agent-tool-card').length === 3);
    assert.equal(await page.locator('#agentLibraryTools [data-tool-kind="mcp"] .skill-card-name').textContent(), 'Yan Skills');
    assert.equal(await page.locator('#agentLibraryTools .agent-tool-card').count(), 3);
    await page.setViewportSize({ width: 760, height: 760 });
    const pillFits = await page.locator('.agent-library-pill-group').evaluate(el => {
      const group = el.getBoundingClientRect();
      const heading = el.closest('.code-review-pr-heading').getBoundingClientRect();
      return group.width > 0 && group.width <= heading.width + 1 && el.querySelectorAll(':scope > button').length === 2;
    });
    assert.equal(pillFits, true);
    assert.equal(await page.locator('#pageAgentLibrary').evaluate(el => el.scrollWidth > el.clientWidth), false);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('.agent-library-row').first().click();
    const historyId = await page.evaluate(async () => {
      const session = await api.createSession(true);
      session.agentPreset = 'custom-library-test';
      await api.saveSession(session);
      return session.id;
    });
    await page.locator('#agentLibraryRemove').click();
    assert.equal(await page.locator('#genericConfirmModal').isVisible(), true);
    await page.locator('#genericConfirmCancel').click();
    assert.equal(await page.locator('.agent-library-row').count(), 2);
    await page.locator('#agentLibraryRemove').click();
    await page.locator('#genericConfirmAccept').click();
    await page.waitForFunction(() => document.querySelectorAll('.agent-library-row').length === 1);
    assert.equal(await page.locator('#pageAgentLibrary .workbench-empty-stage').isVisible(), true);
    assert.equal(await page.locator('#agentLibraryContent').isVisible(), false);
    const stored = await page.evaluate(async id => ({ config: (await api.getConfig()).customAgents, session: await api.getSession(id) }), historyId);
    assert.equal(stored.config.some(agent => agent.id === 'custom-library-test'), false);
    assert.equal(fs.existsSync(promptFile), false);
    assert.equal(stored.session.agentPreset, 'standard');
    assert.equal(await page.locator('[data-preset="custom-library-test"]').count(), 0);
    await page.setViewportSize({ width: 760, height: 760 });
    assert.equal(await page.locator('#pageAgentLibrary').evaluate(el => el.scrollWidth > el.clientWidth), false);
    const evidence = path.join(scratch, 'evidence');
    fs.mkdirSync(evidence, { recursive: true });
    await page.screenshot({ path: path.join(evidence, 'agent-library-narrow.png') });
    // Code Mode may create an agent without a renderer tool-completion event.
    const dataDir = path.join(userData, 'YanData');
    const agent = { id: 'custom-whale', name: '大肥鱼', description: '鲸鱼娘梗图', systemPrompt: '按角色模板生图', tools: ['yan_media_generate_image'] };
    const request = { jsonrpc: '2.0', method: 'tools/call', id: 1, params: { name: 'create_agent', arguments: agent } };
    const receipt = require('node:child_process').execFileSync(process.execPath, [path.join(root, 'lib/yan-skills-mcp.js')], {
      input: JSON.stringify(request) + '\n', encoding: 'utf8', windowsHide: true,
      env: { ...process.env, YAN_SKILLS_DATA_DIR: dataDir, YAN_SKILLS_ROOT: path.join(dataDir, 'skills'), YAN_SKILLS_CONFIG_PATH: path.join(dataDir, 'config.json') }
    });
    assert.equal(JSON.parse(receipt).result.structuredContent.ok, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => showMainPage('chat'));
    await page.locator('#agentPresetButton').click();
    await page.locator('#agentPresetMenu [data-preset="custom-whale"]').click();
    await page.waitForFunction(() => state.currentSession?.agentPreset === 'custom-whale' && !document.querySelector('#agentPresetButton').disabled);
    assert.equal(await page.locator('#agentPresetLabel').textContent(), agent.name);
    console.log('PASS: agent detail, description, cancel/confirm removal, persisted deletion, historical standard fallback, menu removal and navigation');
  } finally {
    if (app) await app.close();
    fs.rmSync(userData, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
