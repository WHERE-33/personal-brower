const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomHex } = require('../src/core/crypto');
const { LocalProfileDatabase } = require('../src/core/localDatabase');
const { VaultService } = require('../src/core/vaultService');

test('LocalProfileDatabase encrypts SQLite at rest and persists full browser environment', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-storage-'));
  const dek = Buffer.from(randomHex(32), 'hex');
  const accountId = 'acct_test_1';

  const db = new LocalProfileDatabase({ dataDir: tmpDir, accountId, dek });
  await db.open();

  const ws = db.saveWorkspace({ name: 'Research', color: '#14b8a6' });
  const grp = db.saveTabGroup({ workspace_id: ws.id, title: 'Docs', color: '#f59e0b' });
  const tab = db.saveTab({ workspace_id: ws.id, group_id: grp.id, url: 'https://example.org', title: 'Example', is_active: true });
  db.saveBookmark({ title: 'MDN Docs', url: 'https://developer.mozilla.org' });
  db.recordHistory({ url: 'https://developer.mozilla.org', title: 'MDN Web Docs' });
  db.saveDownload({ url: 'https://example.org/file.zip', filename: 'file.zip', total_bytes: 2048 });
  db.saveExtension({ name: 'uBlock Origin', version_str: '1.58.0', enabled: true, settings: { strict: true } });
  db.saveSettingsState({ theme: { mode: 'light', accentColor: '#10b981' }, active_workspace_id: ws.id });

  const vault = new VaultService(db, dek);
  vault.saveCredential({ origin: 'https://github.com', username: 'alice', password: 'MySecretVaultPassword!' });
  vault.close();
  db.close();

  // Verify database file on disk is AES-256-GCM encrypted (no plaintext leaks)
  const rawDisk = fs.readFileSync(path.join(tmpDir, 'profiles', accountId, 'profile.db.enc'), 'utf8');
  assert.equal(rawDisk.includes('developer.mozilla.org'), false);
  assert.equal(rawDisk.includes('MySecretVaultPassword!'), false);
  assert.equal(rawDisk.includes('uBlock Origin'), false);

  // Verify wrong DEK cannot open the encrypted database
  const wrongDek = Buffer.from(randomHex(32), 'hex');
  const badDb = new LocalProfileDatabase({ dataDir: tmpDir, accountId, dek: wrongDek });
  await assert.rejects(() => badDb.open());

  // Reopen with valid DEK and verify full environment restoration
  const reopened = new LocalProfileDatabase({ dataDir: tmpDir, accountId, dek });
  await reopened.open();
  const snap = reopened.exportEnvironmentSnapshot();

  assert.equal(snap.activeWorkspaceId, ws.id);
  assert.ok(snap.workspaces.some((w) => w.name === 'Research'));
  assert.ok(snap.tabGroups.some((g) => g.title === 'Docs'));
  assert.ok(snap.tabs.some((t) => t.id === tab.id && t.url === 'https://example.org'));
  assert.ok(snap.bookmarks.some((b) => b.url === 'https://developer.mozilla.org'));
  assert.ok(snap.history.some((h) => h.url === 'https://developer.mozilla.org'));
  assert.ok(snap.downloads.some((d) => d.filename === 'file.zip'));
  assert.ok(snap.extensions.some((e) => e.name === 'uBlock Origin' && e.settings.strict === true));
  assert.equal(snap.theme.mode, 'light');

  const reopenedVault = new VaultService(reopened, dek);
  const creds = reopenedVault.listCredentials();
  assert.equal(creds.length, 1);
  assert.equal(creds[0].password, 'MySecretVaultPassword!');

  reopenedVault.close();
  reopened.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
