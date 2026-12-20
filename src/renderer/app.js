const state = {
  cloudConfig: null,
  deviceAccounts: [],
  activeAccount: null,
  snapshot: null,
  activePanel: null
};

const el = (id) => document.getElementById(id);

function clearAuthMessages() {
  el('auth-error').classList.add('hidden');
  el('auth-success').classList.add('hidden');
}

function showAuthError(msg) {
  el('auth-error').textContent = msg;
  el('auth-error').classList.remove('hidden');
  el('auth-success').classList.add('hidden');
}

function showAuthSuccess(msg) {
  el('auth-success').textContent = msg;
  el('auth-success').classList.remove('hidden');
  el('auth-error').classList.add('hidden');
}

function applyTheme(theme) {
  const mode = (theme && theme.mode) || 'dark';
  const accent = (theme && theme.accentColor) || '#6366f1';
  document.body.classList.toggle('theme-light', mode === 'light');
  document.body.classList.toggle('theme-dark', mode !== 'light');
  document.documentElement.style.setProperty('--accent', accent);
}

function renderDeviceAccounts() {
  const list = el('device-accounts-list');
  list.innerHTML = '';
  if (!state.deviceAccounts || state.deviceAccounts.length === 0) {
    list.innerHTML = '<p class="muted small">No accounts on this device yet. Create one or sign in to a cloud account.</p>';
    return;
  }

  for (const acct of state.deviceAccounts) {
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'account-tile';
    const initial = (acct.displayName || acct.email || 'U')[0].toUpperCase();
    tile.innerHTML = `
      <div class="avatar" style="background:${acct.avatarColor || '#6366f1'}">${escapeHtml(initial)}</div>
      <div class="acct-meta">
        <div class="acct-name">${escapeHtml(acct.displayName)}</div>
        <div class="small muted">${escapeHtml(acct.email)} &bull; ${acct.mode === 'local' ? 'Local-Only' : 'Cloud Sync'}</div>
      </div>
    `;
    tile.addEventListener('click', () => {
      document.querySelectorAll('.account-tile').forEach((n) => n.classList.remove('selected'));
      tile.classList.add('selected');
      switchAuthTab('login');
      el('login-identifier').value = acct.email;
      el('login-account-id').value = acct.accountId;
      el('login-password').focus();
    });
    list.appendChild(tile);
  }
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function switchAuthTab(tabName) {
  clearAuthMessages();
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.authTab === tabName);
  });
  el('form-login').classList.toggle('hidden', tabName !== 'login');
  el('form-register').classList.toggle('hidden', tabName !== 'register');
  el('form-recover').classList.toggle('hidden', tabName !== 'recover');
}

