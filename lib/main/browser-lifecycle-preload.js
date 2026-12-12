'use strict';
const { ipcRenderer } = require('electron');
// Remember edits even if the user subsequently clears the field. Frames also
// protect their parent tab. A navigation creates a fresh document/guard.
let reported = false;
document.addEventListener('input', () => {
  if (reported) return;
  reported = true;
  ipcRenderer.send('browser:tab-edited');
}, true);

// Electron's before-mouse-event does not report wheel events. The Agent's
// scrolling uses DOM scroll APIs, so trusted wheel input is a human gesture.
document.addEventListener('wheel', event => {
  if (event.isTrusted) ipcRenderer.send('browser:tab-user-scroll');
}, { capture: true, passive: true });
