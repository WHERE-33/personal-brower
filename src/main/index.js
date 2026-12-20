const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const { app, BrowserWindow, WebContentsView, ipcMain, session } = require('electron');
const { AccountManager } = require('../core/accountManager');
const { randomHex } = require('../core/crypto');
const { matchShortcutAction } = require('./shortcuts');

const DATA_DIR = path.join(app.getPath('userData'), 'account-browser-data');
const accountManager = new AccountManager({ dataDir: DATA_DIR });

let mainWindow = null;
let contentBounds = { x: 240, y: 92, width: 1040, height: 708 };
let contentVisible = true;
let syncTimer = null;

// Active WebContentsView instances and closed-tab history strictly scoped to current account
const tabViews = new Map(); // tabId -> WebContentsView
const closedTabsStack = [];
let activeTabId = null;
let activeAccountSession = null;

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getActiveDb() {
  if (!accountManager.activeSession) {
    throw new Error('Authentication required');
  }
  return accountManager.activeSession.localDb;
}

function broadcastSnapshot() {
  if (!accountManager.activeSession) return;
  const snapshot = accountManager.activeSession.localDb.exportEnvironmentSnapshot();
  sendToRenderer('browser:snapshotUpdated', {
    account: accountManager.getActiveAccountSummary(),
    snapshot
  });
}

function normalizeUrl(input, searchEngine = 'duckduckgo') {
  const raw = String(input || '').trim();
  if (!raw) return 'https://duckduckgo.com';
  if (/^https?:\/\//i.test(raw)) return raw;
  if (/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(\/.*)?$/.test(raw)) {
    return `https://${raw}`;
  }
  const encoded = encodeURIComponent(raw);
  if (searchEngine === 'google') return `https://www.google.com/search?q=${encoded}`;
  if (searchEngine === 'bing') return `https://www.bing.com/search?q=${encoded}`;
  return `https://duckduckgo.com/?q=${encoded}`;
}

function destroyAllTabViews() {
  for (const [, view] of tabViews.entries()) {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.contentView.removeChildView(view);
      }
      if (!view.webContents.isDestroyed()) {
        view.webContents.close();
      }
    } catch {}
  }
  tabViews.clear();
  closedTabsStack.length = 0;
  activeTabId = null;
}

function createNewTab(payload = {}) {
  const db = getActiveDb();
  const { settings, active_workspace_id } = db.getSettingsState();
  const wsId = payload.workspace_id || active_workspace_id || 'ws_personal';
  const url = normalizeUrl(payload.url || settings.homepage, settings.searchEngine);
  const tab = db.saveTab({
    workspace_id: wsId,
    group_id: payload.group_id || null,
    url,
    title: payload.title || 'New Tab',
    is_active: true,
    sort_order: db.listTabs(wsId).length
  });
  db.setActiveTab(tab.id, wsId);
  activateTabInView(tab.id);
  return db.exportEnvironmentSnapshot();
}

function closeTabById(tabId) {
  const db = getActiveDb();
  const tab = db.listTabs().find((t) => t.id === tabId);
  if (tab) {
    closedTabsStack.push({
      workspace_id: tab.workspace_id,
      group_id: tab.group_id || null,
      url: tab.url,
      title: tab.title
    });
    if (closedTabsStack.length > 25) {
      closedTabsStack.shift();
    }
  }
  if (tabViews.has(tabId)) {
    const view = tabViews.get(tabId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.contentView.removeChildView(view);
    }
    if (!view.webContents.isDestroyed()) view.webContents.close();
    tabViews.delete(tabId);
  }
  db.deleteTab(tabId);

  const wsId = tab ? tab.workspace_id : db.getSettingsState().active_workspace_id;
  let remaining = db.listTabs(wsId);
  if (remaining.length === 0) {
    const fresh = db.saveTab({
      workspace_id: wsId,
      url: db.getSettingsState().settings.homepage || 'https://duckduckgo.com',
      title: 'New Tab',
      is_active: true
    });
    remaining = [fresh];
  }
  if (activeTabId === tabId || !remaining.some((t) => t.id === activeTabId)) {
    db.setActiveTab(remaining[0].id, wsId);
    activateTabInView(remaining[0].id);
  }
  return db.exportEnvironmentSnapshot();
}

