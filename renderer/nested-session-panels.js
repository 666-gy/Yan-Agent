'use strict';

window.YanNestedPanels = (() => {
  const tabFor = id => openRightSidebarTabs.find(t => t.type === 'nested-session' && t.sessionId === id);
  const summary = id => state.sessions.find(s => s.id === id);
  let warm, expire, dwell, openVersion = 0;
  function discardWarm() {
    clearTimeout(expire);
    warm?.panel.remove(); warm = null;
  }
  function prepare(id, parentId, title, detail) {
    const tab = { id: 'nested-' + id, type: 'nested-session', sessionId: id, ownerSessionId: parentId, label: title || '子会话' };
    const panel = document.createElement('section');
    panel.id = rightSidebarPanelId(tab);
    panel.className = 'rs-panel rs-nested-session-panel';
    panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-label', tab.label);
    panel.inert = true;
    const notice = document.createElement('div'); notice.className = 'nested-panel-notice';
    const loading = () => {
      panel.classList.remove('guest-painted'); notice.hidden = false;
      notice.innerHTML = window.YanNestedTaskNav.icon;
      notice.append(document.createTextNode('正在打开子会话…'));
    };
    const view = document.createElement('webview');
    view.className = 'nested-session-view'; view.setAttribute('aria-label', tab.label);
    function failed() {
      panel.classList.remove('guest-painted'); notice.hidden = false;
      notice.replaceChildren(document.createTextNode('子会话页面加载失败，'));
      const retry = document.createElement('button'); retry.type = 'button'; retry.textContent = '重新加载';
      retry.onclick = () => { loading(); if (view.isConnected) view.reload(); else void attach(); };
      notice.append(retry);
    }
    view.addEventListener('did-start-navigation', e => { if (e.isMainFrame && !e.isInPlace) loading(); });
    view.addEventListener('ipc-message', e => {
      if (e.channel !== 'nested-panel-painted' || e.args[0] !== id) return;
      panel.classList.add('guest-painted'); notice.hidden = true;
    });
    view.addEventListener('did-fail-load', e => { if (e.errorCode !== -3) failed(); });
    view.addEventListener('render-process-gone', failed);
    async function attach() {
      try {
        const target = detail || await api.nestedOpen(id);
        if (!panel.isConnected) return;
        if (target.parentId !== parentId) throw Error('子会话归属已变更');
        tab.label = target.title || tab.label;
        panel.setAttribute('aria-label', tab.label); view.setAttribute('aria-label', tab.label);
        if (tabFor(id)) renderRightSidebarTabs();
        view.setAttribute('src', target.url); panel.prepend(view);
      } catch { if (panel.isConnected) failed(); }
    }
    loading(); panel.append(notice); document.querySelector('#rightSidebar .rs-content').append(panel);
    void attach(); return { tab, panel };
  }
  // Warm only the link the user pauses over (or reaches by keyboard), never a
  // whole family of guests. Clicking adopts that very same attached WebContents.
  function intent(e) {
    const row = e.target.closest?.('.agent-nested-session-status, .session-item');
    if (!row || row.contains(e.relatedTarget) || api.nestedPanelSessionId) return;
    const id = row.dataset.childSessionId || row.dataset.id;
    const s = summary(id), parentId = s?.nested?.parentId || row.dataset.nestedOwner;
    if (!id || !parentId || parentId !== state.currentSession?.id) return;
    clearTimeout(dwell);
    dwell = setTimeout(() => {
      const anchor = (e.type === 'focusin' ? document.activeElement : document.elementFromPoint(e.clientX, e.clientY))?.closest?.('.agent-nested-session-status, .session-item');
      if ((anchor?.dataset.childSessionId || anchor?.dataset.id) !== id || tabFor(id) || warm?.tab.sessionId === id || state.currentSession?.id !== parentId) return;
      discardWarm(); warm = prepare(id, parentId, s?.title); warm.panel.classList.add('warming');
      const retire = () => {
        // A user can linger over the link while reading. Keep that one guest
        // ready until the pointer/focus actually leaves or the owner changes.
        const targeted = [...document.querySelectorAll('.agent-nested-session-status:hover, .agent-nested-session-status:focus, .session-item:hover, .session-item:focus-within')]
          .some(el => (el.dataset.childSessionId || el.dataset.id) === id);
        if (targeted && state.currentSession?.id === parentId) expire = setTimeout(retire, 15000);
        else discardWarm();
      };
      expire = setTimeout(retire, 15000);
    }, 120);
  }
  document.addEventListener('pointerover', intent); document.addEventListener('focusin', intent);
  async function open(id, parentHint) {
    if (api.nestedPanelSessionId) return;
    const version = ++openVersion; clearTimeout(dwell);
    const from = state.currentSession?.id, s = summary(id);
    let parentId = s?.nested?.parentId || parentHint, detail;
    if (!parentId) {
      detail = await api.nestedOpen(id); parentId = detail.parentId;
      if (version !== openVersion || state.currentSession?.id !== from) return;
    }
    if (from !== parentId) await loadSession(parentId);
    if (state.currentSession?.id !== parentId || version !== openVersion) return;
    let tab = tabFor(id);
    if (!tab) {
      takeBlankBrowserTab();
      if (warm?.tab.sessionId === id) { clearTimeout(expire); warm.panel.classList.remove('warming'); tab = warm.tab; warm = null; }
      else { discardWarm(); tab = prepare(id, parentId, s?.title, detail).tab; }
      openRightSidebarTabs.push(tab);
    }
    activateRightSidebarTab(tab.id);
  }
  function close(tab) {
    // Removing only the view preserves the backend conversation and its run.
    document.getElementById(rightSidebarPanelId(tab))?.remove();
  }
  function sync(navigation) {
    let changed = false;
    for (const child of navigation?.activity || []) {
      const tab = openRightSidebarTabs.find(item => item.type === 'nested-session' && item.sessionId === child.id);
      if (!tab || !child.title || tab.label === child.title) continue;
      tab.label = child.title;
      const panel = document.getElementById(rightSidebarPanelId(tab));
      panel?.setAttribute('aria-label', child.title);
      panel?.querySelector('webview')?.setAttribute('aria-label', child.title);
      changed = true;
    }
    if (changed) renderRightSidebarTabs();
  }
  return { open, close, sync };
})();
