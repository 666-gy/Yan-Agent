'use strict';

// The left sidebar is the only place that lists running tasks. This title-bar
// pill keeps the count and a direct jump list available regardless of whether
// that sidebar is open. Finished sessions stay in the list until the user opens
// them or the session starts another round, so a completed run can still be
// inspected. Only main sessions count; nested child sessions belong to their
// parent and already have their own task-bar entry.
window.YanRunningMainSessions = (() => {
  const pill = document.getElementById('runningMainSessionsPill');
  const dialog = document.getElementById('runningMainSessionsDialog');
  if (!pill || !dialog) return { sync() {} };
  const label = pill.querySelector('.running-main-sessions-label');
  const heading = document.getElementById('runningMainSessionsHeading');
  const rows = dialog.querySelector('.running-main-session-rows');
  const MAX_FINISHED = 8;
  const finished = new Map();
  let previousRunning = new Set();
  let listed = [];

  const findSession = id => state.sessions.find(session => session.id === id);

  // A finished entry is acknowledged only when its task page is actually the
  // visible main page; sitting in settings/plugins must not swallow the jump.
  function sessionPageActive(id) {
    if (state.currentSession?.id !== id) return false;
    if (currentMainPage !== 'chat' && !(currentMainPage === 'scheduled-tasks' && scheduledTaskViewOpen)) return false;
    return !document.getElementById('app')?.classList.contains('settings-mode');
  }

  function collectRunning() {
    return state.sessions
      .filter(session => session
        && !session.scheduledTaskId
        && !session.nested?.parentId
        && isSessionRunning(session.id))
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  }

  function pruneFinished(runningIds) {
    for (const id of finished.keys()) {
      const session = findSession(id);
      if (!session || runningIds.has(id) || session.nested?.parentId || session.scheduledTaskId) finished.delete(id);
    }
    // Opening the session page acknowledges its finished entry.
    const currentId = state.currentSession?.id;
    if (currentId && !runningIds.has(currentId) && sessionPageActive(currentId)) finished.delete(currentId);
    if (finished.size > MAX_FINISHED) {
      [...finished.values()].sort((a, b) => b.finishedAt - a.finishedAt)
        .slice(MAX_FINISHED).forEach(entry => finished.delete(entry.id));
    }
  }

  function entries() {
    const running = collectRunning();
    const runningIds = new Set(running.map(session => session.id));
    for (const id of previousRunning) {
      if (runningIds.has(id)) continue;
      const session = findSession(id);
      if (session && !session.nested?.parentId && !session.scheduledTaskId) {
        finished.set(id, { id, title: session.title || '新对话', updatedAt: session.updatedAt, finishedAt: Date.now() });
      }
    }
    previousRunning = runningIds;
    pruneFinished(runningIds);
    const recent = [...finished.values()]
      .filter(entry => !runningIds.has(entry.id))
      .sort((a, b) => b.finishedAt - a.finishedAt)
      .map(entry => ({ session: findSession(entry.id) || entry, state: 'finished' }));
    return [
      ...running.map(session => ({ session, state: 'running' })),
      ...recent
    ];
  }

  function headingText(active, ended) {
    if (active && ended) return '正在进行与最近结束的主会话';
    return active ? '正在进行的主会话' : '最近结束的主会话';
  }

  function renderRows() {
    const focused = document.activeElement?.closest?.('[data-session-id]')?.dataset.sessionId;
    rows.replaceChildren(...listed.map(entry => {
      const row = document.createElement('button');
      row.type = 'button';
      row.dataset.sessionId = entry.session.id;
      row.dataset.state = entry.state;
      row.innerHTML = `<svg data-keyline-icon="message-lines" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5686 16.353C2.915 14.8839 2 12.9769 2 11C2 6.5817 6.4772 3 12 3C17.5228 3 22 6.5817 22 11C22 15.4183 17.5228 19 12 19C11.1845 19 10.3721 18.9202 9.5808 18.7624L5 21L4.5686 16.353ZM8 9L16 9M8 13L13 13"/></svg>
        <span class="running-main-session-name"></span>
        <span class="running-main-session-state"></span>
        <span class="nested-task-view"><svg data-keyline-icon="arrow-up-right" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 6H17.5C17.77614 6 18 6.22386 18 6.5V18M7.2 16.8L17.4 6.6"/></svg>查看</span>`;
      row.querySelector('.running-main-session-name').textContent = row.title = displaySessionTitle(entry.session.title || '新对话');
      row.querySelector('.running-main-session-state').textContent = entry.state === 'running' ? '进行中' : '已结束';
      return row;
    }));
    if (focused) (Array.from(rows.children).find(row => row.dataset.sessionId === focused) || dialog.querySelector('[data-close]')).focus();
  }

  function sync() {
    listed = entries();
    const active = listed.filter(entry => entry.state === 'running').length;
    const ended = listed.length - active;
    const visible = !NESTED_PANEL_SESSION_ID && listed.length > 0;
    pill.hidden = !visible;
    if (label) {
      label.textContent = active && ended ? `${active}个主会话正在进行中 · ${ended}个已结束`
        : active ? `${active}个主会话正在进行中` : `${ended}个主会话已结束`;
    }
    pill.setAttribute('aria-label', visible
      ? `${active ? `${active}个主会话正在进行中` : ''}${active && ended ? '，' : ''}${ended ? `${ended}个主会话已结束` : ''}，查看会话`
      : '查看主会话');
    if (!visible) {
      if (dialog.open) dialog.close();
      return;
    }
    if (dialog.open) {
      heading.textContent = headingText(active, ended);
      renderRows();
    }
  }

  function openSession(id) {
    const entry = listed.find(item => item.session.id === id);
    if (!entry) return;
    const restore = entry.state === 'finished';
    if (restore) finished.delete(id);
    dialog.close();
    Promise.resolve(openTaskFromPet(id)).catch(error => {
      if (restore) finished.set(id, { id, title: entry.session.title || '新对话', updatedAt: entry.session.updatedAt, finishedAt: Date.now() });
      toast(error.message || '无法打开会话');
    });
  }

  pill.addEventListener('click', () => {
    listed = entries();
    if (!listed.length) {
      sync();
      return;
    }
    const active = listed.filter(entry => entry.state === 'running').length;
    heading.textContent = headingText(active, listed.length - active);
    renderRows();
    if (!dialog.open) dialog.showModal();
  });

  rows.addEventListener('click', event => {
    const row = event.target.closest('[data-session-id]');
    if (row) openSession(row.dataset.sessionId);
  });

  dialog.querySelector('[data-close]').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  });

  return { sync };
})();
