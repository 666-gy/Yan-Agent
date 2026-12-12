'use strict';

// Physical input is observed before Chromium dispatches it. Agent input takes
// an explicit path, so even trusted synthetic events are not mistaken for a
// person. No input text, key values or pointer coordinates leave this module.
function createBrowserCollaboration(contents, { now = Date.now, quietMs = 800, onEscape = () => {}, onInput = () => {} } = {}) {
  let revision = 0, lastInput = -Infinity, injecting = false, pointerDown = false;
  const keys = new Set();
  const changed = () => { revision++; lastInput = now(); onInput(); };
  contents.on('before-input-event', (_event, input) => {
    if (injecting) return;
    if (input.type === 'keyDown' && input.key === 'Escape') onEscape();
    if (input.type === 'keyDown') keys.add(input.code || input.key);
    if (input.type === 'keyUp') keys.delete(input.code || input.key);
    changed();
  });
  contents.on('before-mouse-event', (_event, input) => {
    if (injecting || input.type === 'mouseMove' || input.type === 'mouseEnter' || input.type === 'mouseLeave') return;
    if (input.type === 'mouseDown') pointerDown = true;
    if (input.type === 'mouseUp') pointerDown = false;
    changed();
  });
  contents.on('blur', () => { keys.clear(); pointerDown = false; });
  const state = () => ({ revision, busy: pointerDown || keys.size > 0 || now() - lastInput < quietMs });
  const check = expected => {
    const current = state();
    if (current.busy) return { ...current, ok: false, code: 'BROWSER_USER_ACTIVE',
      error: '用户正在操作此网页，请稍后重新观察页面再继续，不要抢夺焦点或重复发送交互动作。' };
    if (expected !== revision) return { ...current, ok: false, code: 'BROWSER_USER_CHANGED_PAGE',
      error: '用户已操作此网页。请重新调用 browser_observe 的 interactive 模式或 browser_screenshot，依据最新状态决定下一步。' };
    return { ...current, ok: true };
  };
  return {
    state, check,
    changed,
    input(event, expected, cleanup = false) {
      // Releasing an already held key/button is allowed while yielding.
      const release = cleanup && ['keyUp', 'mouseUp'].includes(event?.type);
      const ready = release ? { ok: true } : check(expected);
      if (!ready.ok) return ready;
      injecting = true;
      try { contents.sendInputEvent(event); }
      finally { injecting = false; }
      return { ok: true };
    }
  };
}

module.exports = { createBrowserCollaboration };