function cycleTab(delta) {
  const db = getActiveDb();
  const { active_workspace_id } = db.getSettingsState();
  const wsId = active_workspace_id || 'ws_personal';
  const tabs = db.listTabs(wsId);
  if (tabs.length <= 1) return db.exportEnvironmentSnapshot();

  const currentIdx = Math.max(0, tabs.findIndex((t) => t.id === activeTabId));
  const nextIdx = (currentIdx + delta + tabs.length) % tabs.length;
  const target = tabs[nextIdx];
  db.setActiveTab(target.id, wsId);
  activateTabInView(target.id);
  return db.exportEnvironmentSnapshot();
}

function reopenLastClosedTab() {
  if (closedTabsStack.length === 0) {
    return cycleTab(-1);
  }
  const last = closedTabsStack.pop();
  const db = getActiveDb();
  db.saveSettingsState({ active_workspace_id: last.workspace_id });
  return createNewTab({
    workspace_id: last.workspace_id,
    group_id: last.group_id,
    url: last.url,
    title: last.title
  });
}

function handleShortcutAction(action) {
  if (!accountManager.activeSession) return;

  if (action === 'new-tab') {
    createNewTab({});
    sendToRenderer('browser:shortcutCommand', { type: 'close-drawer' });
    broadcastSnapshot();
  } else if (action === 'close-tab') {
    if (activeTabId) {
      closeTabById(activeTabId);
      broadcastSnapshot();
    }
  } else if (action === 'reopen-closed-tab') {
    reopenLastClosedTab();
    sendToRenderer('browser:shortcutCommand', { type: 'close-drawer' });
    broadcastSnapshot();
  } else if (action === 'prev-tab') {
    cycleTab(-1);
    sendToRenderer('browser:shortcutCommand', { type: 'close-drawer' });
    broadcastSnapshot();
  } else if (action === 'next-tab') {
    cycleTab(1);
    sendToRenderer('browser:shortcutCommand', { type: 'close-drawer' });
    broadcastSnapshot();
  } else if (action === 'reload') {
    const view = tabViews.get(activeTabId);
    if (view && !view.webContents.isDestroyed()) view.webContents.reload();
  } else if (action === 'go-back') {
    const view = tabViews.get(activeTabId);
    if (view && view.webContents.canGoBack()) view.webContents.goBack();
  } else if (action === 'go-forward') {
    const view = tabViews.get(activeTabId);
    if (view && view.webContents.canGoForward()) view.webContents.goForward();
  } else if (action === 'focus-omnibox') {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.focus();
    }
    sendToRenderer('browser:shortcutCommand', { type: 'focus-omnibox' });
  } else if (action === 'bookmark-current') {
    sendToRenderer('browser:shortcutCommand', { type: 'bookmark-current' });
  } else if (action === 'close-drawer') {
    sendToRenderer('browser:shortcutCommand', { type: 'close-drawer' });
  } else if (action.startsWith('toggle-panel:')) {
    const panel = action.split(':')[1];
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.focus();
    }
    sendToRenderer('browser:shortcutCommand', { type: 'toggle-panel', panel });
  }
}

function attachShortcutListener(wc) {
  wc.on('before-input-event', (event, input) => {
    if (!accountManager.activeSession) return;
    const action = matchShortcutAction(input, { isDrawerOpen: !contentVisible });
    if (!action) return;
    event.preventDefault();
    handleShortcutAction(action);
  });
}

