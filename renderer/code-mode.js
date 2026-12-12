'use strict';

window.YanCodeMode = (() => {
  const rows = new WeakMap();
  let viewer;
  let owner;
  let displayed;

  const traceOf = (call, result) => result?.metadata?.yanCodeMode || call.codeModeTrace;
  function fromCall(call, result, runStatus) {
    return {
      type: 'code_mode', openCodeKey: 'code-mode:' + call.callId,
      code: call.args?.code || '', trace: traceOf(call, result),
      output: result?.output, status: result?.interrupted ? 'interrupted' : result
        ? (result.ok === false ? 'error' : 'completed') : runStatus === 'working' ? 'running' : 'interrupted'
    };
  }

  // Reuse the normal tool projections for work statistics and interactive artifacts.
  function childTimeline(timeline, accepts, keepBatch = false) {
    if (!timeline.some(item => item.type === 'tool_call' && item.name === 'yan_code_mode')) return timeline;
    const results = new Map(timeline.filter(item => item.type === 'tool_result').map(item => [item.callId, item]));
    return timeline.flatMap(item => {
      if (item.type !== 'tool_call' || item.name !== 'yan_code_mode') return [item];
      const nested = [];
      for (const call of traceOf(item, results.get(item.callId))?.calls || []) {
        if (accepts && !accepts(call.tool)) continue;
        const base = { callId: call.id, name: call.tool, stage: item.stage };
        nested.push({ ...base, type: 'tool_call', args: call.input, startedAt: call.startedAt });
        if (call.status !== 'running') nested.push({ ...base, type: 'tool_result',
          ok: call.status === 'completed', interrupted: call.status === 'interrupted',
          output: call.text ?? call.output ?? call.error, metadata: call.metadata, completedAt: call.endedAt });
      }
      return keepBatch || !nested.length ? [item, ...nested] : nested;
    });
  }

  function create() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'code-mode-row';
    button.setAttribute('aria-haspopup', 'dialog');
    button.innerHTML = '<span class="code-mode-grip" aria-hidden="true"></span><span>Js</span>';
    button.addEventListener('click', () => {
      if (!viewer) createViewer();
      owner = button;
      displayed = null;
      draw(rows.get(button));
      viewer.showModal();
    });
    return button;
  }

  function createViewer() {
    viewer = document.createElement('dialog');
    viewer.className = 'code-mode-viewer';
    viewer.setAttribute('aria-labelledby', 'codeModeRawTitle');
    viewer.innerHTML = '<header><h2 id="codeModeRawTitle">模型原始返回</h2><button type="button" class="code-mode-close" aria-label="关闭" autofocus>×</button></header><div class="code-mode-scroll"><div class="code-mode-source"></div><section class="code-mode-receipts"><h3>工具调用与返回</h3><div class="code-mode-log"></div></section></div>';
    viewer.querySelector('.code-mode-close').addEventListener('click', () => viewer.close());
    viewer.addEventListener('click', event => { if (event.target === viewer) {
      const box = viewer.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) viewer.close();
    } });
    viewer.addEventListener('close', () => {
      owner?.focus({ preventScroll: true });
      owner = displayed = null;
      viewer.querySelector('.code-mode-source').replaceChildren();
      viewer.querySelector('.code-mode-log').replaceChildren();
    });
    document.body.append(viewer);
  }

  const json = value => JSON.stringify(value, null, 2);
  const statuses = { running: '执行中', completed: '完成', error: '失败', interrupted: '已中断' };
  function draw(record) {
    if (!record) return;
    const { item, copyIcon } = record;
    if (displayed?.code !== item.code) {
      viewer.querySelector('.code-mode-source').innerHTML = window.YanMessageCode.render(item.code, 'js', copyIcon);
    }
    if (displayed?.trace === item.trace && displayed?.status === item.status && displayed?.output === item.output) return;
    const log = viewer.querySelector('.code-mode-log');
    const fragment = document.createDocumentFragment();
    const block = (group, source, language, label) => {
      group.insertAdjacentHTML('beforeend', window.YanMessageCode.render(source, language, copyIcon));
      if (label) group.lastElementChild.querySelector('.md-code-kind').lastChild.textContent = label;
    };
    const errorBlock = (group, error) => {
      let value = error;
      if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { /* stderr is plain text */ }
      }
      if (typeof value === 'string') block(group, value, 'text', '错误 · 文本');
      else block(group, json(value), 'json', '错误 · JSON');
    };
    for (const call of item.trace?.calls || []) {
      const group = document.createElement('div');
      group.className = 'code-mode-entry';
      const title = document.createElement('h4');
      title.textContent = call.name;
      const badge = document.createElement('span');
      badge.dataset.status = call.status;
      badge.textContent = statuses[call.status] || call.status;
      title.append(badge);
      group.append(title);
      const method = /^[A-Za-z_$][\w$]*$/.test(call.name) ? '.' + call.name : '[' + json(call.name) + ']';
      block(group, 'tools' + method + '(' + json(call.input) + ')', 'js', '调用 · JavaScript');
      if (Object.hasOwn(call, 'error')) errorBlock(group, call.error);
      else if (Object.hasOwn(call, 'output')) {
        block(group, json(call.files?.length ? { output: call.output, files: call.files } : call.output), 'json', '返回 · JSON');
      }
      fragment.append(group);
    }
    const footer = document.createElement('div');
    footer.className = 'code-mode-final';
    const label = document.createElement('h4');
    label.textContent = item.status === 'error' ? '脚本错误' : item.status === 'running' ? '执行中' :
      item.status === 'interrupted' ? '已中断' : '脚本返回';
    footer.append(label);
    if (item.status === 'error' && item.output) errorBlock(footer, item.output);
    else if (item.output != null && item.output !== '') {
      let value = item.output;
      if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* plain text */ } }
      block(footer, json(value), 'json');
    }
    fragment.append(footer);
    log.replaceChildren(fragment);
    displayed = item;
  }

  function update(button, item, copyIcon) {
    rows.set(button, { item, copyIcon });
    button.title = '查看模型原始返回 · ' + (statuses[item.status] || '');
    button.dataset.status = item.status;
    if (owner === button && viewer?.open) draw(rows.get(button));
  }
  return { create, update, fromCall, childTimeline };
})();
