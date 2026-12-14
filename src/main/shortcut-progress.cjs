const { BrowserWindow, nativeTheme } = require('electron');
const path = require('node:path');

const origin = 'pine-ui://app/';
const page = origin + 'shortcut.html';
const partition = 'pine-shortcut-ui';
const assets = new Set([page, ...['shortcut.js', 'styles.css', 'icons.js', 'fontawesome.js'].map(file => origin + file)]);

function showShortcutProgress(title, icon) {
  const light = !nativeTheme.shouldUseDarkColors;
  const window = new BrowserWindow({
    title: 'PineLauncher', width: 424, height: 174, frame: false, show: false, backgroundColor: light ? '#f8f8f8' : '#141414',
    icon, resizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, 'shortcut-preload.cjs'), partition,
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, disableDialogs: true
    }
  });
  const contents = window.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  contents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  contents.session.setPermissionCheckHandler(() => false);
  contents.session.webRequest.onBeforeRequest((request, callback) => callback({ cancel: !assets.has(request.url) }));

  let loaded = false;
  let progress = { title, light, percent: 0 };
  const send = () => {
    if (loaded && !contents.isDestroyed()) contents.send('pine:shortcut-progress', progress);
  };
  contents.once('did-finish-load', () => { loaded = true; send(); });
  window.once('ready-to-show', () => window.show());
  void window.loadURL(page).catch(() => { if (!window.isDestroyed()) window.close(); });
  return {
    window,
    report(percent) {
      if (percent === progress.percent) return;
      progress = { ...progress, percent };
      send();
    },
    fail(error) { progress = { ...progress, error }; send(); },
    close() { if (!window.isDestroyed()) window.close(); }
  };
}

module.exports = { showShortcutProgress, partition };
