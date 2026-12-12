'use strict';

const fs = require('node:fs');
const path = require('node:path');

const release = '2.0.0-beta.2-rc.3';
const visible = win => !win.isDestroyed() && win.isVisible() && !win.isMinimized();

// Preview and packaged Yan share the same isolated window and artwork. The
// preview has no parent or receipt and never touches the real Yan profile.
async function openAstraWindow({ BrowserWindow, screen, shell }, root, parent, receipt) {
  const bounds = parent?.getBounds();
  const { workArea: area } = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();
  const ratio = 121 / 150; // Artwork (31/60) and copy (29/100).
  const panel = Math.floor(Math.min(528, area.width - 96, (area.height - 96) / ratio));
  const width = panel + 96, height = Math.ceil(panel * ratio) + 96;
  const center = (pos, size, start, length, span) =>
    Math.max(start, Math.min(start + length - span, Math.round(pos + (size - span) / 2)));
  const popup = new BrowserWindow({
    width, height, frame: false, transparent: true, hasShadow: false, resizable: false, show: false,
    ...(parent && {
      parent, modal: true, skipTaskbar: true,
      x: center(bounds.x, bounds.width, area.x, area.width, width),
      y: center(bounds.y, bounds.height, area.y, area.height, height)
    }),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
  });
  const dismiss = () => { if (!popup.isDestroyed()) popup.destroy(); };
  parent?.once('hide', dismiss);
  popup.once('closed', () => parent?.removeListener('hide', dismiss));
  popup.webContents.on('will-navigate', event => event.preventDefault());
  popup.webContents.setWindowOpenHandler(({ url }) => {
    if (url === 'https://weason.site/') shell.openExternal(url).catch(console.error);
    return { action: 'deny' };
  });
  let claimed = false;
  try {
    await popup.loadFile(path.join(root, 'preview/astra-update/index.html'), { search: '?desktop' });
    if (popup.isDestroyed() || (parent && !visible(parent))) return dismiss();
    // Claim only after a successful load; do not wait for a click or a clean exit.
    if (receipt) {
      fs.writeFileSync(receipt, new Date().toISOString(), { flag: 'wx' });
      claimed = true;
    }
    popup.show();
    if (!popup.isVisible()) throw new Error('Announcement did not become visible');
  } catch (error) {
    dismiss();
    if (claimed) fs.rmSync(receipt, { force: true });
    if (error.code !== 'EEXIST') throw error;
  }
}

function createAstraAnnouncement(ctx) {
  let attempted = false;
  return parent => {
    if (attempted || !ctx.app.isPackaged || ctx.app.getVersion() !== release || !visible(parent)) return;
    attempted = true;
    const receipt = path.join(ctx.app.getPath('userData'), 'astra-rc3-shown');
    if (fs.existsSync(receipt)) return;
    openAstraWindow(ctx, ctx.paths.appRoot, parent, receipt)
      .catch(error => console.warn('[astra-update]', error.message));
  };
}

module.exports = { createAstraAnnouncement, openAstraWindow };
