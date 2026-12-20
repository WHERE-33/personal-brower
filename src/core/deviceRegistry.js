const fs = require('fs');
const path = require('path');

/**
 * Stores ONLY public device-level account switcher metadata (no private browsing data).
 * Allows multiple accounts on one installation to see their login card without leaking
 * history, bookmarks, tabs, passwords, or cookies before authentication.
 */
class DeviceRegistry {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.registryPath = path.join(dataDir, 'registry.json');
    this.deviceIdPath = path.join(dataDir, 'device-id.txt');
    fs.mkdirSync(dataDir, { recursive: true });
  }

  getOrCreateDeviceId() {
    if (fs.existsSync(this.deviceIdPath)) {
      const existing = fs.readFileSync(this.deviceIdPath, 'utf8').trim();
      if (existing) return existing;
    }
    const { randomHex } = require('./crypto');
    const id = `dev_${randomHex(12)}`;
    fs.writeFileSync(this.deviceIdPath, id, { mode: 0o600 });
    return id;
  }

  _read() {
    if (!fs.existsSync(this.registryPath)) {
      return { accounts: {} };
    }
    try {
      const raw = fs.readFileSync(this.registryPath, 'utf8');
      const parsed = JSON.parse(raw);
      return { accounts: parsed.accounts || {} };
    } catch {
      return { accounts: {} };
    }
  }

  _write(data) {
    const tmpPath = `${this.registryPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, this.registryPath);
  }

  /**
   * Returns sanitized list of accounts known on this device for the login screen.
   * Deliberately omits auth verifiers and wrapped keys.
   */
  listPublicAccounts() {
    const { accounts } = this._read();
    return Object.values(accounts)
      .map((acct) => ({
        accountId: acct.accountId,
        email: acct.email,
        displayName: acct.displayName,
        avatarColor: acct.avatarColor || '#6366f1',
        mode: acct.mode || 'cloud',
        lastLoginAt: acct.lastLoginAt || null,
        createdAt: acct.createdAt || null
      }))
      .sort((a, b) => (b.lastLoginAt || '').localeCompare(a.lastLoginAt || ''));
  }

  getAccountRecord(accountId) {
    const { accounts } = this._read();
    return accounts[accountId] || null;
  }

  findByEmail(email) {
    const normalized = String(email || '').trim().toLowerCase();
    const { accounts } = this._read();
    return Object.values(accounts).find(
      (a) => String(a.email || '').trim().toLowerCase() === normalized
    ) || null;
  }

  upsertAccountRecord(record) {
    if (!record || !record.accountId) {
      throw new Error('accountId is required');
    }
    const data = this._read();
    const existing = data.accounts[record.accountId] || {};
    data.accounts[record.accountId] = {
      ...existing,
      ...record,
      updatedAt: new Date().toISOString()
    };
    this._write(data);
    return data.accounts[record.accountId];
  }

  removeLocalAccountReference(accountId) {
    const data = this._read();
    delete data.accounts[accountId];
    this._write(data);
  }
}

module.exports = { DeviceRegistry };
