'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getState: () => ipcRenderer.invoke('state:get'),
  addPrompt: (text) => ipcRenderer.invoke('prompt:add', text),
  updatePrompt: (id, text) => ipcRenderer.invoke('prompt:update', id, text),
  deletePrompt: (id) => ipcRenderer.invoke('prompt:delete', id),
  setDailyQuantity: (n) => ipcRenderer.invoke('quantity:set', n),
  setSchedulingMode: (mode) => ipcRenderer.invoke('mode:set', mode),
  removePost: (id) => ipcRenderer.invoke('post:remove', id),
  removeGeminiPosts: () => ipcRenderer.invoke('gemini:remove'),
  deleteAllImages: (includeExport) => ipcRenderer.invoke('images:deleteAll', includeExport),
  detectAccount: () => ipcRenderer.invoke('account:detect'),
  resetAccount: (name) => ipcRenderer.invoke('account:reset', name),
  recommendTimes: () => ipcRenderer.invoke('times:recommend'),
  applyTimes: (times, source) => ipcRenderer.invoke('times:apply', times, source),
  setTimesFromChatGPT: (on) => ipcRenderer.invoke('times:chatgpt', on),
  cycleStart: () => ipcRenderer.invoke('cycle:start'),
  cyclePause: () => ipcRenderer.invoke('cycle:pause'),
  cycleResume: () => ipcRenderer.invoke('cycle:resume'),
  cycleStop: () => ipcRenderer.invoke('cycle:stop'),
  setSoundStyle: (v) => ipcRenderer.invoke('sound:set', v),
  setGenerate: (on) => ipcRenderer.invoke('generate:set', on),
  setGenMode: (mode, tabs) => ipcRenderer.invoke('genmode:set', mode, tabs),
  setUpload: (on) => ipcRenderer.invoke('upload:set', on),
  openExport: () => ipcRenderer.invoke('export:open'),
  exportZip: (onlyNew) => ipcRenderer.invoke('export:zip', onlyNew),
  setWarmup: (on) => ipcRenderer.invoke('warmup:set', on),
  warmupPause: () => ipcRenderer.invoke('warmup:pause'),
  warmupResume: () => ipcRenderer.invoke('warmup:resume'),
  warmupSearch: () => ipcRenderer.invoke('warmup:search'),
  warmupForYou: () => ipcRenderer.invoke('warmup:foryou'),
  warmupOpen: (url) => ipcRenderer.invoke('warmup:open', url),
  warmupComment: (target, text, approved) => ipcRenderer.invoke('warmup:comment', target, text, approved),
  start: () => ipcRenderer.invoke('automation:start'),
  stop: () => ipcRenderer.invoke('automation:stop'),
  resume: () => ipcRenderer.invoke('automation:resume'),
  checkChrome: () => ipcRenderer.invoke('chrome:check'),
  onChange: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('state:changed', handler);
    return () => ipcRenderer.removeListener('state:changed', handler);
  },
});