function renderShell() {
  const loggedIn = Boolean(state.activeAccount && state.snapshot);
  el('auth-screen').classList.toggle('hidden', loggedIn);
  el('browser-shell').classList.toggle('hidden', !loggedIn);

  if (!loggedIn) {
    applyTheme({ mode: 'dark', accentColor: '#6366f1' });
    renderDeviceAccounts();
    const banner = el('cloud-status-banner');
    if (state.cloudConfig && !state.cloudConfig.configured) {
      banner.textContent =
        'Cloud sync (Supabase) is not configured yet. You can create a Local-Only account immediately or click "Cloud Setup" to connect Supabase.';
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
    return;
  }

  const acct = state.activeAccount;
  const snap = state.snapshot;
  applyTheme(snap.theme);

  el('acct-avatar').textContent = (acct.displayName || acct.email || 'U')[0].toUpperCase();
  el('acct-avatar').style.background = acct.avatarColor || '#6366f1';
  el('acct-name').textContent = acct.displayName;
  el('acct-mode').textContent =
    acct.mode === 'local'
      ? 'Local-Only Mode'
      : acct.offlineMode
        ? 'Cloud (Offline Cached)'
        : 'Cloud Sync Active';

  renderSyncStatus(acct.syncStatus);
  renderWorkspaces();
  renderTabs();
  renderBookmarksBar();
  syncViewportBounds();

  if (state.activePanel) {
    renderPanel(state.activePanel);
  }
}

function renderSyncStatus(syncStatus) {
  if (!syncStatus) return;
  const pending = syncStatus.pendingOutboxCount ? ` (${syncStatus.pendingOutboxCount} queued)` : '';
  if (syncStatus.state === 'local') {
    el('sync-status-text').textContent = 'Local only';
  } else if (syncStatus.state === 'offline') {
    el('sync-status-text').textContent = `Offline${pending}`;
  } else if (syncStatus.state === 'synced') {
    const t = syncStatus.lastSyncedAt ? new Date(syncStatus.lastSyncedAt).toLocaleTimeString() : 'now';
    el('sync-status-text').textContent = `Synced ${t}`;
  } else if (syncStatus.state === 'error') {
    el('sync-status-text').textContent = `Sync err${pending}`;
  } else {
    el('sync-status-text').textContent = `${syncStatus.state}${pending}`;
  }
}

function renderWorkspaces() {
  const container = el('workspaces-list');
  container.innerHTML = '';
  const activeWsId = state.snapshot.activeWorkspaceId;

  for (const ws of state.snapshot.workspaces) {
    const item = document.createElement('div');
    item.className = `ws-item ${ws.id === activeWsId ? 'active' : ''}`;
    item.innerHTML = `
      <span style="width:10px;height:10px;border-radius:50%;background:${escapeHtml(ws.color)};display:inline-block"></span>
      <span class="tab-title">${escapeHtml(ws.name)}</span>
    `;
    item.addEventListener('click', async () => {
      state.snapshot = await window.browserAPI.switchWorkspace(ws.id);
      closeDrawer();
      renderShell();
    });
    container.appendChild(item);
  }
}

function renderTabs() {
  const container = el('tabs-list');
  container.innerHTML = '';
  const activeWsId = state.snapshot.activeWorkspaceId;
  const groups = state.snapshot.tabGroups.filter((g) => g.workspace_id === activeWsId);
  const tabs = state.snapshot.tabs.filter((t) => t.workspace_id === activeWsId);

  const activeTab = tabs.find((t) => t.is_active) || tabs[0];
  if (activeTab && document.activeElement !== el('omnibox-input')) {
    el('omnibox-input').value = activeTab.url || '';
  }

  const renderTabNode = (tab) => {
    const node = document.createElement('div');
    node.className = `tab-item ${tab.is_active ? 'active' : ''}`;
    node.innerHTML = `
      <span class="tab-title">${escapeHtml(tab.title || tab.url || 'New Tab')}</span>
      <button class="btn btn-ghost btn-xs tab-close-btn">&times;</button>
    `;
    node.addEventListener('click', async (e) => {
      if (e.target.classList.contains('tab-close-btn')) {
        e.stopPropagation();
        state.snapshot = await window.browserAPI.closeTab(tab.id);
        renderShell();
        return;
      }
      state.snapshot = await window.browserAPI.activateTab(tab.id);
      closeDrawer();
      renderShell();
    });
    container.appendChild(node);
  };

  for (const grp of groups) {
    const grpHeader = document.createElement('div');
    grpHeader.className = 'tab-group-header';
    grpHeader.style.borderLeftColor = grp.color || '#3b82f6';
    grpHeader.innerHTML = `<span>${escapeHtml(grp.title)}</span><span>${grp.collapsed ? '+' : '-'}</span>`;
    grpHeader.addEventListener('click', async () => {
      state.snapshot = await window.browserAPI.toggleTabGroup(grp.id);
      renderTabs();
    });
    container.appendChild(grpHeader);

    if (!grp.collapsed) {
      tabs.filter((t) => t.group_id === grp.id).forEach(renderTabNode);
    }
  }

  tabs.filter((t) => !t.group_id).forEach(renderTabNode);
}

function renderBookmarksBar() {
  const bar = el('bookmarks-bar');
  bar.innerHTML = '';
  const bms = state.snapshot.bookmarks || [];
  if (bms.length === 0) {
    bar.innerHTML = '<span class="small muted">No bookmarks yet — click the star in the address bar to save a page.</span>';
    return;
  }
  for (const bm of bms.slice(0, 12)) {
    const btn = document.createElement('button');
    btn.className = 'bm-chip';
    btn.textContent = bm.title || bm.url;
    btn.title = bm.url;
    btn.addEventListener('click', async () => {
      closeDrawer();
      await window.browserAPI.navigateTab({ input: bm.url });
    });
    bar.appendChild(btn);
  }
}

async function openDrawer(panelName) {
  state.activePanel = panelName;
  el('drawer-panel').classList.remove('hidden');
  await window.browserAPI.setContentVisible(false);
  await renderPanel(panelName);
}

async function closeDrawer() {
  if (!state.activePanel) return;
  state.activePanel = null;
  el('drawer-panel').classList.add('hidden');
  await window.browserAPI.setContentVisible(true);
  syncViewportBounds();
}

async function renderPanel(panelName) {
  const body = el('drawer-body');
  const titleMap = {
    bookmarks: 'Bookmarks',
    history: 'Browsing History',
    downloads: 'Download Records',
    extensions: 'Extensions & Extension Settings',
    vault: 'Encrypted Password Vault',
    settings: 'Account, Sync Permissions & Browser Settings'
  };
  el('drawer-title').textContent = titleMap[panelName] || panelName;
  body.innerHTML = '';

  if (panelName === 'bookmarks') {
    for (const bm of state.snapshot.bookmarks) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="list-row-meta">
          <div class="list-row-title">${escapeHtml(bm.title)}</div>
          <div class="list-row-sub">${escapeHtml(bm.url)} &bull; ${escapeHtml(bm.folder)}</div>
        </div>
        <div class="row gap-xs">
          <button class="btn btn-ghost btn-sm open-bm">Open</button>
          <button class="btn btn-danger-ghost btn-sm del-bm">Delete</button>
        </div>
      `;
      row.querySelector('.open-bm').addEventListener('click', async () => {
        await closeDrawer();
        await window.browserAPI.navigateTab({ input: bm.url });
      });
      row.querySelector('.del-bm').addEventListener('click', async () => {
        state.snapshot = await window.browserAPI.deleteBookmark(bm.id);
        renderPanel('bookmarks');
        renderBookmarksBar();
      });
      body.appendChild(row);
    }
    if (state.snapshot.bookmarks.length === 0) {
      body.innerHTML = '<p class="muted">No bookmarks saved in this account yet.</p>';
    }
  } else if (panelName === 'history') {
    const clearBtn = document.createElement('button');
    clearBtn.className = 'btn btn-danger-ghost btn-sm';
    clearBtn.textContent = 'Clear Account History';
    clearBtn.addEventListener('click', async () => {
      state.snapshot = await window.browserAPI.clearHistory();
      renderPanel('history');
    });
    body.appendChild(clearBtn);

    for (const h of state.snapshot.history) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="list-row-meta">
          <div class="list-row-title">${escapeHtml(h.title || h.url)}</div>
          <div class="list-row-sub">${escapeHtml(h.url)} &bull; Visits: ${h.visit_count}</div>
        </div>
        <button class="btn btn-ghost btn-sm">Open</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        await closeDrawer();
        await window.browserAPI.navigateTab({ input: h.url });
      });
      body.appendChild(row);
    }
  } else if (panelName === 'downloads') {
    if (state.snapshot.downloads.length === 0) {
      body.innerHTML = '<p class="muted">No downloads recorded in this account yet.</p>';
      return;
    }
    for (const dl of state.snapshot.downloads) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="list-row-meta">
          <div class="list-row-title">${escapeHtml(dl.filename)}</div>
          <div class="list-row-sub">${escapeHtml(dl.url)} &bull; ${escapeHtml(dl.state)} (${dl.total_bytes} bytes)</div>
        </div>
      `;
      body.appendChild(row);
    }
  } else if (panelName === 'extensions') {
    const form = document.createElement('form');
    form.className = 'card auth-form';
    form.innerHTML = `
      <h4>Register Per-Account Extension</h4>
      <div class="row gap">
        <input type="text" id="ext-name" placeholder="Extension Name (e.g., Dark Reader)" required style="flex:1" />
        <input type="text" id="ext-ver" placeholder="1.0.0" value="1.0.0" style="width:90px" />
        <button type="submit" class="btn btn-primary btn-sm">Install for Account</button>
      </div>
    `;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      state.snapshot = await window.browserAPI.saveExtension({
        name: el('ext-name').value.trim(),
        version_str: el('ext-ver').value.trim(),
        enabled: true,
        settings: { autoActivate: true }
      });
      renderPanel('extensions');
    });
    body.appendChild(form);

    for (const ext of state.snapshot.extensions) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="list-row-meta">
          <div class="list-row-title">${escapeHtml(ext.name)} <span class="muted small">v${escapeHtml(ext.version_str)}</span></div>
          <div class="list-row-sub">Status: ${ext.enabled ? 'Enabled' : 'Disabled'}</div>
        </div>
        <button class="btn btn-ghost btn-sm">${ext.enabled ? 'Disable' : 'Enable'}</button>
      `;
      row.querySelector('button').addEventListener('click', async () => {
        state.snapshot = await window.browserAPI.toggleExtension(ext.id);
        renderPanel('extensions');
      });
      body.appendChild(row);
    }
  } else if (panelName === 'vault') {
    const form = document.createElement('form');
    form.className = 'card auth-form';
    form.innerHTML = `
      <h4>Save Encrypted Credential (AES-256-GCM End-to-End Encrypted)</h4>
      <input type="text" id="vault-origin" placeholder="Website / Origin (e.g., https://github.com)" required />
      <input type="text" id="vault-username" placeholder="Username or Email" required />
      <input type="password" id="vault-password" placeholder="Password" required />
      <button type="submit" class="btn btn-primary btn-sm">Encrypt & Save</button>
    `;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      await window.browserAPI.saveCredential({
        origin: el('vault-origin').value,
        username: el('vault-username').value,
        password: el('vault-password').value
      });
      renderPanel('vault');
    });
    body.appendChild(form);

    const creds = await window.browserAPI.listCredentials();
    for (const c of creds) {
      const row = document.createElement('div');
      row.className = 'list-row';
      row.innerHTML = `
        <div class="list-row-meta">
          <div class="list-row-title">${escapeHtml(c.origin)}</div>
          <div class="list-row-sub">User: ${escapeHtml(c.username)} &bull; Pass: <span class="pass-mask">••••••••</span></div>
        </div>
        <div class="row gap-xs">
          <button class="btn btn-ghost btn-sm toggle-pass">Reveal</button>
          <button class="btn btn-danger-ghost btn-sm del-cred">Delete</button>
        </div>
      `;
      const mask = row.querySelector('.pass-mask');
      let shown = false;
      row.querySelector('.toggle-pass').addEventListener('click', (e) => {
        shown = !shown;
        mask.textContent = shown ? c.password : '••••••••';
        e.target.textContent = shown ? 'Hide' : 'Reveal';
      });
      row.querySelector('.del-cred').addEventListener('click', async () => {
        await window.browserAPI.deleteCredential(c.id);
        renderPanel('vault');
      });
      body.appendChild(row);
    }
  } else if (panelName === 'settings') {
    const snap = state.snapshot;
    const prefs = snap.syncPreferences || {};
    const syncKeys = ['bookmarks', 'history', 'workspaces', 'tab_groups', 'tabs', 'settings', 'themes', 'downloads', 'extensions', 'credentials'];

    const card = document.createElement('form');
    card.className = 'card auth-form';
    card.innerHTML = `
      <h4>Profile & Browser Preferences</h4>
      <label>Display Name
        <input type="text" id="set-display-name" value="${escapeHtml(state.activeAccount.displayName)}" />
      </label>
      <label>Homepage
        <input type="text" id="set-homepage" value="${escapeHtml(snap.settings.homepage)}" />
      </label>
      <label>Search Engine
        <select id="set-search">
          <option value="duckduckgo" ${snap.settings.searchEngine === 'duckduckgo' ? 'selected' : ''}>DuckDuckGo</option>
          <option value="google" ${snap.settings.searchEngine === 'google' ? 'selected' : ''}>Google</option>
          <option value="bing" ${snap.settings.searchEngine === 'bing' ? 'selected' : ''}>Bing</option>
        </select>
      </label>
      <label>Theme Mode
        <select id="set-theme-mode">
          <option value="dark" ${snap.theme.mode === 'dark' ? 'selected' : ''}>Dark</option>
          <option value="light" ${snap.theme.mode === 'light' ? 'selected' : ''}>Light</option>
        </select>
      </label>
      <label>Accent Color
        <input type="color" id="set-accent" value="${escapeHtml(snap.theme.accentColor || '#6366f1')}" />
      </label>
      <label class="row gap" style="flex-direction:row">
        <input type="checkbox" id="set-restore-session" ${snap.settings.restoreSessionOnLogin ? 'checked' : ''} />
        Restore previous tabs & workspaces on login
      </label>
      <label class="row gap" style="flex-direction:row">
        <input type="checkbox" id="set-clear-cookies" ${snap.settings.clearVolatileCookiesOnLogout ? 'checked' : ''} />
        Clear website cookies on logout (extra privacy)
      </label>
      <h4>Synchronized Data Categories</h4>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px">
        ${syncKeys
          .map(
            (k) => `<label style="flex-direction:row;align-items:center;gap:6px">
              <input type="checkbox" class="sync-pref-cb" data-key="${k}" ${prefs[k] ? 'checked' : ''} /> ${k}
            </label>`
          )
          .join('')}
      </div>
      <button type="submit" class="btn btn-primary">Save Settings & Sync Permissions</button>
    `;

    card.addEventListener('submit', async (e) => {
      e.preventDefault();
      const newSyncPrefs = {};
      card.querySelectorAll('.sync-pref-cb').forEach((cb) => {
        newSyncPrefs[cb.dataset.key] = cb.checked;
      });

      const profRes = await window.browserAPI.updateProfile({
        displayName: el('set-display-name').value,
        syncPreferences: newSyncPrefs
      });
      state.activeAccount = profRes.account;

      state.snapshot = await window.browserAPI.updateSettings({
        settings: {
          homepage: el('set-homepage').value,
          searchEngine: el('set-search').value,
          restoreSessionOnLogin: el('set-restore-session').checked,
          clearVolatileCookiesOnLogout: el('set-clear-cookies').checked
        },
        theme: {
          mode: el('set-theme-mode').value,
          accentColor: el('set-accent').value
        }
      });
      renderShell();
    });
    body.appendChild(card);
  }
}

function syncViewportBounds() {
  const vp = el('web-viewport');
  if (!vp || el('browser-shell').classList.contains('hidden')) return;
  const rect = vp.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    window.browserAPI.setContentBounds({
      x: rect.left,
      y: rect.top,
      width: rect.width,
      height: rect.height
    });
  }
}

// --- Event Wiring ---
function setupListeners() {
  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchAuthTab(btn.dataset.authTab));
  });

  document.querySelectorAll('input[name="reg-mode"]').forEach((r) => {
    r.addEventListener('change', (e) => {
      const isLocal = e.target.value === 'local';
      el('reg-identifier-label').childNodes[0].textContent = isLocal ? 'Local Username ' : 'Email Address ';
      el('reg-identifier').placeholder = isLocal ? 'alex_local' : 'alex@example.com';
    });
  });

  document.querySelectorAll('input[name="rec-mode"]').forEach((r) => {
    r.addEventListener('change', (e) => {
      el('rec-key-fields').classList.toggle('hidden', e.target.value === 'email');
    });
  });

  el('form-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthMessages();
    try {
      const res = await window.browserAPI.login({
        emailOrUsername: el('login-identifier').value,
        password: el('login-password').value,
        accountId: el('login-account-id').value || null
      });
      el('login-password').value = '';
      el('login-account-id').value = '';
      state.activeAccount = res.account;
      state.snapshot = res.snapshot;
      state.deviceAccounts = res.deviceAccounts || state.deviceAccounts;
      renderShell();
    } catch (err) {
      showAuthError(err.message || 'Login failed');
    }
  });

  el('form-register').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthMessages();
    const mode = document.querySelector('input[name="reg-mode"]:checked').value;
    try {
      if (mode === 'local') {
        const res = await window.browserAPI.registerLocal({
          username: el('reg-identifier').value,
          password: el('reg-password').value,
          displayName: el('reg-name').value,
          avatarColor: el('reg-color').value
        });
        el('reg-password').value = '';
        state.activeAccount = res.account;
        state.snapshot = res.snapshot;
        state.deviceAccounts = res.deviceAccounts || state.deviceAccounts;
        if (res.recoveryKey) {
          el('recovery-key-display').textContent = res.recoveryKey;
          el('recovery-key-modal').classList.remove('hidden');
        }
        renderShell();
      } else {
        const res = await window.browserAPI.registerCloud({
          email: el('reg-identifier').value,
          password: el('reg-password').value,
          displayName: el('reg-name').value,
          avatarColor: el('reg-color').value
        });
        el('reg-password').value = '';
        state.deviceAccounts = res.deviceAccounts || state.deviceAccounts;
        if (res.recoveryKey) {
          el('recovery-key-display').textContent = res.recoveryKey;
          el('recovery-key-modal').classList.remove('hidden');
        }
        if (res.requiresEmailConfirmation) {
          showAuthSuccess('Account created! Please confirm your email, then sign in.');
          renderDeviceAccounts();
        } else {
          state.activeAccount = res.account;
          state.snapshot = res.snapshot;
          renderShell();
        }
      }
    } catch (err) {
      showAuthError(err.message || 'Registration failed');
    }
  });

  el('form-recover').addEventListener('submit', async (e) => {
    e.preventDefault();
    clearAuthMessages();
    const mode = document.querySelector('input[name="rec-mode"]:checked').value;
    try {
      if (mode === 'email') {
        await window.browserAPI.sendRecoveryEmail(el('rec-identifier').value);
        showAuthSuccess('Password recovery email sent! Check your inbox.');
      } else {
        await window.browserAPI.recoverWithKey({
          emailOrUsername: el('rec-identifier').value,
          recoveryKey: el('rec-key').value,
          newPassword: el('rec-new-password').value
        });
        el('rec-key').value = '';
        el('rec-new-password').value = '';
        showAuthSuccess('Password updated via Recovery Key! You can sign in now.');
      }
    } catch (err) {
      showAuthError(err.message || 'Recovery failed');
    }
  });

  el('btn-close-recovery-modal').addEventListener('click', () => {
    el('recovery-key-modal').classList.add('hidden');
  });

  el('btn-open-cloud-setup').addEventListener('click', () => {
    if (state.cloudConfig) {
      el('cloud-url').value = state.cloudConfig.supabaseUrl || '';
      el('cloud-key').value = state.cloudConfig.supabaseAnonKey || '';
    }
    el('cloud-setup-modal').classList.remove('hidden');
  });

  el('btn-cancel-cloud-setup').addEventListener('click', () => {
    el('cloud-setup-modal').classList.add('hidden');
  });

  el('form-cloud-setup').addEventListener('submit', async (e) => {
    e.preventDefault();
    state.cloudConfig = await window.browserAPI.saveCloudConfig({
      supabaseUrl: el('cloud-url').value,
      supabaseAnonKey: el('cloud-key').value
    });
    el('cloud-setup-modal').classList.add('hidden');
    renderShell();
  });

  // Browser Shell Controls
  el('btn-logout').addEventListener('click', async () => {
    await window.browserAPI.logout();
    const init = await window.browserAPI.getInitialState();
    state.activeAccount = null;
    state.snapshot = null;
    state.activePanel = null;
    state.deviceAccounts = init.deviceAccounts;
    renderShell();
  });

  el('btn-sync-now').addEventListener('click', async () => {
    const res = await window.browserAPI.syncNow();
    state.snapshot = res.snapshot;
    if (state.activeAccount) {
      state.activeAccount.syncStatus = res.syncStatus;
    }
    renderShell();
  });

  el('btn-new-workspace').addEventListener('click', async () => {
    const name = window.prompt('Workspace Name (e.g., Research, Shopping)');
    if (name && name.trim()) {
      state.snapshot = await window.browserAPI.createWorkspace({ name: name.trim() });
      renderShell();
    }
  });

  el('btn-new-group').addEventListener('click', async () => {
    const title = window.prompt('Tab Group Name');
    if (title && title.trim()) {
      state.snapshot = await window.browserAPI.createTabGroup({ title: title.trim() });
      renderTabs();
    }
  });

  el('btn-new-tab').addEventListener('click', async () => {
    state.snapshot = await window.browserAPI.createTab({});
    closeDrawer();
    renderShell();
  });

  el('form-omnibox').addEventListener('submit', async (e) => {
    e.preventDefault();
    await closeDrawer();
    await window.browserAPI.navigateTab({ input: el('omnibox-input').value });
  });

  el('btn-back').addEventListener('click', () => window.browserAPI.goBack());
  el('btn-forward').addEventListener('click', () => window.browserAPI.goForward());
  el('btn-reload').addEventListener('click', () => window.browserAPI.reloadTab());

  async function bookmarkCurrentTab() {
    if (!state.snapshot) return;
    const activeWsId = state.snapshot.activeWorkspaceId;
    const activeTab = state.snapshot.tabs.find((t) => t.workspace_id === activeWsId && t.is_active);
    if (activeTab) {
      state.snapshot = await window.browserAPI.addBookmark({
        title: activeTab.title || activeTab.url,
        url: activeTab.url
      });
      renderBookmarksBar();
    }
  }

  el('btn-bookmark-current').addEventListener('click', bookmarkCurrentTab);

  document.querySelectorAll('.panel-trigger').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.panel;
      if (state.activePanel === target) {
        closeDrawer();
      } else {
        openDrawer(target);
      }
    });
  });

  el('btn-close-drawer').addEventListener('click', () => closeDrawer());

  // Live updates from main process
  window.browserAPI.onSnapshotUpdated(({ account, snapshot }) => {
    state.activeAccount = account;
    state.snapshot = snapshot;
    renderShell();
  });

  window.browserAPI.onSyncUpdated((syncStatus) => {
    if (state.activeAccount) {
      state.activeAccount.syncStatus = syncStatus;
      renderSyncStatus(syncStatus);
    }
  });

  window.browserAPI.onLoggedOut(() => {
    state.activeAccount = null;
    state.snapshot = null;
    state.activePanel = null;
    renderShell();
  });

  window.browserAPI.onShortcutCommand(async (command) => {
    if (!state.activeAccount) return;
    if (command.type === 'close-drawer') {
      await closeDrawer();
    } else if (command.type === 'focus-omnibox') {
      const omnibox = el('omnibox-input');
      omnibox.focus();
      omnibox.select();
    } else if (command.type === 'bookmark-current') {
      await bookmarkCurrentTab();
    } else if (command.type === 'toggle-panel') {
      if (state.activePanel === command.panel) {
        await closeDrawer();
      } else {
        await openDrawer(command.panel);
      }
    }
  });

  const ro = new ResizeObserver(() => syncViewportBounds());
  ro.observe(el('web-viewport'));
  window.addEventListener('resize', () => syncViewportBounds());
}

async function bootstrap() {
  setupListeners();
  const init = await window.browserAPI.getInitialState();
  state.cloudConfig = init.cloudConfig;
  state.deviceAccounts = init.deviceAccounts;
  state.activeAccount = init.activeAccount;
  state.snapshot = init.snapshot;
  renderShell();
}

bootstrap();
