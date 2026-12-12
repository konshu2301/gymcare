// Narrow, allow-listed bridge between the page and Electron. The page gets no Node access.
const { contextBridge, ipcRenderer } = require('electron');

const SEND = new Set(['win-min', 'win-max', 'win-close', 'save-done', 'studio-win']);
const RECEIVE = new Set(['ask-save', 'win-show', 'studio-max']);

contextBridge.exposeInMainWorld('gcIpc', {
  send: (channel, ...args) => { if (SEND.has(channel)) ipcRenderer.send(channel, ...args); },
  // callbacks keep the (event, ...args) shape the pages already use
  on: (channel, callback) => {
    if (RECEIVE.has(channel) && typeof callback === 'function') ipcRenderer.on(channel, (_event, ...args) => callback({}, ...args));
  }
});
