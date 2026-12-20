const os = require('os');
const {
  randomHex,
  generateRecoveryKey,
  createAuthVerifier,
  verifyAuthVerifier,
  wrapDataKey,
  unwrapDataKey
} = require('./crypto');
const { DeviceRegistry } = require('./deviceRegistry');
const { LocalProfileDatabase } = require('./localDatabase');
const { VaultService } = require('./vaultService');
const {
  SupabaseConfigStore,
  createIsolatedSupabaseClient,
  SupabaseCloudTransport
} = require('./supabaseClient');
const { SyncEngine, isNetworkOrOfflineError } = require('./syncEngine');

/**
 * Central orchestrator for account registration, login, logout, recovery,
 * profile management, and per-account isolated browsing environments.
 */
class AccountManager {
  constructor({ dataDir, clientFactory = createIsolatedSupabaseClient }) {
    this.dataDir = dataDir;
    this.registry = new DeviceRegistry(dataDir);
    this.configStore = new SupabaseConfigStore(dataDir);
    this.clientFactory = clientFactory;
    this.deviceId = this.registry.getOrCreateDeviceId();
    this.activeSession = null;
  }

  getCloudConfig() {
    return this.configStore.getConfig();
  }

  saveCloudConfig(cfg) {
    return this.configStore.saveConfig(cfg);
  }

  listDeviceAccounts() {
    return this.registry.listPublicAccounts();
  }

  getActiveAccountSummary() {
    if (!this.activeSession) return null;
    return {
      accountId: this.activeSession.accountId,
      email: this.activeSession.email,
      displayName: this.activeSession.displayName,
      avatarColor: this.activeSession.avatarColor,
      mode: this.activeSession.mode,
      offlineMode: this.activeSession.offlineMode,
      partition: this.activeSession.partition,
      syncStatus: this.activeSession.syncEngine.getStatus()
    };
  }

  _requireActiveSession() {
    if (!this.activeSession) {
      throw new Error('No active authenticated browser session');
    }
    return this.activeSession;
  }

  _buildSupabaseClient() {
    const cfg = this.configStore.getConfig();
    if (!cfg.configured) {
      throw new Error(
        'Cloud sync backend is not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY in .env or Cloud Settings, or create a Local-Only account.'
      );
    }
    return this.clientFactory(cfg.supabaseUrl, cfg.supabaseAnonKey);
  }

