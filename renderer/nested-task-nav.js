'use strict';

// Nested sessions share the subagent status-row presentation, not its panel.
// The saved tool transcript owns each entry; snapshots only refresh lifecycle.
window.YanNestedTaskNav = (() => {
  const rowItems = new WeakMap(), projections = new WeakMap();
  const icon = '<svg data-keyline-icon="message-code" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 8.5L7.5 11L10 13.5M14 8.5L16.5 11L14 13.5M4.5686 16.353C2.915 14.8839 2 12.9769 2 11C2 6.5817 6.4772 3 12 3C17.5228 3 22 6.5817 22 11C22 15.4183 17.5228 19 12 19C11.1845 19 10.3721 18.9202 9.5808 18.7624L5 21L4.5686 16.353Z"/></svg>';
  const labels = { draft: '已发出 · 待开始', sent: '已发出', started: '已开始', updated: '有了更新', done: '已完成',
    failed: '失败', interrupted: '已中断', cancelled: '已取消' };
  let owner, snapshot, version = 0;
  const isTool = name => parseToolIdentity(name).action === 'nested_sessions';
  const activity = () => owner === state.currentSession?.id ? snapshot?.activity || [] : [];

  function lifecycle(job) {
    if (['done', 'failed', 'interrupted', 'cancelled'].includes(job?.status)) return job.status;
    if (job?.status === 'running') return job.hasUpdate ? 'updated' : 'started';
    return job?.status === 'draft' ? 'draft' : 'sent';
  }
  function resolve(item) {
    const child = activity().find(child => child.id === item.childId);
    return { ...item, title: child?.title || item.title, status: lifecycle(child?.jobs?.at(-1)) };
  }
  function updateRow(element, item) {
    rowItems.set(element, item);
    const current = resolve(item);
    const text = `${current.title} 子会话 ${labels[current.status] || labels.sent}`;
    element.className = 'agent-subagent-status agent-nested-session-status';
    if (!element.firstElementChild) {
      element.innerHTML = `<span class="agent-subagent-logo" aria-hidden="true">${icon}</span><span></span>`;
    }
    element.lastElementChild.textContent = text;
    element.dataset.childSessionId = current.childId || '';
    element.dataset.nestedOwner = item.parentId || '';
    element.dataset.nestedStatus = current.status;
    element.disabled = !current.childId;
    element.setAttribute('aria-label', text + (current.childId ? '，查看子会话' : ''));
  }
  function projectTimeline(timeline, onDispatch) {
    const expanded = window.YanCodeMode.childTimeline(timeline, isTool, true);
    const results = new Map(expanded.filter(item => item.type === 'tool_result').map(item => [item.callId, item]));
    return expanded.flatMap(call => {
      if (call.type !== 'tool_call' || !isTool(call.name)) return [call];
      const args = call.args || {};
      if (args.operation !== 'dispatch') return [call];
      onDispatch?.();
      const result = results.get(call.callId);
      const requestKey = args.request_key;
      if (!requestKey || result?.ok === false || result?.interrupted) return [call];
      const candidates = toolResultCandidates(result?.output);
      if (candidates.some(v => v.isError || v.ok === false)) return [call];
      const receipt = candidates.find(v => Array.isArray(v.created));
      // Only the service can publish a child. The call, its arguments and the
      // parent's completion are never evidence that a child exists or finished.
      const children = activity().filter(c => c.jobs?.[0]?.requestKey === requestKey
        && (!receipt || receipt.created.includes(c.id)));
      if (!children.length) return [call];
      return children.map(child => ({ type: 'nested_session_status',
        openCodeKey: `nested-session:${call.callId || call.openCodeKey}:${child.id}`,
        parentId: state.currentSession.id, childId: child.id, title: child.title || '未命名' }));
    });
  }
  function changed(value) {
    if (!owner || value.parentId !== owner || state.currentSession?.id !== owner) return;
    version++;
    const membership = nav => JSON.stringify((nav?.activity || []).map(c => [c.id, c.jobs?.[0]?.requestKey]));
    const rebuild = membership(snapshot) !== membership(value);
    snapshot = value;
    if (rebuild) for (const body of document.querySelectorAll('#messages [data-work-segments]')) {
      const projection = projections.get(body);
      if (projection?.owner === owner) projection.render();
    }
    for (const row of document.querySelectorAll('#messages .agent-nested-session-status')) {
      const item = rowItems.get(row);
      if (item?.parentId === owner) updateRow(row, item);
    }
  }
  function sync() {
    const session = state.currentSession;
    if (owner === session?.id) return;
    owner = session?.id; snapshot = null;
    const request = ++version;
    if (owner && !session.nested?.parentId) api.nestedNavigation(owner).then(value => {
      if (request === version) changed(value);
    }).catch(error => console.warn('[nested-navigation]', error));
  }
  const failed = error => toast(error.message || '无法打开会话');
  document.addEventListener('click', event => {
    const row = event.target.closest('.agent-nested-session-status');
    const id = row?.dataset.childSessionId;
    if (!id || row.dataset.nestedOwner !== state.currentSession?.id) return;
    window.YanNestedPanels.open(id, row.dataset.nestedOwner).catch(failed);
  });
  return { icon, sync, changed, projectTimeline, updateRow,
    track(body, render) {
      if (render) projections.set(body, { owner: state.currentSession?.id, render });
      else projections.delete(body);
    } };
})();
