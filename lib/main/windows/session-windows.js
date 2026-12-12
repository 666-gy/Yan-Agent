'use strict';
// Session-scoped embedded renderers. Native dialogs belong to the host window;
// chat events belong to the guest webContents. Closing a view never stops a run.
const views = new Map();
let sessionForRun = () => '';
function bind(id, contents, host) {
  if (views.has(contents.id)) {
    if (views.get(contents.id).id !== id) throw Error('子会话页面归属不能更改');
    return;
  }
  views.set(contents.id, { id, contents, host });
  contents.once('destroyed', () => views.delete(contents.id));
}
function owner(event) {
  const binding = views.get(event?.sender?.id);
  if (!binding) return '';
  if (event.senderFrame !== event.sender.mainFrame) throw Error('只允许子会话页面主框架');
  return binding.id;
}
function assertSession(event, id) {
  const own = owner(event);
  if (own && own !== id) throw Error('此页面只能操作所属子会话');
  return own;
}
function assertRun(event, runId) {
  const own = owner(event);
  if (own && sessionForRun(runId) !== own) throw Error('运行不属于此子会话');
}
function windowFor(event, main) {
  const binding = views.get(event.sender.id);
  if (binding && owner(event)) return binding.host;
  return main && event.sender.id === main.webContents.id && event.senderFrame === main.webContents.mainFrame ? main : null;
}
function sendSession(id, channel, detail) {
  for (const binding of views.values()) if (binding.id === id && !binding.contents.isDestroyed()) binding.contents.send(channel, detail);
}
function windowForRun(_runId, main) {
  // Browser/preview work always lives in the outer panel, never inside a chat.
  return main && !main.isDestroyed() ? main : null;
}
function ownsWebContents(contents) {
  return !!contents && !contents.isDestroyed() && views.has(contents.id);
}
module.exports = { bind, owner, assertSession, assertRun, windowFor, windowForRun, ownsWebContents, sendSession,
  broadcast(channel, detail) { for (const { contents } of views.values()) if (!contents.isDestroyed()) contents.send(channel, detail); },
  configure(resolve) { sessionForRun = resolve; },
  sendRun(runId, channel, detail) { sendSession(sessionForRun(runId), channel, detail); }
};