  /**
   * Register a new Cloud account backed by Supabase Auth + Postgres RLS.
   */
  async registerCloudAccount({ email, password, displayName, avatarColor = '#6366f1' }) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail || !password || password.length < 8) {
      throw new Error('Valid email and password (minimum 8 characters) are required');
    }
    const cleanName = String(displayName || cleanEmail.split('@')[0]).trim();
    const supabase = this._buildSupabaseClient();

    const { data, error } = await supabase.auth.signUp({
      email: cleanEmail,
      password,
      options: {
        data: { display_name: cleanName }
      }
    });
    if (error) throw new Error(error.message);
    if (!data || !data.user) {
      throw new Error('Cloud registration did not return a user record');
    }

    const accountId = data.user.id;
    const vaultSalt = randomHex(32);
    const dek = Buffer.from(randomHex(32), 'hex');
    const recoveryKey = generateRecoveryKey();
    const wrappedDek = wrapDataKey(dek, password, vaultSalt, 'password-kek');
    const recoveryWrappedDek = wrapDataKey(dek, recoveryKey, vaultSalt, 'recovery-kek');
    const offlineAuthVerifier = createAuthVerifier(password, vaultSalt);
    const vaultVerifier = JSON.stringify({ wrappedDek, recoveryWrappedDek });

    this.registry.upsertAccountRecord({
      accountId,
      email: cleanEmail,
      displayName: cleanName,
      avatarColor,
      mode: 'cloud',
      vaultSalt,
      offlineAuthVerifier,
      wrappedDek,
      recoveryWrappedDek,
      createdAt: new Date().toISOString(),
      lastLoginAt: data.session ? new Date().toISOString() : null
    });

    if (!data.session) {
      dek.fill(0);
      return {
        requiresEmailConfirmation: true,
        accountId,
        email: cleanEmail,
        recoveryKey
      };
    }

    await supabase.from('user_profiles').upsert(
      {
        id: accountId,
        email: cleanEmail,
        display_name: cleanName,
        avatar_color: avatarColor,
        vault_salt: vaultSalt,
        vault_verifier: vaultVerifier
      },
      { onConflict: 'id' }
    );

    const sessionInfo = await this._openAuthenticatedEnvironment({
      accountId,
      email: cleanEmail,
      displayName: cleanName,
      avatarColor,
      mode: 'cloud',
      dek,
      supabase,
      offlineMode: false
    });

    return {
      requiresEmailConfirmation: false,
      recoveryKey,
      ...sessionInfo
    };
  }

  /**
   * Register an optional Local-Only account (never sends data to cloud).
   */
  async registerLocalAccount({ username, password, displayName, avatarColor = '#10b981' }) {
    const cleanUser = String(username || '').trim().toLowerCase();
    if (!cleanUser || !password || password.length < 6) {
      throw new Error('Username and password (minimum 6 characters) are required');
    }
    if (this.registry.findByEmail(cleanUser)) {
      throw new Error('An account with this username/email already exists on this device');
    }

    const accountId = `local_${randomHex(10)}`;
    const cleanName = String(displayName || cleanUser).trim();
    const vaultSalt = randomHex(32);
    const dek = Buffer.from(randomHex(32), 'hex');
    const recoveryKey = generateRecoveryKey();
    const wrappedDek = wrapDataKey(dek, password, vaultSalt, 'password-kek');
    const recoveryWrappedDek = wrapDataKey(dek, recoveryKey, vaultSalt, 'recovery-kek');
    const offlineAuthVerifier = createAuthVerifier(password, vaultSalt);
    const now = new Date().toISOString();

    this.registry.upsertAccountRecord({
      accountId,
      email: cleanUser,
      displayName: cleanName,
      avatarColor,
      mode: 'local',
      vaultSalt,
      offlineAuthVerifier,
      wrappedDek,
      recoveryWrappedDek,
      createdAt: now,
      lastLoginAt: now
    });

    const sessionInfo = await this._openAuthenticatedEnvironment({
      accountId,
      email: cleanUser,
      displayName: cleanName,
      avatarColor,
      mode: 'local',
      dek,
      supabase: null,
      offlineMode: false
    });

    return {
      recoveryKey,
      ...sessionInfo
    };
  }

  /**
   * Authenticate user (Cloud online, Cloud offline fallback, or Local-Only)
   * and connect their isolated browser environment.
   */
  async login({ emailOrUsername, password, accountId = null }) {
    if (this.activeSession) {
      await this.logout();
    }

    const existingRecord = accountId
      ? this.registry.getAccountRecord(accountId)
      : this.registry.findByEmail(emailOrUsername);

    const identifier = String(emailOrUsername || (existingRecord ? existingRecord.email : '')).trim().toLowerCase();
    if (!identifier || !password) {
      throw new Error('Account identifier and password are required');
    }

    // Branch 1: Local-only account
    if (existingRecord && existingRecord.mode === 'local') {
      const ok = verifyAuthVerifier(password, existingRecord.vaultSalt, existingRecord.offlineAuthVerifier);
      if (!ok) {
        throw new Error('Invalid password for local account');
      }
      const dek = unwrapDataKey(existingRecord.wrappedDek, password, existingRecord.vaultSalt, 'password-kek');
      this.registry.upsertAccountRecord({
        accountId: existingRecord.accountId,
        lastLoginAt: new Date().toISOString()
      });
      return this._openAuthenticatedEnvironment({
        accountId: existingRecord.accountId,
        email: existingRecord.email,
        displayName: existingRecord.displayName,
        avatarColor: existingRecord.avatarColor,
        mode: 'local',
        dek,
        supabase: null,
        offlineMode: false
      });
    }

    // Branch 2: Cloud account
    let supabase = null;
    try {
      supabase = this._buildSupabaseClient();
      const { data, error } = await supabase.auth.signInWithPassword({
        email: identifier,
        password
      });

      if (error) {
        if (isNetworkOrOfflineError(error) && existingRecord) {
          return this._loginCloudOfflineFallback(existingRecord, password);
        }
        throw new Error(error.message);
      }

      const user = data.user;
      const resolvedId = user.id;

      // Load cloud profile & E2EE vault key metadata
      const { data: profile } = await supabase
        .from('user_profiles')
        .select('*')
        .eq('id', resolvedId)
        .maybeSingle();

      let vaultSalt = (profile && profile.vault_salt) || (existingRecord && existingRecord.vaultSalt) || randomHex(32);
      let wrappedDek = null;
      let recoveryWrappedDek = existingRecord ? existingRecord.recoveryWrappedDek : null;
      let dek = null;

      if (profile && profile.vault_verifier) {
        try {
          const parsedVerifier = JSON.parse(profile.vault_verifier);
          wrappedDek = parsedVerifier.wrappedDek;
          recoveryWrappedDek = parsedVerifier.recoveryWrappedDek || recoveryWrappedDek;
          dek = unwrapDataKey(wrappedDek, password, vaultSalt, 'password-kek');
        } catch {
          throw new Error(
            'Your password changed on another device or reset flow. Use Account Recovery Key to unlock your encrypted vault.'
          );
        }
      } else if (existingRecord && existingRecord.wrappedDek) {
        dek = unwrapDataKey(existingRecord.wrappedDek, password, vaultSalt, 'password-kek');
        wrappedDek = existingRecord.wrappedDek;
      } else {
        dek = Buffer.from(randomHex(32), 'hex');
        wrappedDek = wrapDataKey(dek, password, vaultSalt, 'password-kek');
      }

      const displayName =
        (profile && profile.display_name) ||
        (user.user_metadata && user.user_metadata.display_name) ||
        (existingRecord && existingRecord.displayName) ||
        identifier.split('@')[0];
      const avatarColor =
        (profile && profile.avatar_color) ||
        (existingRecord && existingRecord.avatarColor) ||
        '#6366f1';

      // Ensure user_profiles row has vault metadata synced
      if (!profile || !profile.vault_verifier) {
        await supabase.from('user_profiles').upsert(
          {
            id: resolvedId,
            email: identifier,
            display_name: displayName,
            avatar_color: avatarColor,
            vault_salt: vaultSalt,
            vault_verifier: JSON.stringify({ wrappedDek, recoveryWrappedDek })
          },
          { onConflict: 'id' }
        );
      }

      const offlineAuthVerifier = createAuthVerifier(password, vaultSalt);
      this.registry.upsertAccountRecord({
        accountId: resolvedId,
        email: identifier,
        displayName,
        avatarColor,
        mode: 'cloud',
        vaultSalt,
        offlineAuthVerifier,
        wrappedDek,
        recoveryWrappedDek,
        lastLoginAt: new Date().toISOString()
      });

      const sessionInfo = await this._openAuthenticatedEnvironment({
        accountId: resolvedId,
        email: identifier,
        displayName,
        avatarColor,
        mode: 'cloud',
        dek,
        supabase,
        offlineMode: false
      });

      if (profile && profile.sync_preferences) {
        this.activeSession.localDb.setSyncPreferences(profile.sync_preferences);
      }

      // Initial cross-device synchronization on login
      if (data.session && data.session.refresh_token) {
        this.activeSession.localDb.setMeta('supabase_refresh_token', data.session.refresh_token);
      }
      await this.activeSession.syncEngine.syncNow();
      return {
        ...sessionInfo,
        snapshot: this.activeSession.localDb.exportEnvironmentSnapshot(),
        syncStatus: this.activeSession.syncEngine.getStatus()
      };
    } catch (err) {
      if (isNetworkOrOfflineError(err) && existingRecord) {
        return this._loginCloudOfflineFallback(existingRecord, password);
      }
      throw err;
    }
  }

  async _loginCloudOfflineFallback(existingRecord, password) {
    const ok = verifyAuthVerifier(password, existingRecord.vaultSalt, existingRecord.offlineAuthVerifier);
    if (!ok) {
      throw new Error('Offline authentication failed: invalid password');
    }
    const dek = unwrapDataKey(existingRecord.wrappedDek, password, existingRecord.vaultSalt, 'password-kek');
    this.registry.upsertAccountRecord({
      accountId: existingRecord.accountId,
      lastLoginAt: new Date().toISOString()
    });
    return this._openAuthenticatedEnvironment({
      accountId: existingRecord.accountId,
      email: existingRecord.email,
      displayName: existingRecord.displayName,
      avatarColor: existingRecord.avatarColor,
      mode: 'cloud',
      dek,
      supabase: null,
      offlineMode: true
    });
  }

  async _openAuthenticatedEnvironment({ accountId, email, displayName, avatarColor, mode, dek, supabase, offlineMode }) {
    const localDb = new LocalProfileDatabase({
      dataDir: this.dataDir,
      accountId,
      dek
    });
    await localDb.open();

    const vault = new VaultService(localDb, dek);
    const transport = mode === 'cloud' && supabase && !offlineMode
      ? new SupabaseCloudTransport(supabase, accountId)
      : null;

    const syncEngine = new SyncEngine({
      localDb,
      transport,
      deviceId: this.deviceId,
      deviceName: os.hostname(),
      platform: process.platform
    });

    const partition = `persist:acct_${accountId}`;
    this.activeSession = {
      accountId,
      email,
      displayName,
      avatarColor,
      mode,
      offlineMode,
      partition,
      dek,
      supabase,
      localDb,
      vault,
      syncEngine
    };

    return {
      account: this.getActiveAccountSummary(),
      snapshot: localDb.exportEnvironmentSnapshot(),
      syncStatus: syncEngine.getStatus()
    };
  }

  /**
   * Sends a Supabase password reset email for cloud accounts.
   */
  async sendCloudRecoveryEmail(email) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) throw new Error('Email is required');
    const supabase = this._buildSupabaseClient();
    const { error } = await supabase.auth.resetPasswordForEmail(cleanEmail);
    if (error) throw new Error(error.message);
    return { sent: true, email: cleanEmail };
  }

  /**
   * Recovers a local or cached account using its Recovery Key and sets a new password
   * without losing the encrypted vault or local database.
   */
  async recoverWithRecoveryKey({ emailOrUsername, recoveryKey, newPassword }) {
    const record = this.registry.findByEmail(emailOrUsername);
    if (!record || !record.recoveryWrappedDek) {
      throw new Error('No recoverable local account key found on this device for that identifier');
    }
    if (!newPassword || newPassword.length < 6) {
      throw new Error('New password must be at least 6 characters');
    }

    let dek;
    try {
      dek = unwrapDataKey(record.recoveryWrappedDek, String(recoveryKey).trim(), record.vaultSalt, 'recovery-kek');
    } catch {
      throw new Error('Invalid recovery key');
    }

    const newWrappedDek = wrapDataKey(dek, newPassword, record.vaultSalt, 'password-kek');
    const newVerifier = createAuthVerifier(newPassword, record.vaultSalt);
    dek.fill(0);

    this.registry.upsertAccountRecord({
      accountId: record.accountId,
      wrappedDek: newWrappedDek,
      offlineAuthVerifier: newVerifier
    });

    return { recovered: true, accountId: record.accountId, email: record.email };
  }

  async changePassword({ currentPassword, newPassword }) {
    const session = this._requireActiveSession();
    const record = this.registry.getAccountRecord(session.accountId);
    if (!verifyAuthVerifier(currentPassword, record.vaultSalt, record.offlineAuthVerifier)) {
      throw new Error('Current password is incorrect');
    }
    if (!newPassword || newPassword.length < 6) {
      throw new Error('New password must be at least 6 characters');
    }

    const newWrappedDek = wrapDataKey(session.dek, newPassword, record.vaultSalt, 'password-kek');
    const newVerifier = createAuthVerifier(newPassword, record.vaultSalt);

    if (session.mode === 'cloud' && session.supabase && !session.offlineMode) {
      const { error } = await session.supabase.auth.updateUser({ password: newPassword });
      if (error) throw new Error(error.message);
      await session.supabase
        .from('user_profiles')
        .update({
          vault_verifier: JSON.stringify({
            wrappedDek: newWrappedDek,
            recoveryWrappedDek: record.recoveryWrappedDek
          }),
          updated_at: new Date().toISOString()
        })
        .eq('id', session.accountId);
    }

    this.registry.upsertAccountRecord({
      accountId: session.accountId,
      wrappedDek: newWrappedDek,
      offlineAuthVerifier: newVerifier
    });

    return { updated: true };
  }

  async updateProfile({ displayName, avatarColor, syncPreferences }) {
    const session = this._requireActiveSession();
    const nextName = displayName !== undefined ? String(displayName).trim() : session.displayName;
    const nextColor = avatarColor !== undefined ? avatarColor : session.avatarColor;
    let nextPrefs = session.localDb.getSyncPreferences();

    if (syncPreferences) {
      nextPrefs = session.localDb.setSyncPreferences(syncPreferences);
    }

    session.displayName = nextName;
    session.avatarColor = nextColor;

    this.registry.upsertAccountRecord({
      accountId: session.accountId,
      displayName: nextName,
      avatarColor: nextColor
    });

    if (session.mode === 'cloud' && session.supabase && !session.offlineMode) {
      const { error } = await session.supabase
        .from('user_profiles')
        .update({
          display_name: nextName,
          avatar_color: nextColor,
          sync_preferences: nextPrefs,
          updated_at: new Date().toISOString()
        })
        .eq('id', session.accountId);
      if (error && !isNetworkOrOfflineError(error)) {
        throw new Error(error.message);
      }
    }

    return {
      account: this.getActiveAccountSummary(),
      syncPreferences: nextPrefs
    };
  }

  async syncNow() {
    const session = this._requireActiveSession();
    if (session.mode === 'cloud' && !session.syncEngine.transport) {
      const cfg = this.configStore.getConfig();
      if (cfg.configured) {
        try {
          if (!session.supabase) {
            const refreshToken = session.localDb.getMeta('supabase_refresh_token');
            if (refreshToken) {
              const client = this.clientFactory(cfg.supabaseUrl, cfg.supabaseAnonKey);
              const { data, error } = await client.auth.refreshSession({ refresh_token: refreshToken });
              if (!error && data && data.session) {
                session.supabase = client;
                session.offlineMode = false;
                if (data.session.refresh_token) {
                  session.localDb.setMeta('supabase_refresh_token', data.session.refresh_token);
                }
              }
            }
          }
          if (session.supabase) {
            session.syncEngine.setTransport(new SupabaseCloudTransport(session.supabase, session.accountId));
          }
        } catch {
          // Remain offline gracefully
        }
      }
    }
    const status = await session.syncEngine.syncNow();
    return {
      syncStatus: status,
      snapshot: session.localDb.exportEnvironmentSnapshot()
    };
  }

  /**
   * Cleanly save & sync latest changes, wipe in-memory keys & session state,
   * close encrypted SQLite DB, and return to login screen without deleting cloud data.
   */
  async logout() {
    if (!this.activeSession) {
      return { loggedOut: true };
    }

    const session = this.activeSession;
    const clearVolatile = !session.localDb.closed
      ? Boolean(session.localDb.getSettingsState().settings.clearVolatileCookiesOnLogout)
      : false;

    try {
      if (session.mode === 'cloud') {
        await session.syncEngine.syncNow();
      }
    } catch {
      // Local changes remain safely queued in encrypted sync_outbox
    }

    try {
      session.vault.close();
    } catch {}
    try {
      session.localDb.close();
    } catch {}
    if (session.dek) {
      session.dek.fill(0);
    }
    if (session.supabase) {
      try {
        await session.supabase.auth.signOut({ scope: 'local' });
      } catch {}
      if (session.supabase._memoryStorage) {
        session.supabase._memoryStorage.clear();
      }
    }

    const partition = session.partition;
    this.activeSession = null;
    return {
      loggedOut: true,
      previousPartition: partition,
      clearVolatileCookiesOnLogout: clearVolatile
    };
  }
}

module.exports = { AccountManager };
