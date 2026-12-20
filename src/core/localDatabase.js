const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const {
  deriveSubKey,
  encryptAESGCM,
  decryptAESGCMToBuffer,
  randomHex
} = require('./crypto');

let sqlJsPromise = null;
function getSqlJs() {
  if (!sqlJsPromise) {
    sqlJsPromise = initSqlJs();
  }
  return sqlJsPromise;
}

const DEFAULT_SETTINGS = {
  homepage: 'https://duckduckgo.com',
  searchEngine: 'duckduckgo',
  restoreSessionOnLogin: true,
  clearVolatileCookiesOnLogout: false,
  blockThirdPartyCookies: true,
  doNotTrack: true,
  syncIntervalSeconds: 30
};

const DEFAULT_THEME = {
  mode: 'dark',
  accentColor: '#6366f1',
  compactMode: false
};

const DEFAULT_SYNC_PREFERENCES = {
  bookmarks: true,
  history: true,
  workspaces: true,
  tab_groups: true,
  tabs: true,
  settings: true,
  themes: true,
  downloads: true,
  extensions: true,
  credentials: true
};

/**
 * Per-account isolated SQLite database, stored AES-256-GCM encrypted at rest
 * at `<dataDir>/profiles/<accountId>/profile.db.enc`.
 */
class LocalProfileDatabase {
  constructor({ dataDir, accountId, dek }) {
    if (!accountId) throw new Error('accountId is required');
    if (!Buffer.isBuffer(dek) || dek.length !== 32) {
      throw new Error('Valid 32-byte DEK is required');
    }
    this.accountId = accountId;
    this.profileDir = path.join(dataDir, 'profiles', accountId);
    this.dbFilePath = path.join(this.profileDir, 'profile.db.enc');
    this.dbKey = deriveSubKey(dek, 'local-sqlite-db');
    this.db = null;
    this.closed = false;
  }

  async open() {
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    const SQL = await getSqlJs();

    if (fs.existsSync(this.dbFilePath)) {
      const encryptedContent = fs.readFileSync(this.dbFilePath, 'utf8');
      const decryptedBytes = decryptAESGCMToBuffer(encryptedContent, this.dbKey);
      this.db = new SQL.Database(new Uint8Array(decryptedBytes));
    } else {
      this.db = new SQL.Database();
    }

    this._migrate();
    this._ensureInitialDefaults();
    this.flush();
    return this;
  }

  _ensureOpen() {
    if (this.closed || !this.db) {
      throw new Error('LocalProfileDatabase is closed');
    }
  }

  _migrate() {
    this.db.run(`
      PRAGMA foreign_keys = ON;

      create table if not exists profile_meta (
        key text primary key,
        value text not null
      );

      create table if not exists workspaces (
        id text primary key,
        name text not null,
        icon text not null default 'globe',
        color text not null default '#6366f1',
        is_default integer not null default 0,
        sort_order integer not null default 0,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists tab_groups (
        id text primary key,
        workspace_id text not null,
        title text not null,
        color text not null default '#3b82f6',
        collapsed integer not null default 0,
        sort_order integer not null default 0,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists tabs (
        id text primary key,
        workspace_id text not null,
        group_id text,
        url text not null,
        title text not null default '',
        favicon text,
        pinned integer not null default 0,
        is_active integer not null default 0,
        sort_order integer not null default 0,
        last_accessed_at text,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists bookmarks (
        id text primary key,
        folder text not null default 'Bookmarks Bar',
        title text not null,
        url text not null,
        favicon text,
        sort_order integer not null default 0,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists history_entries (
        id text primary key,
        url text not null,
        title text not null default '',
        visit_count integer not null default 1,
        visited_at text not null,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists download_records (
        id text primary key,
        url text not null,
        filename text not null,
        save_path text,
        mime_type text,
        total_bytes integer not null default 0,
        state text not null default 'completed',
        started_at text not null,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists extensions (
        id text primary key,
        name text not null,
        version_str text not null default '1.0.0',
        enabled integer not null default 1,
        settings_json text not null default '{}',
        source_url text,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists user_settings (
        id text primary key,
        settings_json text not null,
        theme_json text not null,
        active_workspace_id text,
        version integer not null default 1,
        updated_at text not null
      );

      create table if not exists vault_credentials (
        id text primary key,
        origin text not null,
        encrypted_payload text not null,
        version integer not null default 1,
        updated_at text not null,
        deleted_at text
      );

      create table if not exists sync_outbox (
        op_id integer primary key autoincrement,
        entity_type text not null,
        entity_id text not null,
        action text not null,
        payload_json text not null,
        created_at text not null
      );
    `);
  }

