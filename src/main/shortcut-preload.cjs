const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('shortcutProgress', {
  onChange: callback => { ipcRenderer.on('pine:shortcut-progress', (_event, progress) => callback(progress)); }
});
