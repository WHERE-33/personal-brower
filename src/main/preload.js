const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('browserAPI', {
  // Cloud configuration & device accounts
  getInitialState: () => ipcRenderer.invoke('app:getInitialState'),
  saveCloudConfig: (cfg) => ipcRenderer.invoke('cloud:saveConfig', cfg),

  // Authentication & Account lifecycle
  registerCloud: (payload) => ipcRenderer.invoke('auth:registerCloud', payload),
  registerLocal: (payload) => ipcRenderer.invoke('auth:registerLocal', payload),
  login: (payload) => ipcRenderer.invoke('auth:login', payload),
  logout: () => ipcRenderer.invoke('auth:logout'),
  sendRecoveryEmail: (email) => ipcRenderer.invoke('auth:sendRecoveryEmail', email),
  recoverWithKey: (payload) => ipcRenderer.invoke('auth:recoverWithKey', payload),
  changePassword: (payload) => ipcRenderer.invoke('auth:changePassword', payload),
  updateProfile: (payload) => ipcRenderer.invoke('auth:updateProfile', payload),

  // Sync
  syncNow: () => ipcRenderer.invoke('sync:now'),

  // Workspaces, Tab Groups & Tabs
  createWorkspace: (payload) => ipcRenderer.invoke('workspace:create', payload),
  switchWorkspace: (workspaceId) => ipcRenderer.invoke('workspace:switch', workspaceId),
  deleteWorkspace: (workspaceId) => ipcRenderer.invoke('workspace:delete', workspaceId),

  createTabGroup: (payload) => ipcRenderer.invoke('tabGroup:create', payload),
  toggleTabGroup: (groupId) => ipcRenderer.invoke('tabGroup:toggle', groupId),

  createTab: (payload) => ipcRenderer.invoke('tab:create', payload),
  activateTab: (tabId) => ipcRenderer.invoke('tab:activate', tabId),
  closeTab: (tabId) => ipcRenderer.invoke('tab:close', tabId),
  navigateTab: (payload) => ipcRenderer.invoke('tab:navigate', payload),
  goBack: () => ipcRenderer.invoke('tab:goBack'),
  goForward: () => ipcRenderer.invoke('tab:goForward'),
  reloadTab: () => ipcRenderer.invoke('tab:reload'),
  setContentBounds: (bounds) => ipcRenderer.invoke('view:setBounds', bounds),
  setContentVisible: (visible) => ipcRenderer.invoke('view:setVisible', visible),

  // Bookmarks, History, Downloads, Extensions, Settings, Vault
  addBookmark: (payload) => ipcRenderer.invoke('bookmark:add', payload),
  deleteBookmark: (id) => ipcRenderer.invoke('bookmark:delete', id),
  clearHistory: () => ipcRenderer.invoke('history:clear'),
  saveExtension: (payload) => ipcRenderer.invoke('extension:save', payload),
  toggleExtension: (id) => ipcRenderer.invoke('extension:toggle', id),
  updateSettings: (payload) => ipcRenderer.invoke('settings:update', payload),
  listCredentials: () => ipcRenderer.invoke('vault:list'),
  saveCredential: (payload) => ipcRenderer.invoke('vault:save', payload),
  deleteCredential: (id) => ipcRenderer.invoke('vault:delete', id),

  // Live events from Main process
  onSnapshotUpdated: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('browser:snapshotUpdated', handler);
    return () => ipcRenderer.removeListener('browser:snapshotUpdated', handler);
  },
  onSyncUpdated: (cb) => {
    const handler = (_event, payload) => cb(payload);
    ipcRenderer.on('browser:syncUpdated', handler);
    return () => ipcRenderer.removeListener('browser:syncUpdated', handler);
  },
  onLoggedOut: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('browser:loggedOut', handler);
    return () => ipcRenderer.removeListener('browser:loggedOut', handler);
  },
  onShortcutCommand: (cb) => {
    const handler = (_event, command) => cb(command);
    ipcRenderer.on('browser:shortcutCommand', handler);
    return () => ipcRenderer.removeListener('browser:shortcutCommand', handler);
  }
});