  _ensureInitialDefaults() {
    const existingWs = this._all('select id from workspaces where deleted_at is null limit 1');
    const epochZero = '1970-01-01T00:00:00.000Z';

    if (existingWs.length === 0) {
      const personalId = 'ws_personal';
      const workId = 'ws_work';
      this._run(
        `insert or ignore into workspaces (id, name, icon, color, is_default, sort_order, version, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
        [personalId, 'Personal', 'home', '#6366f1', 1, 0, 0, epochZero]
      );
      this._run(
        `insert or ignore into workspaces (id, name, icon, color, is_default, sort_order, version, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
        [workId, 'Work', 'briefcase', '#0ea5e9', 0, 1, 0, epochZero]
      );
      this._run(
        `insert or ignore into tabs (id, workspace_id, group_id, url, title, pinned, is_active, sort_order, last_accessed_at, version, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ['tab_welcome', personalId, null, 'https://duckduckgo.com', 'New Tab', 0, 1, 0, epochZero, 0, epochZero]
      );
      this._run(
        `insert or ignore into user_settings (id, settings_json, theme_json, active_workspace_id, version, updated_at)
         values (?, ?, ?, ?, ?, ?)`,
        ['singleton', JSON.stringify(DEFAULT_SETTINGS), JSON.stringify(DEFAULT_THEME), personalId, 0, epochZero]
      );
    } else {
      const settingsRow = this._get('select id from user_settings where id = ?', ['singleton']);
      if (!settingsRow) {
        this._run(
          `insert into user_settings (id, settings_json, theme_json, active_workspace_id, version, updated_at)
           values (?, ?, ?, ?, ?, ?)`,
          ['singleton', JSON.stringify(DEFAULT_SETTINGS), JSON.stringify(DEFAULT_THEME), existingWs[0].id, 0, epochZero]
        );
      }
    }

    if (!this.getMeta('sync_preferences')) {
      this.setMeta('sync_preferences', JSON.stringify(DEFAULT_SYNC_PREFERENCES), false);
    }
  }

  _all(sql, params = []) {
    this._ensureOpen();
    const stmt = this.db.prepare(sql);
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    stmt.free();
    return rows;
  }

  _get(sql, params = []) {
    const rows = this._all(sql, params);
    return rows[0] || null;
  }

  _run(sql, params = []) {
    this._ensureOpen();
    this.db.run(sql, params);
  }

  flush() {
    if (this.closed || !this.db) return;
    const exported = Buffer.from(this.db.export());
    const encrypted = encryptAESGCM(exported, this.dbKey);
    const tmpPath = `${this.dbFilePath}.tmp`;
    fs.writeFileSync(tmpPath, encrypted, { mode: 0o600 });
    fs.renameSync(tmpPath, this.dbFilePath);
  }

  close() {
    if (this.closed) return;
    try {
      this.flush();
    } finally {
      if (this.db) {
        this.db.close();
        this.db = null;
      }
      if (this.dbKey) {
        this.dbKey.fill(0);
      }
      this.closed = true;
    }
  }

  // --- Metadata helpers ---
  getMeta(key) {
    const row = this._get('select value from profile_meta where key = ?', [key]);
    return row ? row.value : null;
  }

  setMeta(key, value, shouldFlush = true) {
    this._run(
      'insert into profile_meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
      [key, String(value)]
    );
    if (shouldFlush) this.flush();
  }

  getSyncPreferences() {
    try {
      const raw = this.getMeta('sync_preferences');
      return { ...DEFAULT_SYNC_PREFERENCES, ...(raw ? JSON.parse(raw) : {}) };
    } catch {
      return { ...DEFAULT_SYNC_PREFERENCES };
    }
  }

  setSyncPreferences(prefs) {
    const merged = { ...DEFAULT_SYNC_PREFERENCES, ...prefs };
    this.setMeta('sync_preferences', JSON.stringify(merged));
    return merged;
  }

  // --- Outbox queueing ---
  _enqueueOutbox(entityType, entityId, action, payload) {
    const prefs = this.getSyncPreferences();
    const map = {
      workspaces: 'workspaces',
      tab_groups: 'tab_groups',
      tabs: 'tabs',
      bookmarks: 'bookmarks',
      history_entries: 'history',
      download_records: 'downloads',
      extensions: 'extensions',
      vault_credentials: 'credentials'
    };
    if (entityType === 'user_settings') {
      if (!prefs.settings && !prefs.themes) return;
    } else if (map[entityType] && !prefs[map[entityType]]) {
      return;
    }

    this._run(
      `insert into sync_outbox (entity_type, entity_id, action, payload_json, created_at)
       values (?, ?, ?, ?, ?)`,
      [entityType, entityId, action, JSON.stringify(payload), new Date().toISOString()]
    );
  }

  listOutbox() {
    return this._all('select * from sync_outbox order by op_id asc').map((row) => ({
      opId: row.op_id,
      entityType: row.entity_type,
      entityId: row.entity_id,
      action: row.action,
      payload: JSON.parse(row.payload_json),
      createdAt: row.created_at
    }));
  }

  removeOutboxOps(opIds) {
    if (!opIds || opIds.length === 0) return;
    const placeholders = opIds.map(() => '?').join(',');
    this._run(`delete from sync_outbox where op_id in (${placeholders})`, opIds);
    this.flush();
  }

  // --- Workspaces ---
  listWorkspaces() {
    return this._all(
      'select * from workspaces where deleted_at is null order by sort_order asc, updated_at asc'
    ).map((r) => ({ ...r, is_default: Boolean(r.is_default) }));
  }

  saveWorkspace(ws, queueSync = true) {
    const now = ws.updated_at || new Date().toISOString();
    const id = ws.id || `ws_${randomHex(6)}`;
    const existing = this._get('select version from workspaces where id = ?', [id]);
    const version = ws.version || (existing ? existing.version + 1 : 1);
    const record = {
      id,
      name: ws.name,
      icon: ws.icon || 'globe',
      color: ws.color || '#6366f1',
      is_default: ws.is_default ? 1 : 0,
      sort_order: Number.isFinite(ws.sort_order) ? ws.sort_order : 0,
      version,
      updated_at: now,
      deleted_at: ws.deleted_at || null
    };
    this._run(
      `insert into workspaces (id, name, icon, color, is_default, sort_order, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         name=excluded.name, icon=excluded.icon, color=excluded.color, is_default=excluded.is_default,
         sort_order=excluded.sort_order, version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [record.id, record.name, record.icon, record.color, record.is_default, record.sort_order, record.version, record.updated_at, record.deleted_at]
    );
    if (queueSync) this._enqueueOutbox('workspaces', record.id, 'upsert', { ...record, is_default: Boolean(record.is_default) });
    this.flush();
    return { ...record, is_default: Boolean(record.is_default) };
  }

  deleteWorkspace(id, queueSync = true) {
    const existing = this._get('select * from workspaces where id = ?', [id]);
    if (!existing) return;
    const now = new Date().toISOString();
    const nextVersion = existing.version + 1;
    this._run('update workspaces set deleted_at = ?, updated_at = ?, version = ? where id = ?', [now, now, nextVersion, id]);
    if (queueSync) {
      this._enqueueOutbox('workspaces', id, 'upsert', {
        ...existing,
        is_default: Boolean(existing.is_default),
        deleted_at: now,
        updated_at: now,
        version: nextVersion
      });
    }
    this.flush();
  }

  // --- Tab Groups ---
  listTabGroups(workspaceId = null) {
    if (workspaceId) {
      return this._all(
        'select * from tab_groups where deleted_at is null and workspace_id = ? order by sort_order asc',
        [workspaceId]
      ).map((r) => ({ ...r, collapsed: Boolean(r.collapsed) }));
    }
    return this._all('select * from tab_groups where deleted_at is null order by sort_order asc').map((r) => ({
      ...r,
      collapsed: Boolean(r.collapsed)
    }));
  }

  saveTabGroup(group, queueSync = true) {
    const now = group.updated_at || new Date().toISOString();
    const id = group.id || `grp_${randomHex(6)}`;
    const existing = this._get('select version from tab_groups where id = ?', [id]);
    const version = group.version || (existing ? existing.version + 1 : 1);
    const record = {
      id,
      workspace_id: group.workspace_id,
      title: group.title,
      color: group.color || '#3b82f6',
      collapsed: group.collapsed ? 1 : 0,
      sort_order: Number.isFinite(group.sort_order) ? group.sort_order : 0,
      version,
      updated_at: now,
      deleted_at: group.deleted_at || null
    };
    this._run(
      `insert into tab_groups (id, workspace_id, title, color, collapsed, sort_order, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         workspace_id=excluded.workspace_id, title=excluded.title, color=excluded.color,
         collapsed=excluded.collapsed, sort_order=excluded.sort_order, version=excluded.version,
         updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [record.id, record.workspace_id, record.title, record.color, record.collapsed, record.sort_order, record.version, record.updated_at, record.deleted_at]
    );
    if (queueSync) this._enqueueOutbox('tab_groups', record.id, 'upsert', { ...record, collapsed: Boolean(record.collapsed) });
    this.flush();
    return { ...record, collapsed: Boolean(record.collapsed) };
  }

  deleteTabGroup(id, queueSync = true) {
    const existing = this._get('select * from tab_groups where id = ?', [id]);
    if (!existing) return;
    const now = new Date().toISOString();
    const nextVersion = existing.version + 1;
    this._run('update tab_groups set deleted_at = ?, updated_at = ?, version = ? where id = ?', [now, now, nextVersion, id]);
    if (queueSync) {
      this._enqueueOutbox('tab_groups', id, 'upsert', {
        ...existing,
        collapsed: Boolean(existing.collapsed),
        deleted_at: now,
        updated_at: now,
        version: nextVersion
      });
    }
    this.flush();
  }

  // --- Tabs & Session Restoration ---
  listTabs(workspaceId = null) {
    const sql = workspaceId
      ? 'select * from tabs where deleted_at is null and workspace_id = ? order by sort_order asc, updated_at asc'
      : 'select * from tabs where deleted_at is null order by sort_order asc, updated_at asc';
    const rows = workspaceId ? this._all(sql, [workspaceId]) : this._all(sql);
    return rows.map((r) => ({ ...r, pinned: Boolean(r.pinned), is_active: Boolean(r.is_active) }));
  }

  saveTab(tab, queueSync = true) {
    const now = tab.updated_at || new Date().toISOString();
    const id = tab.id || `tab_${randomHex(6)}`;
    const existing = this._get('select version from tabs where id = ?', [id]);
    const version = tab.version || (existing ? existing.version + 1 : 1);
    const record = {
      id,
      workspace_id: tab.workspace_id || 'ws_personal',
      group_id: tab.group_id || null,
      url: tab.url || 'https://duckduckgo.com',
      title: tab.title || tab.url || 'New Tab',
      favicon: tab.favicon || null,
      pinned: tab.pinned ? 1 : 0,
      is_active: tab.is_active ? 1 : 0,
      sort_order: Number.isFinite(tab.sort_order) ? tab.sort_order : 0,
      last_accessed_at: tab.last_accessed_at || now,
      version,
      updated_at: now,
      deleted_at: tab.deleted_at || null
    };
    this._run(
      `insert into tabs (id, workspace_id, group_id, url, title, favicon, pinned, is_active, sort_order, last_accessed_at, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         workspace_id=excluded.workspace_id, group_id=excluded.group_id, url=excluded.url,
         title=excluded.title, favicon=excluded.favicon, pinned=excluded.pinned, is_active=excluded.is_active,
         sort_order=excluded.sort_order, last_accessed_at=excluded.last_accessed_at,
         version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [
        record.id, record.workspace_id, record.group_id, record.url, record.title, record.favicon,
        record.pinned, record.is_active, record.sort_order, record.last_accessed_at,
        record.version, record.updated_at, record.deleted_at
      ]
    );
    const normalized = { ...record, pinned: Boolean(record.pinned), is_active: Boolean(record.is_active) };
    if (queueSync) this._enqueueOutbox('tabs', record.id, 'upsert', normalized);
    this.flush();
    return normalized;
  }

  setActiveTab(tabId, workspaceId, queueSync = true) {
    const now = new Date().toISOString();
    const tabs = this.listTabs(workspaceId);
    for (const t of tabs) {
      const shouldBeActive = t.id === tabId;
      if (t.is_active !== shouldBeActive) {
        this.saveTab({ ...t, is_active: shouldBeActive, updated_at: now, version: t.version + 1 }, queueSync);
      }
    }
  }

  deleteTab(id, queueSync = true) {
    const existing = this._get('select * from tabs where id = ?', [id]);
    if (!existing) return;
    const now = new Date().toISOString();
    const nextVersion = existing.version + 1;
    this._run('update tabs set deleted_at = ?, updated_at = ?, version = ? where id = ?', [now, now, nextVersion, id]);
    if (queueSync) {
      this._enqueueOutbox('tabs', id, 'upsert', {
        ...existing,
        pinned: Boolean(existing.pinned),
        is_active: false,
        deleted_at: now,
        updated_at: now,
        version: nextVersion
      });
    }
    this.flush();
  }

  // --- Bookmarks ---
  listBookmarks() {
    return this._all('select * from bookmarks where deleted_at is null order by sort_order asc, updated_at desc');
  }

  saveBookmark(bm, queueSync = true) {
    const now = bm.updated_at || new Date().toISOString();
    const id = bm.id || `bm_${randomHex(6)}`;
    const existing = this._get('select version from bookmarks where id = ?', [id]);
    const version = bm.version || (existing ? existing.version + 1 : 1);
    const record = {
      id,
      folder: bm.folder || 'Bookmarks Bar',
      title: bm.title || bm.url,
      url: bm.url,
      favicon: bm.favicon || null,
      sort_order: Number.isFinite(bm.sort_order) ? bm.sort_order : 0,
      version,
      updated_at: now,
      deleted_at: bm.deleted_at || null
    };
    this._run(
      `insert into bookmarks (id, folder, title, url, favicon, sort_order, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         folder=excluded.folder, title=excluded.title, url=excluded.url, favicon=excluded.favicon,
         sort_order=excluded.sort_order, version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [record.id, record.folder, record.title, record.url, record.favicon, record.sort_order, record.version, record.updated_at, record.deleted_at]
    );
    if (queueSync) this._enqueueOutbox('bookmarks', record.id, 'upsert', record);
    this.flush();
    return record;
  }

  deleteBookmark(id, queueSync = true) {
    const existing = this._get('select * from bookmarks where id = ?', [id]);
    if (!existing) return;
    const now = new Date().toISOString();
    const nextVersion = existing.version + 1;
    this._run('update bookmarks set deleted_at = ?, updated_at = ?, version = ? where id = ?', [now, now, nextVersion, id]);
    if (queueSync) {
      this._enqueueOutbox('bookmarks', id, 'upsert', { ...existing, deleted_at: now, updated_at: now, version: nextVersion });
    }
    this.flush();
  }

  // --- Browsing History ---
  listHistory(limit = 200) {
    return this._all(
      'select * from history_entries where deleted_at is null order by visited_at desc limit ?',
      [limit]
    );
  }

  recordHistory(entry, queueSync = true) {
    const now = entry.updated_at || new Date().toISOString();
    const existingByUrl = this._get(
      'select * from history_entries where url = ? and deleted_at is null limit 1',
      [entry.url]
    );
    const id = entry.id || (existingByUrl ? existingByUrl.id : `hist_${randomHex(6)}`);
    const existing = existingByUrl || this._get('select * from history_entries where id = ?', [id]);
    const version = entry.version || (existing ? existing.version + 1 : 1);
    const visitCount = entry.visit_count || (existing ? existing.visit_count + 1 : 1);
    const record = {
      id,
      url: entry.url,
      title: entry.title || entry.url,
      visit_count: visitCount,
      visited_at: entry.visited_at || now,
      version,
      updated_at: now,
      deleted_at: entry.deleted_at || null
    };
    this._run(
      `insert into history_entries (id, url, title, visit_count, visited_at, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         url=excluded.url, title=excluded.title, visit_count=excluded.visit_count,
         visited_at=excluded.visited_at, version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [record.id, record.url, record.title, record.visit_count, record.visited_at, record.version, record.updated_at, record.deleted_at]
    );
    if (queueSync) this._enqueueOutbox('history_entries', record.id, 'upsert', record);
    this.flush();
    return record;
  }

  clearHistory(queueSync = true) {
    const rows = this._all('select * from history_entries where deleted_at is null');
    const now = new Date().toISOString();
    for (const row of rows) {
      const nextVersion = row.version + 1;
      this._run('update history_entries set deleted_at = ?, updated_at = ?, version = ? where id = ?', [now, now, nextVersion, row.id]);
      if (queueSync) {
        this._enqueueOutbox('history_entries', row.id, 'upsert', { ...row, deleted_at: now, updated_at: now, version: nextVersion });
      }
    }
    this.flush();
  }

  // --- Download Records ---
  listDownloads() {
    return this._all('select * from download_records where deleted_at is null order by started_at desc');
  }

  saveDownload(dl, queueSync = true) {
    const now = dl.updated_at || new Date().toISOString();
    const id = dl.id || `dl_${randomHex(6)}`;
    const existing = this._get('select version from download_records where id = ?', [id]);
    const version = dl.version || (existing ? existing.version + 1 : 1);
    const record = {
      id,
      url: dl.url,
      filename: dl.filename,
      save_path: dl.save_path || null,
      mime_type: dl.mime_type || null,
      total_bytes: Number(dl.total_bytes || 0),
      state: dl.state || 'completed',
      started_at: dl.started_at || now,
      version,
      updated_at: now,
      deleted_at: dl.deleted_at || null
    };
    this._run(
      `insert into download_records (id, url, filename, save_path, mime_type, total_bytes, state, started_at, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         url=excluded.url, filename=excluded.filename, save_path=excluded.save_path, mime_type=excluded.mime_type,
         total_bytes=excluded.total_bytes, state=excluded.state, started_at=excluded.started_at,
         version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [record.id, record.url, record.filename, record.save_path, record.mime_type, record.total_bytes, record.state, record.started_at, record.version, record.updated_at, record.deleted_at]
    );
    if (queueSync) this._enqueueOutbox('download_records', record.id, 'upsert', record);
    this.flush();
    return record;
  }

  // --- Extensions & Extension Settings ---
  listExtensions() {
    return this._all('select * from extensions where deleted_at is null order by name asc').map((r) => ({
      ...r,
      enabled: Boolean(r.enabled),
      settings: JSON.parse(r.settings_json || '{}')
    }));
  }

  saveExtension(ext, queueSync = true) {
    const now = ext.updated_at || new Date().toISOString();
    const id = ext.id || `ext_${randomHex(6)}`;
    const existing = this._get('select version from extensions where id = ?', [id]);
    const version = ext.version || (existing ? existing.version + 1 : 1);
    const settingsObj = ext.settings || {};
    const record = {
      id,
      name: ext.name,
      version_str: ext.version_str || '1.0.0',
      enabled: ext.enabled === false ? 0 : 1,
      settings_json: JSON.stringify(settingsObj),
      source_url: ext.source_url || null,
      version,
      updated_at: now,
      deleted_at: ext.deleted_at || null
    };
    this._run(
      `insert into extensions (id, name, version_str, enabled, settings_json, source_url, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         name=excluded.name, version_str=excluded.version_str, enabled=excluded.enabled,
         settings_json=excluded.settings_json, source_url=excluded.source_url,
         version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [record.id, record.name, record.version_str, record.enabled, record.settings_json, record.source_url, record.version, record.updated_at, record.deleted_at]
    );
    const out = {
      id: record.id,
      name: record.name,
      version_str: record.version_str,
      enabled: Boolean(record.enabled),
      settings: settingsObj,
      source_url: record.source_url,
      version: record.version,
      updated_at: record.updated_at,
      deleted_at: record.deleted_at
    };
    if (queueSync) this._enqueueOutbox('extensions', record.id, 'upsert', out);
    this.flush();
    return out;
  }

  // --- Browser Settings & Theme ---
  getSettingsState() {
    const row = this._get('select * from user_settings where id = ?', ['singleton']);
    if (!row) {
      return {
        settings: { ...DEFAULT_SETTINGS },
        theme: { ...DEFAULT_THEME },
        active_workspace_id: 'ws_personal',
        version: 1,
        updated_at: new Date().toISOString()
      };
    }
    return {
      settings: { ...DEFAULT_SETTINGS, ...JSON.parse(row.settings_json || '{}') },
      theme: { ...DEFAULT_THEME, ...JSON.parse(row.theme_json || '{}') },
      active_workspace_id: row.active_workspace_id,
      version: row.version,
      updated_at: row.updated_at
    };
  }

  saveSettingsState(partial, queueSync = true) {
    const current = this.getSettingsState();
    const now = partial.updated_at || new Date().toISOString();
    const version = partial.version || current.version + 1;
    const next = {
      settings: { ...current.settings, ...(partial.settings || {}) },
      theme: { ...current.theme, ...(partial.theme || {}) },
      active_workspace_id:
        partial.active_workspace_id !== undefined ? partial.active_workspace_id : current.active_workspace_id,
      version,
      updated_at: now
    };
    this._run(
      `insert into user_settings (id, settings_json, theme_json, active_workspace_id, version, updated_at)
       values ('singleton', ?, ?, ?, ?, ?)
       on conflict(id) do update set
         settings_json=excluded.settings_json, theme_json=excluded.theme_json,
         active_workspace_id=excluded.active_workspace_id, version=excluded.version, updated_at=excluded.updated_at`,
      [JSON.stringify(next.settings), JSON.stringify(next.theme), next.active_workspace_id, next.version, next.updated_at]
    );
    if (queueSync) this._enqueueOutbox('user_settings', 'singleton', 'upsert', next);
    this.flush();
    return next;
  }

  // --- Encrypted Vault Credentials (raw ciphertext records) ---
  listRawVaultCredentials() {
    return this._all('select * from vault_credentials where deleted_at is null order by updated_at desc');
  }

  saveRawVaultCredential(record, queueSync = true) {
    const now = record.updated_at || new Date().toISOString();
    const existing = this._get('select version from vault_credentials where id = ?', [record.id]);
    const version = record.version || (existing ? existing.version + 1 : 1);
    const full = {
      id: record.id,
      origin: record.origin,
      encrypted_payload: record.encrypted_payload,
      version,
      updated_at: now,
      deleted_at: record.deleted_at || null
    };
    this._run(
      `insert into vault_credentials (id, origin, encrypted_payload, version, updated_at, deleted_at)
       values (?, ?, ?, ?, ?, ?)
       on conflict(id) do update set
         origin=excluded.origin, encrypted_payload=excluded.encrypted_payload,
         version=excluded.version, updated_at=excluded.updated_at, deleted_at=excluded.deleted_at`,
      [full.id, full.origin, full.encrypted_payload, full.version, full.updated_at, full.deleted_at]
    );
    if (queueSync) this._enqueueOutbox('vault_credentials', full.id, 'upsert', full);
    this.flush();
    return full;
  }

  deleteRawVaultCredential(id, queueSync = true) {
    const existing = this._get('select * from vault_credentials where id = ?', [id]);
    if (!existing) return;
    const now = new Date().toISOString();
    const nextVersion = existing.version + 1;
    this._run('update vault_credentials set deleted_at = ?, updated_at = ?, version = ? where id = ?', [now, now, nextVersion, id]);
    if (queueSync) {
      this._enqueueOutbox('vault_credentials', id, 'upsert', { ...existing, deleted_at: now, updated_at: now, version: nextVersion });
    }
    this.flush();
  }

  // --- Conflict-resolving Remote Delta Application ---
  getRawEntity(table, id) {
    const allowed = new Set([
      'workspaces',
      'tab_groups',
      'tabs',
      'bookmarks',
      'history_entries',
      'download_records',
      'extensions',
      'vault_credentials'
    ]);
    if (!allowed.has(table)) throw new Error(`Invalid entity table: ${table}`);
    return this._get(`select * from ${table} where id = ?`, [id]);
  }

  /**
   * Deterministic Last-Write-Wins (LWW) + version tie-breaker conflict resolution.
   * Returns true if remote record won and was applied locally.
   */
  applyRemoteRecord(table, remote) {
    if (table === 'user_settings') {
      const local = this.getSettingsState();
      if (this._remoteWins(local, remote)) {
        this.saveSettingsState(
          {
            settings: remote.settings,
            theme: remote.theme,
            active_workspace_id: remote.active_workspace_id,
            version: remote.version,
            updated_at: remote.updated_at
          },
          false
        );
        return true;
      }
      return false;
    }

    const local = this.getRawEntity(table, remote.id);
    if (!this._remoteWins(local, remote)) {
      return false;
    }

    if (table === 'workspaces') this.saveWorkspace(remote, false);
    else if (table === 'tab_groups') this.saveTabGroup(remote, false);
    else if (table === 'tabs') this.saveTab(remote, false);
    else if (table === 'bookmarks') this.saveBookmark(remote, false);
    else if (table === 'history_entries') this.recordHistory(remote, false);
    else if (table === 'download_records') this.saveDownload(remote, false);
    else if (table === 'extensions') this.saveExtension(remote, false);
    else if (table === 'vault_credentials') this.saveRawVaultCredential(remote, false);
    return true;
  }

  _remoteWins(local, remote) {
    if (!local) return true;
    const localTime = Date.parse(local.updated_at || 0) || 0;
    const remoteTime = Date.parse(remote.updated_at || 0) || 0;
    if (remoteTime > localTime) return true;
    if (remoteTime < localTime) return false;
    return (Number(remote.version || 0) >= Number(local.version || 0));
  }

  /**
   * Export full non-deleted snapshot of this user's local environment for UI hydration.
   */
  exportEnvironmentSnapshot() {
    const settingsState = this.getSettingsState();
    return {
      workspaces: this.listWorkspaces(),
      tabGroups: this.listTabGroups(),
      tabs: this.listTabs(),
      bookmarks: this.listBookmarks(),
      history: this.listHistory(250),
      downloads: this.listDownloads(),
      extensions: this.listExtensions(),
      settings: settingsState.settings,
      theme: settingsState.theme,
      activeWorkspaceId: settingsState.active_workspace_id,
      syncPreferences: this.getSyncPreferences(),
      pendingSyncCount: this.listOutbox().length
    };
  }
}

module.exports = {
  LocalProfileDatabase,
  DEFAULT_SETTINGS,
  DEFAULT_THEME,
  DEFAULT_SYNC_PREFERENCES
};
