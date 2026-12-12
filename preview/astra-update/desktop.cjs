// Standalone preview: electron preview/astra-update/desktop.cjs
const electron = require('electron');
const { app } = electron;
const path = require('node:path');
const { openAstraWindow } = require('../../lib/main/windows/astra-update');

app.setPath('userData', path.join(app.getPath('temp'), 'yan-astra-update-preview'));
app.whenReady().then(() => openAstraWindow(electron, path.resolve(__dirname, '../..')))
  .catch(error => { console.error(error); app.quit(); });
app.on('window-all-closed', () => app.quit());
