const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomHex } = require('../src/core/crypto');
const { LocalProfileDatabase } = require('../src/core/localDatabase');
const { VaultService } = require('../src/core/vaultService');
const { SyncEngine } = require('../src/core/syncEngine');

/**
 * Simulates a persistent cloud database backend implementing the exact
 * table contract of SupabaseCloudTransport (including per-user isolation).
 */
class InMemoryCloudStore {
  constructor() {
    this.tables = new Map();
  }

  _table(name) {
    if (!this.tables.has(name)) this.tables.set(name, new Map());
    return this.tables.get(name);
  }

  transportFor(userId) {
    const store = this;
    return {
      online: true,
      async upsertRecords(table, rows) {
        if (!this.online) throw new Error('fetch failed: network offline');
        const tbl = store._table(table);
        for (const row of rows) {
          const key = table === 'user_settings' ? userId : `${userId}:${row.id}`;
          tbl.set(key, { ...row, user_id: userId });
        }
      },
      async fetchChanges(table, sinceIso) {
        if (!this.online) throw new Error('fetch failed: network offline');
        const tbl = store._table(table);
        const sinceMs = sinceIso ? Date.parse(sinceIso) : -1;
        const results = [];
        for (const row of tbl.values()) {
          if (row.user_id !== userId) continue;
          if (!sinceIso || Date.parse(row.updated_at) > sinceMs) {
            const copy = { ...row };
            delete copy.user_id;
            results.push(copy);
          }
        }
        return results;
      },
      async updateDeviceHeartbeat() {}
    };
  }
}

test('Cross-device sync, offline queueing, conflict resolution, and sync permissions', async () => {
  const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sync-a-'));
  const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-sync-b-'));
  const cloud = new InMemoryCloudStore();
  const userId = 'user_cloud_42';
  const dek = Buffer.from(randomHex(32), 'hex');

  const dbA = await new LocalProfileDatabase({ dataDir: tmpA, accountId: userId, dek }).open();
  const vaultA = new VaultService(dbA, dek);
  const transportA = cloud.transportFor(userId);
  const syncA = new SyncEngine({ localDb: dbA, transport: transportA, deviceId: 'dev_A' });

  // Device A creates bookmarks, settings, encrypted credentials, and history
  const bm1 = dbA.saveBookmark({ id: 'bm_1', title: 'Rust Lang', url: 'https://www.rust-lang.org' });
  dbA.recordHistory({ id: 'hist_1', url: 'https://news.ycombinator.com', title: 'HN' });
  dbA.saveSettingsState({ theme: { mode: 'light', accentColor: '#ec4899' } });
  vaultA.saveCredential({ id: 'cred_1', origin: 'https://mail.example', username: 'u1', password: 'VaultSyncPassword' });

  // User disables history sync permission on Device A
  dbA.setSyncPreferences({ history: false });

  const statusA1 = await syncA.syncNow();
  assert.equal(statusA1.state, 'synced');

  // Device B logs in on a completely separate machine and syncs
  const dbB = await new LocalProfileDatabase({ dataDir: tmpB, accountId: userId, dek }).open();
  const vaultB = new VaultService(dbB, dek);
  const transportB = cloud.transportFor(userId);
  const syncB = new SyncEngine({ localDb: dbB, transport: transportB, deviceId: 'dev_B' });

  const statusB1 = await syncB.syncNow();
  assert.equal(statusB1.state, 'synced');

  // Device B received bookmark, theme, and encrypted credential, but NOT history (sync permission = false)
  assert.ok(dbB.listBookmarks().some((b) => b.id === 'bm_1' && b.title === 'Rust Lang'));
  assert.equal(dbB.getSettingsState().theme.mode, 'light');
  assert.equal(vaultB.listCredentials()[0].password, 'VaultSyncPassword');
  assert.equal(dbB.listHistory().length, 0);

  // Offline edit on Device A: delete bookmark while offline, then regain connectivity
  transportA.online = false;
  dbA.deleteBookmark(bm1.id);
  const offlineRes = await syncA.syncNow();
  assert.equal(offlineRes.state, 'offline');
  assert.ok(offlineRes.pendingOutboxCount > 0);

  // Connectivity returns -> Device A drains outbox -> Device B pulls deletion tombstone
  transportA.online = true;
  const reconnectRes = await syncA.syncNow();
  assert.equal(reconnectRes.state, 'synced');
  assert.equal(reconnectRes.pendingOutboxCount, 0);

  await syncB.syncNow();
  assert.equal(dbB.listBookmarks().some((b) => b.id === 'bm_1'), false);

  // Conflict resolution: newer timestamp wins deterministically
  const olderTime = '2026-01-01T10:00:00.000Z';
  const newerTime = '2026-01-01T10:05:00.000Z';
  dbA.saveBookmark({ id: 'bm_conflict', title: 'Older Title', url: 'https://conflict.test', updated_at: olderTime, version: 1 }, false);
  const applied = dbA.applyRemoteRecord('bookmarks', {
    id: 'bm_conflict',
    folder: 'Bookmarks Bar',
    title: 'Newer Remote Title',
    url: 'https://conflict.test',
    sort_order: 0,
    updated_at: newerTime,
    version: 2,
    deleted_at: null
  });
  assert.equal(applied, true);
  assert.equal(dbA.listBookmarks().find((b) => b.id === 'bm_conflict').title, 'Newer Remote Title');

  // Stale remote record does NOT overwrite newer local record
  const staleApplied = dbA.applyRemoteRecord('bookmarks', {
    id: 'bm_conflict',
    folder: 'Bookmarks Bar',
    title: 'Stale Title',
    url: 'https://conflict.test',
    sort_order: 0,
    updated_at: olderTime,
    version: 1,
    deleted_at: null
  });
  assert.equal(staleApplied, false);
  assert.equal(dbA.listBookmarks().find((b) => b.id === 'bm_conflict').title, 'Newer Remote Title');

  vaultA.close();
  vaultB.close();
  dbA.close();
  dbB.close();
  fs.rmSync(tmpA, { recursive: true, force: true });
  fs.rmSync(tmpB, { recursive: true, force: true });
});