function layoutActiveView() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  for (const [tabId, view] of tabViews.entries()) {
    const shouldShow = contentVisible && tabId === activeTabId;
    if (shouldShow) {
      if (!mainWindow.contentView.children.includes(view)) {
        mainWindow.contentView.addChildView(view);
      }
      view.setBounds({
        x: Math.max(0, Math.round(contentBounds.x)),
        y: Math.max(0, Math.round(contentBounds.y)),
        width: Math.max(100, Math.round(contentBounds.width)),
        height: Math.max(100, Math.round(contentBounds.height))
      });
    } else if (mainWindow.contentView.children.includes(view)) {
      mainWindow.contentView.removeChildView(view);
    }
  }
}

function configureAccountPartitionSession(partitionName) {
  const acctSession = session.fromPartition(partitionName);

  // Enforce per-account privacy headers (Do Not Track)
  acctSession.webRequest.onBeforeSendHeaders((details, callback) => {
    const sess = accountManager.activeSession;
    const headers = { ...details.requestHeaders };
    if (sess && sess.localDb && !sess.localDb.closed) {
      const { settings } = sess.localDb.getSettingsState();
      if (settings.doNotTrack) {
        headers.DNT = '1';
      }
    }
    callback({ requestHeaders: headers });
  });

  // Track downloads per account
  acctSession.removeAllListeners('will-download');
  acctSession.on('will-download', (_event, item) => {
    if (!accountManager.activeSession) return;
    const db = accountManager.activeSession.localDb;
    const dlId = `dl_${randomHex(6)}`;
    const filename = item.getFilename();
    const url = item.getURL();
    const totalBytes = item.getTotalBytes();

    db.saveDownload({
      id: dlId,
      url,
      filename,
      mime_type: item.getMimeType(),
      total_bytes: totalBytes,
      state: 'in_progress'
    });
    broadcastSnapshot();

    item.once('done', (_e, state) => {
      if (!accountManager.activeSession || accountManager.activeSession.localDb.closed) return;
      accountManager.activeSession.localDb.saveDownload({
        id: dlId,
        url,
        filename,
        save_path: item.getSavePath(),
        mime_type: item.getMimeType(),
        total_bytes: item.getReceivedBytes() || totalBytes,
        state
      });
      broadcastSnapshot();
    });
  });

  return acctSession;
}

