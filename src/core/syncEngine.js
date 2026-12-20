const ENTITY_TO_SYNC_PREF = {
  workspaces: 'workspaces',
  tab_groups: 'tab_groups',
  tabs: 'tabs',
  bookmarks: 'bookmarks',
  history_entries: 'history',
  download_records: 'downloads',
  extensions: 'extensions',
  vault_credentials: 'credentials'
};

const SYNC_TABLES = [
  'workspaces',
  'tab_groups',
  'tabs',
  'bookmarks',
  'history_entries',
  'download_records',
  'extensions',
  'vault_credentials',
  'user_settings'
];

function isNetworkOrOfflineError(err) {
  if (!err) return false;
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes('fetch failed') ||
    msg.includes('network') ||
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout') ||
    msg.includes('offline')
  );
}

/**
 * Offline-first bidirectional sync engine with:
 * - Outbox queue for local offline edits
 * - Explicit per-category sync permission enforcement
 * - Deterministic LWW + version + soft-delete tombstone conflict resolution
 */
class SyncEngine {
  constructor({ localDb, transport, deviceId, deviceName = 'Desktop', platform = process.platform }) {
    this.localDb = localDb;
    this.transport = transport; // null for local-only accounts or unauthenticated offline sessions
    this.deviceId = deviceId;
    this.deviceName = deviceName;
    this.platform = platform;
    this.syncing = false;
    this.lastStatus = {
      state: transport ? 'idle' : 'local',
      lastSyncedAt: localDb.getMeta('last_synced_at'),
      lastError: null,
      pushedCount: 0,
      pulledCount: 0
    };
  }

  setTransport(transport) {
    this.transport = transport;
    this.lastStatus.state = transport ? 'idle' : 'local';
  }

  getStatus() {
    return {
      ...this.lastStatus,
      pendingOutboxCount: this.localDb.listOutbox().length
    };
  }

  _isCategoryEnabled(table, prefs) {
    if (table === 'user_settings') {
      return Boolean(prefs.settings || prefs.themes);
    }
    const prefKey = ENTITY_TO_SYNC_PREF[table];
    return prefKey ? Boolean(prefs[prefKey]) : true;
  }

  async syncNow() {
    if (!this.transport) {
      this.lastStatus = {
        ...this.lastStatus,
        state: 'local',
        lastError: null
      };
      return this.getStatus();
    }
    if (this.syncing) {
      return this.getStatus();
    }

    this.syncing = true;
    this.lastStatus.state = 'syncing';
    let pushedCount = 0;
    let pulledCount = 0;

    try {
      const prefs = this.localDb.getSyncPreferences();

      // 1. Push phase: drain outbox for enabled sync categories
      const outbox = this.localDb.listOutbox();
      const grouped = new Map();
      const ackOpIds = [];

      for (const op of outbox) {
        if (!this._isCategoryEnabled(op.entityType, prefs)) {
          ackOpIds.push(op.opId);
          continue;
        }
        if (!grouped.has(op.entityType)) {
          grouped.set(op.entityType, []);
        }
        grouped.get(op.entityType).push(op);
      }

      for (const [table, ops] of grouped.entries()) {
        // Coalesce multiple mutations for the same entityId keeping latest payload
        const deduped = new Map();
        for (const op of ops) {
          deduped.set(op.entityId, op.payload);
        }
        const rows = Array.from(deduped.values());
        await this.transport.upsertRecords(table, rows);
        pushedCount += rows.length;
        for (const op of ops) {
          ackOpIds.push(op.opId);
        }
      }

      if (ackOpIds.length > 0) {
        this.localDb.removeOutboxOps(ackOpIds);
      }

      // 2. Pull phase: fetch remote deltas since last_synced_at
      const lastSyncedAt = this.localDb.getMeta('last_synced_at');
      const syncStartIso = new Date().toISOString();

      for (const table of SYNC_TABLES) {
        if (!this._isCategoryEnabled(table, prefs)) continue;
        const remoteRows = await this.transport.fetchChanges(table, lastSyncedAt);
        for (const remoteRow of remoteRows) {
          if (table === 'user_settings') {
            const filtered = { ...remoteRow };
            const current = this.localDb.getSettingsState();
            if (!prefs.settings) filtered.settings = current.settings;
            if (!prefs.themes) filtered.theme = current.theme;
            if (this.localDb.applyRemoteRecord(table, filtered)) {
              pulledCount += 1;
            }
          } else if (this.localDb.applyRemoteRecord(table, remoteRow)) {
            pulledCount += 1;
          }
        }
      }

      // 3. Update sync checkpoint & device heartbeat
      this.localDb.setMeta('last_synced_at', syncStartIso);
      if (this.transport.updateDeviceHeartbeat) {
        await this.transport.updateDeviceHeartbeat({
          deviceId: this.deviceId,
          deviceName: this.deviceName,
          platform: this.platform
        });
      }

      this.lastStatus = {
        state: 'synced',
        lastSyncedAt: syncStartIso,
        lastError: null,
        pushedCount,
        pulledCount
      };
      return this.getStatus();
    } catch (err) {
      const offline = isNetworkOrOfflineError(err);
      this.lastStatus = {
        ...this.lastStatus,
        state: offline ? 'offline' : 'error',
        lastError: err.message || String(err),
        pushedCount,
        pulledCount
      };
      return this.getStatus();
    } finally {
      this.syncing = false;
    }
  }
}

module.exports = {
  SyncEngine,
  SYNC_TABLES,
  ENTITY_TO_SYNC_PREF,
  isNetworkOrOfflineError
};
