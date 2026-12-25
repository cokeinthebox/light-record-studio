const {contextBridge, ipcRenderer} = require('electron');

const call = name => async (...args) => {
  const result = await ipcRenderer.invoke('studio:' + name, ...args);
  if (result?.error) throw new Error(result.error);
  return result?.ok;
};
const names = ['state', 'prompts', 'estimate', 'generate', 'regenerate', 'cancel', 'hide', 'pause', 'resume', 'cancelWaiting', 'checkModels',
  'importMarkdown', 'chooseMarkdown', 'startImport', 'continueImport', 'cancelImport', 'syncGallery', 'openOriginal', 'showInFolder', 'copyImage', 'copyText',
  'openStorage', 'openKeys', 'openBilling', 'openUsage', 'setBalance', 'clearBalance', 'setApiKey', 'chooseKeyFile', 'clearApiKey', 'setAdminKey', 'refreshCosts', 'chooseStorage',
  'setProviderKey', 'clearProviderKey', 'openProvider', 'falSearch', 'falAdd', 'falRemove', 'falRefreshPrices'];

const api = Object.fromEntries(names.map(n => [n, call(n)]));
api.onState = callback => { const h = (_e, s) => callback(s); ipcRenderer.on('studio:state', h); return () => ipcRenderer.removeListener('studio:state', h); };
api.onCommand = callback => { const h = (_e, c) => callback(c); ipcRenderer.on('studio:command', h); return () => ipcRenderer.removeListener('studio:command', h); };
api.startDrag = id => ipcRenderer.send('studio:drag', id);
contextBridge.exposeInMainWorld('studio', Object.freeze(api));
