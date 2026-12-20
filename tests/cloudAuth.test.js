const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AccountManager } = require('../src/core/accountManager');

/**
 * Simulates a Supabase Auth + Postgres RLS backend implementing the exact
 * methods invoked by AccountManager and SupabaseCloudTransport.
 */
class MockSupabaseBackend {
  constructor() {
    this.users = new Map(); // email -> { id, email, password, metadata }
    this.tables = new Map();
    this.online = true;
  }

  _table(name) {
    if (!this.tables.has(name)) this.tables.set(name, new Map());
    return this.tables.get(name);
  }

  createClient() {
    const backend = this;
    let currentUser = null;

    const client = {
      _memoryStorage: new Map(),
      auth: {
        async signUp({ email, password, options }) {
          if (!backend.online) return { data: null, error: { message: 'fetch failed' } };
          if (backend.users.has(email)) return { data: null, error: { message: 'User already registered' } };
          const user = {
            id: `uuid_${backend.users.size + 1}`,
            email,
            password,
            user_metadata: (options && options.data) || {}
          };
          backend.users.set(email, user);
          currentUser = user;
          return {
            data: { user, session: { access_token: 'tok', refresh_token: `ref_${user.id}` } },
            error: null
          };
        },
        async signInWithPassword({ email, password }) {
          if (!backend.online) return { data: null, error: { message: 'fetch failed' } };
          const user = backend.users.get(email);
          if (!user || user.password !== password) {
            return { data: null, error: { message: 'Invalid login credentials' } };
          }
          currentUser = user;
          return {
            data: { user, session: { access_token: 'tok', refresh_token: `ref_${user.id}` } },
            error: null
          };
        },
        async refreshSession({ refresh_token }) {
          if (!backend.online) return { data: null, error: { message: 'fetch failed' } };
          const uid = String(refresh_token || '').replace('ref_', '');
          const user = Array.from(backend.users.values()).find((u) => u.id === uid);
          if (!user) return { data: null, error: { message: 'Invalid refresh token' } };
          currentUser = user;
          return { data: { user, session: { access_token: 'tok2', refresh_token } }, error: null };
        },
        async signOut() {
          currentUser = null;
          return { error: null };
        },
        async updateUser({ password }) {
          if (!currentUser) return { error: { message: 'Not authenticated' } };
          currentUser.password = password;
          return { data: { user: currentUser }, error: null };
        }
      },
      from(tableName) {
        const tbl = backend._table(tableName);
        return {
          async upsert(rows, { onConflict }) {
            if (!backend.online) return { error: { message: 'fetch failed' } };
            const list = Array.isArray(rows) ? rows : [rows];
            for (const row of list) {
              const uid = row.user_id || row.id;
              if (!currentUser || uid !== currentUser.id) {
                return { error: { message: 'RLS violation' } };
              }
              const pk = onConflict === 'id' || onConflict === 'user_id' ? uid : `${uid}:${row.id}`;
              tbl.set(pk, { ...row });
            }
            return { error: null };
          },
          select() {
            const filters = [];
            let gtFilter = null;
            const builder = {
              eq(col, val) {
                filters.push([col, val]);
                return builder;
              },
              gt(col, val) {
                gtFilter = [col, val];
                return builder;
              },
              async maybeSingle() {
                if (!backend.online) return { data: null, error: { message: 'fetch failed' } };
                const rows = builder._exec();
                return { data: rows[0] || null, error: null };
              },
              then(resolve, reject) {
                if (!backend.online) {
                  return Promise.resolve({ data: null, error: { message: 'fetch failed' } }).then(resolve, reject);
                }
                return Promise.resolve({ data: builder._exec(), error: null }).then(resolve, reject);
              },
              _exec() {
                return Array.from(tbl.values()).filter((row) => {
                  const uid = row.user_id || row.id;
                  if (!currentUser || uid !== currentUser.id) return false;
                  for (const [c, v] of filters) {
                    if (row[c] !== v) return false;
                  }
                  if (gtFilter && Date.parse(row[gtFilter[0]]) <= Date.parse(gtFilter[1])) {
                    return false;
                  }
                  return true;
                });
              }
            };
            return builder;
          }
        };
      }
    };
    return client;
  }
}

test('Cloud account registration, cross-device login, offline fallback, and logout persistence', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cloud-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-cloud-b-'));
  const backend = new MockSupabaseBackend();

  const mgrA = new AccountManager({ dataDir: dirA, clientFactory: () => backend.createClient() });
  mgrA.saveCloudConfig({ supabaseUrl: 'https://test.supabase.co', supabaseAnonKey: 'anon-test' });

  // 1. Register cloud user on Computer A
  const reg = await mgrA.registerCloudAccount({
    email: 'claire@example.com',
    password: 'CloudPassword!99',
    displayName: 'Claire'
  });
  assert.equal(reg.requiresEmailConfirmation, false);
  assert.equal(reg.account.mode, 'cloud');

  // Claire saves bookmarks, tabs, and E2EE credential on Computer A, then logs out
  mgrA.activeSession.localDb.saveBookmark({ title: 'Supabase', url: 'https://supabase.com' });
  mgrA.activeSession.localDb.saveTab({ workspace_id: 'ws_personal', url: 'https://docs.supabase.com', title: 'Docs', is_active: true });
  mgrA.activeSession.vault.saveCredential({ origin: 'https://supabase.com', username: 'claire', password: 'ClaireSecretPassword' });
  await mgrA.logout();

  // 2. Claire logs in on Computer B (fresh installation, empty deviceRegistry)
  const mgrB = new AccountManager({ dataDir: dirB, clientFactory: () => backend.createClient() });
  mgrB.saveCloudConfig({ supabaseUrl: 'https://test.supabase.co', supabaseAnonKey: 'anon-test' });

  const loginB = await mgrB.login({ emailOrUsername: 'claire@example.com', password: 'CloudPassword!99' });
  assert.ok(loginB.snapshot.bookmarks.some((b) => b.url === 'https://supabase.com'));
  assert.ok(loginB.snapshot.tabs.some((t) => t.url === 'https://docs.supabase.com'));
  assert.equal(mgrB.activeSession.vault.listCredentials()[0].password, 'ClaireSecretPassword');
  await mgrB.logout();

  // 3. Computer B loses internet -> Claire can still log in offline using cached verifier & edit locally
  backend.online = false;
  const offlineLoginB = await mgrB.login({ emailOrUsername: 'claire@example.com', password: 'CloudPassword!99' });
  assert.equal(offlineLoginB.account.offlineMode, true);
  mgrB.activeSession.localDb.saveBookmark({ title: 'Offline Note', url: 'https://offline.local' });

  // 4. Internet comes back -> syncNow() refreshes session & drains outbox to cloud
  backend.online = true;
  const syncRes = await mgrB.syncNow();
  assert.equal(syncRes.syncStatus.state, 'synced');
  assert.equal(syncRes.syncStatus.pendingOutboxCount, 0);
  await mgrB.logout();

  // 5. Computer A logs back in and receives the bookmark created offline on Computer B
  const loginA2 = await mgrA.login({ emailOrUsername: 'claire@example.com', password: 'CloudPassword!99' });
  assert.ok(loginA2.snapshot.bookmarks.some((b) => b.url === 'https://offline.local'));
  await mgrA.logout();

  fs.rmSync(dirA, { recursive: true, force: true });
  fs.rmSync(dirB, { recursive: true, force: true });
});