function createOrGetTabView(tab) {
  if (tabViews.has(tab.id)) return tabViews.get(tab.id);
  if (!activeAccountSession) {
    throw new Error('No isolated account session initialized');
  }

  const view = new WebContentsView({
    webPreferences: {
      session: activeAccountSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  const wc = view.webContents;
  attachShortcutListener(wc);

  const updateTabRecord = (patch) => {
    if (!accountManager.activeSession || accountManager.activeSession.localDb.closed) return;
    const db = accountManager.activeSession.localDb;
    const existing = db.listTabs().find((t) => t.id === tab.id);
    if (!existing) return;
    db.saveTab({ ...existing, ...patch, last_accessed_at: new Date().toISOString() });
    broadcastSnapshot();
  };

  wc.on('did-navigate', (_e, url) => {
    updateTabRecord({ url });
    if (accountManager.activeSession && !accountManager.activeSession.localDb.closed) {
      accountManager.activeSession.localDb.recordHistory({
        url,
        title: wc.getTitle() || url
      });
      broadcastSnapshot();
    }
  });

  wc.on('did-navigate-in-page', (_e, url) => {
    updateTabRecord({ url });
  });

  wc.on('page-title-updated', (_e, title) => {
    updateTabRecord({ title });
    if (accountManager.activeSession && !accountManager.activeSession.localDb.closed) {
      const currentUrl = wc.getURL();
      if (currentUrl) {
        accountManager.activeSession.localDb.recordHistory({ url: currentUrl, title });
      }
      broadcastSnapshot();
    }
  });

  wc.on('page-favicon-updated', (_e, favicons) => {
    if (favicons && favicons[0]) {
      updateTabRecord({ favicon: favicons[0] });
    }
  });

  wc.setWindowOpenHandler(({ url }) => {
    if (accountManager.activeSession && !accountManager.activeSession.localDb.closed) {
      const db = accountManager.activeSession.localDb;
      const { active_workspace_id } = db.getSettingsState();
      const created = db.saveTab({
        workspace_id: active_workspace_id || 'ws_personal',
        url,
        title: url,
        is_active: true
      });
      db.setActiveTab(created.id, created.workspace_id);
      activateTabInView(created.id);
      broadcastSnapshot();
    }
    return { action: 'deny' };
  });

  tabViews.set(tab.id, view);
  if (tab.url) {
    wc.loadURL(tab.url).catch(() => {});
  }
  return view;
}

function activateTabInView(tabId) {
  const db = getActiveDb();
  const tab = db.listTabs().find((t) => t.id === tabId);
  if (!tab) return;
  activeTabId = tab.id;
  createOrGetTabView(tab);
  layoutActiveView();
}

function hydrateSessionEnvironment() {
  destroyAllTabViews();
  const summary = accountManager.getActiveAccountSummary();
  if (!summary) return;

  activeAccountSession = configureAccountPartitionSession(summary.partition);
  const db = accountManager.activeSession.localDb;
  const settingsState = db.getSettingsState();
  const activeWsId = settingsState.active_workspace_id || 'ws_personal';

  const wsTabs = db.listTabs(activeWsId);
  if (settingsState.settings.restoreSessionOnLogin && wsTabs.length > 0) {
    const target = wsTabs.find((t) => t.is_active) || wsTabs[0];
    activeTabId = target.id;
    createOrGetTabView(target);
  } else {
    const freshTab = db.saveTab({
      workspace_id: activeWsId,
      url: settingsState.settings.homepage || 'https://duckduckgo.com',
      title: 'New Tab',
      is_active: true
    });
    db.setActiveTab(freshTab.id, activeWsId);
    activeTabId = freshTab.id;
    createOrGetTabView(freshTab);
  }
  layoutActiveView();

  startAutoSyncLoop();
}

function startAutoSyncLoop() {
  stopAutoSyncLoop();
  const db = accountManager.activeSession && accountManager.activeSession.localDb;
  if (!db) return;
  const intervalSec = Math.max(10, Number(db.getSettingsState().settings.syncIntervalSeconds || 30));

  syncTimer = setInterval(async () => {
    if (!accountManager.activeSession) return;
    if (accountManager.activeSession.mode !== 'cloud') return;
    try {
      const res = await accountManager.syncNow();
      sendToRenderer('browser:syncUpdated', res.syncStatus);
    } catch {}
  }, intervalSec * 1000);
}

function stopAutoSyncLoop() {
  if (syncTimer) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}

async function performLogout() {
  stopAutoSyncLoop();
  destroyAllTabViews();

  const previousSession = activeAccountSession;
  activeAccountSession = null;

  const result = await accountManager.logout();

  if (previousSession) {
    try {
      previousSession.flushStorageData();
      if (result.clearVolatileCookiesOnLogout) {
        await previousSession.clearStorageData({
          storages: ['cookies', 'shadercache', 'cachestorage', 'serviceworkers']
        });
      }
    } catch {}
  }

  sendToRenderer('browser:loggedOut');
  return result;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#0b0f19',
    title: 'PersonaWeb Browser',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  attachShortcutListener(mainWindow.webContents);
  mainWindow.on('resize', () => layoutActiveView());
  mainWindow.on('closed', () => {
    stopAutoSyncLoop();
    destroyAllTabViews();
    mainWindow = null;
  });
}

// --- IPC Handlers ---
function registerIpcHandlers() {
  ipcMain.handle('app:getInitialState', () => ({
    cloudConfig: accountManager.getCloudConfig(),
    deviceAccounts: accountManager.listDeviceAccounts(),
    activeAccount: accountManager.getActiveAccountSummary(),
    snapshot: accountManager.activeSession
      ? accountManager.activeSession.localDb.exportEnvironmentSnapshot()
      : null
  }));

  ipcMain.handle('cloud:saveConfig', (_e, cfg) => accountManager.saveCloudConfig(cfg));

  ipcMain.handle('auth:registerCloud', async (_e, payload) => {
    const res = await accountManager.registerCloudAccount(payload);
    if (!res.requiresEmailConfirmation) {
      hydrateSessionEnvironment();
    }
    return {
      ...res,
      deviceAccounts: accountManager.listDeviceAccounts()
    };
  });

  ipcMain.handle('auth:registerLocal', async (_e, payload) => {
    const res = await accountManager.registerLocalAccount(payload);
    hydrateSessionEnvironment();
    return {
      ...res,
      deviceAccounts: accountManager.listDeviceAccounts()
    };
  });

  ipcMain.handle('auth:login', async (_e, payload) => {
    const res = await accountManager.login(payload);
    hydrateSessionEnvironment();
    return {
      ...res,
      deviceAccounts: accountManager.listDeviceAccounts()
    };
  });

  ipcMain.handle('auth:logout', async () => performLogout());

  ipcMain.handle('auth:sendRecoveryEmail', async (_e, email) =>
    accountManager.sendCloudRecoveryEmail(email)
  );

  ipcMain.handle('auth:recoverWithKey', async (_e, payload) =>
    accountManager.recoverWithRecoveryKey(payload)
  );

  ipcMain.handle('auth:changePassword', async (_e, payload) =>
    accountManager.changePassword(payload)
  );

  ipcMain.handle('auth:updateProfile', async (_e, payload) => {
    const res = await accountManager.updateProfile(payload);
    broadcastSnapshot();
    return res;
  });

  ipcMain.handle('sync:now', async () => {
    const res = await accountManager.syncNow();
    broadcastSnapshot();
    return res;
  });

  // Workspaces
  ipcMain.handle('workspace:create', (_e, payload) => {
    const db = getActiveDb();
    const ws = db.saveWorkspace(payload);
    db.saveSettingsState({ active_workspace_id: ws.id });
    const tab = db.saveTab({
      workspace_id: ws.id,
      url: db.getSettingsState().settings.homepage || 'https://duckduckgo.com',
      title: 'New Tab',
      is_active: true
    });
    db.setActiveTab(tab.id, ws.id);
    activateTabInView(tab.id);
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('workspace:switch', (_e, workspaceId) => {
    const db = getActiveDb();
    db.saveSettingsState({ active_workspace_id: workspaceId });
    let tabs = db.listTabs(workspaceId);
    if (tabs.length === 0) {
      const tab = db.saveTab({
        workspace_id: workspaceId,
        url: db.getSettingsState().settings.homepage || 'https://duckduckgo.com',
        title: 'New Tab',
        is_active: true
      });
      tabs = [tab];
    }
    const target = tabs.find((t) => t.is_active) || tabs[0];
    db.setActiveTab(target.id, workspaceId);
    activateTabInView(target.id);
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('workspace:delete', (_e, workspaceId) => {
    const db = getActiveDb();
    const workspaces = db.listWorkspaces();
    if (workspaces.length <= 1) {
      throw new Error('Cannot delete the last remaining workspace');
    }
    db.deleteWorkspace(workspaceId);
    const remaining = db.listWorkspaces();
    db.saveSettingsState({ active_workspace_id: remaining[0].id });
    const tabs = db.listTabs(remaining[0].id);
    if (tabs[0]) activateTabInView(tabs[0].id);
    return db.exportEnvironmentSnapshot();
  });

  // Tab Groups
  ipcMain.handle('tabGroup:create', (_e, payload) => {
    const db = getActiveDb();
    const { active_workspace_id } = db.getSettingsState();
    db.saveTabGroup({ ...payload, workspace_id: payload.workspace_id || active_workspace_id });
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('tabGroup:toggle', (_e, groupId) => {
    const db = getActiveDb();
    const grp = db.listTabGroups().find((g) => g.id === groupId);
    if (grp) {
      db.saveTabGroup({ ...grp, collapsed: !grp.collapsed });
    }
    return db.exportEnvironmentSnapshot();
  });

  // Tabs & Navigation
  ipcMain.handle('tab:create', (_e, payload = {}) => createNewTab(payload));

  ipcMain.handle('tab:activate', (_e, tabId) => {
    const db = getActiveDb();
    const tab = db.listTabs().find((t) => t.id === tabId);
    if (tab) {
      db.setActiveTab(tab.id, tab.workspace_id);
      activateTabInView(tab.id);
    }
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('tab:close', (_e, tabId) => closeTabById(tabId));

  ipcMain.handle('tab:navigate', (_e, { tabId, input }) => {
    const db = getActiveDb();
    const { settings } = db.getSettingsState();
    const url = normalizeUrl(input, settings.searchEngine);
    const targetId = tabId || activeTabId;
    const view = tabViews.get(targetId);
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.loadURL(url).catch(() => {});
    }
    return { url };
  });

  ipcMain.handle('tab:goBack', () => {
    const view = tabViews.get(activeTabId);
    if (view && view.webContents.canGoBack()) view.webContents.goBack();
  });

  ipcMain.handle('tab:goForward', () => {
    const view = tabViews.get(activeTabId);
    if (view && view.webContents.canGoForward()) view.webContents.goForward();
  });

  ipcMain.handle('tab:reload', () => {
    const view = tabViews.get(activeTabId);
    if (view) view.webContents.reload();
  });

  ipcMain.handle('view:setBounds', (_e, bounds) => {
    contentBounds = bounds;
    layoutActiveView();
  });

  ipcMain.handle('view:setVisible', (_e, visible) => {
    contentVisible = Boolean(visible);
    layoutActiveView();
  });

  // Bookmarks, History, Extensions, Settings, Vault
  ipcMain.handle('bookmark:add', (_e, payload) => {
    const db = getActiveDb();
    db.saveBookmark(payload);
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('bookmark:delete', (_e, id) => {
    const db = getActiveDb();
    db.deleteBookmark(id);
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('history:clear', () => {
    const db = getActiveDb();
    db.clearHistory();
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('extension:save', (_e, payload) => {
    const db = getActiveDb();
    db.saveExtension(payload);
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('extension:toggle', (_e, id) => {
    const db = getActiveDb();
    const ext = db.listExtensions().find((x) => x.id === id);
    if (ext) db.saveExtension({ ...ext, enabled: !ext.enabled });
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('settings:update', (_e, payload) => {
    const db = getActiveDb();
    db.saveSettingsState(payload);
    if (payload.settings && payload.settings.syncIntervalSeconds) {
      startAutoSyncLoop();
    }
    return db.exportEnvironmentSnapshot();
  });

  ipcMain.handle('vault:list', () => {
    if (!accountManager.activeSession) throw new Error('Authentication required');
    return accountManager.activeSession.vault.listCredentials();
  });

  ipcMain.handle('vault:save', (_e, payload) => {
    if (!accountManager.activeSession) throw new Error('Authentication required');
    accountManager.activeSession.vault.saveCredential(payload);
    return accountManager.activeSession.vault.listCredentials();
  });

  ipcMain.handle('vault:delete', (_e, id) => {
    if (!accountManager.activeSession) throw new Error('Authentication required');
    accountManager.activeSession.vault.deleteCredential(id);
    return accountManager.activeSession.vault.listCredentials();
  });
}

app.whenReady().then(() => {
  registerIpcHandlers();
  createMainWindow();
});

app.on('before-quit', async () => {
  if (accountManager.activeSession) {
    await performLogout();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
