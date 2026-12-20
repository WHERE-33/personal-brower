const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

/**
 * Loads Supabase URL and Anon Key from environment variables or `<dataDir>/cloud-config.json`.
 * Never uses shared browser localStorage for auth tokens; each authenticated session
 * uses an isolated in-memory storage adapter.
 */
class SupabaseConfigStore {
  constructor(dataDir) {
    this.configPath = path.join(dataDir, 'cloud-config.json');
  }

  getConfig() {
    let fileCfg = {};
    if (fs.existsSync(this.configPath)) {
      try {
        fileCfg = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      } catch {
        fileCfg = {};
      }
    }
    const url = process.env.SUPABASE_URL || fileCfg.supabaseUrl || '';
    const anonKey = process.env.SUPABASE_ANON_KEY || fileCfg.supabaseAnonKey || '';
    return {
      supabaseUrl: url.trim(),
      supabaseAnonKey: anonKey.trim(),
      configured: Boolean(url && anonKey && !url.includes('your-project-ref'))
    };
  }

  saveConfig({ supabaseUrl, supabaseAnonKey }) {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    fs.writeFileSync(
      this.configPath,
      JSON.stringify(
        {
          supabaseUrl: String(supabaseUrl || '').trim(),
          supabaseAnonKey: String(supabaseAnonKey || '').trim()
        },
        null,
        2
      ),
      { mode: 0o600 }
    );
    return this.getConfig();
  }
}

/**
 * Isolated per-session in-memory storage so Supabase auth tokens never leak
 * across accounts or persist in shared renderer storage.
 */
function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    }
  };
}

function createIsolatedSupabaseClient(supabaseUrl, supabaseAnonKey) {
  if (!supabaseUrl || !supabaseAnonKey) {
    return null;
  }
  const memoryStorage = createMemoryStorage();
  const client = createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      storage: memoryStorage,
      autoRefreshToken: true,
      persistSession: false,
      detectSessionInUrl: false
    }
  });
  client._memoryStorage = memoryStorage;
  return client;
}

/**
 * Real Supabase Postgres transport implementing push/pull operations for SyncEngine.
 */
class SupabaseCloudTransport {
  constructor(client, userId) {
    this.client = client;
    this.userId = userId;
  }

  async upsertRecords(table, rows) {
    if (!rows || rows.length === 0) return;
    if (table === 'user_settings') {
      const latest = rows[rows.length - 1];
      const { error } = await this.client.from('user_settings').upsert(
        {
          user_id: this.userId,
          settings: latest.settings,
          theme: latest.theme,
          active_workspace_id: latest.active_workspace_id,
          version: latest.version,
          updated_at: latest.updated_at
        },
        { onConflict: 'user_id' }
      );
      if (error) throw error;
      return;
    }

    const mapped = rows.map((row) => this._mapOutboundRow(table, row));
    const { error } = await this.client
      .from(table)
      .upsert(mapped, { onConflict: 'user_id,id' });
    if (error) throw error;
  }

  async fetchChanges(table, sinceIso) {
    let query = this.client.from(table).select('*').eq('user_id', this.userId);
    if (sinceIso) {
      query = query.gt('updated_at', sinceIso);
    }
    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map((row) => this._mapInboundRow(table, row));
  }

  async updateDeviceHeartbeat({ deviceId, deviceName, platform }) {
    const now = new Date().toISOString();
    const { error } = await this.client.from('device_sessions').upsert(
      {
        user_id: this.userId,
        id: deviceId,
        device_name: deviceName,
        platform,
        last_sync_at: now,
        updated_at: now
      },
      { onConflict: 'user_id,id' }
    );
    if (error) throw error;
  }

  _mapOutboundRow(table, row) {
    const base = { ...row, user_id: this.userId };
    if (table === 'extensions') {
      base.settings = row.settings || JSON.parse(row.settings_json || '{}');
      delete base.settings_json;
    }
    return base;
  }

  _mapInboundRow(table, row) {
    const copy = { ...row };
    delete copy.user_id;
    return copy;
  }
}

module.exports = {
  SupabaseConfigStore,
  createIsolatedSupabaseClient,
  SupabaseCloudTransport
};
