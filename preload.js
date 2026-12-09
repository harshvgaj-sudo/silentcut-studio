const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  isDesktop: true,
  getPathForFile: (file) => webUtils.getPathForFile(file),
  toFileUrl: (filePath) => ipcRenderer.sendSync('util:toFileUrl', filePath),
  openVideo: () => ipcRenderer.invoke('dialog:openVideo'),
  saveVideo: (opts) => ipcRenderer.invoke('dialog:saveVideo', opts),
  showItemInFolder: (filePath) => ipcRenderer.invoke('shell:showItemInFolder', filePath),
  checkCapabilities: () => ipcRenderer.invoke('video:checkCapabilities'),
  probeVideo: (filePath) => ipcRenderer.invoke('video:probe', filePath),
  extractWaveform: (opts) => ipcRenderer.invoke('video:extractWaveform', opts),
  exportVideo: (opts) => ipcRenderer.invoke('video:export', opts),
  cancelExport: () => ipcRenderer.invoke('video:cancelExport'),
  onExportProgress: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('export:progress', listener);
    return () => ipcRenderer.removeListener('export:progress', listener);
  },
  onWaveformProgress: (cb) => {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on('waveform:progress', listener);
    return () => ipcRenderer.removeListener('waveform:progress', listener);
  },
});
