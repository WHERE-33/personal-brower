const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AccountManager } = require('../src/core/accountManager');

test('Multi-account isolation, logout cleanup, session restoration, and recovery key', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pw-isolation-'));
  const manager = new AccountManager({ dataDir });

  // 1. Register Alice (local account)
  const aliceReg = await manager.registerLocalAccount({
    username: 'alice',
    password: 'alice-password-1',
    displayName: 'Alice'
  });
  assert.ok(aliceReg.recoveryKey);
  assert.equal(aliceReg.account.displayName, 'Alice');

  // Alice adds private bookmarks, tabs, history, and encrypted credential
  const aliceDb = manager.activeSession.localDb;
  aliceDb.saveBookmark({ title: 'Alice Private Bank', url: 'https://bank.alice.test' });
  aliceDb.saveTab({ workspace_id: 'ws_personal', url: 'https://mail.alice.test', title: 'Alice Mail', is_active: true });
  aliceDb.recordHistory({ url: 'https://secret.alice.test', title: 'Alice Secret' });
  manager.activeSession.vault.saveCredential({
    origin: 'https://bank.alice.test',
    username: 'alice_bank',
    password: 'AliceBankPassword!'
  });

  const alicePartition = manager.activeSession.partition;

  // 2. Alice logs out -> session closes, keys cleared, zero active session
  const logoutRes = await manager.logout();
  assert.equal(logoutRes.loggedOut, true);
  assert.equal(manager.activeSession, null);
  assert.equal(manager.getActiveAccountSummary(), null);

  // Public account switcher exposes metadata only, never private browsing data
  const publicTiles = manager.listDeviceAccounts();
  assert.equal(publicTiles.length, 1);
  assert.equal(JSON.stringify(publicTiles).includes('bank.alice.test'), false);
  assert.equal(JSON.stringify(publicTiles).includes('AliceBankPassword!'), false);

  // 3. Register Bob on the exact same browser installation
  const bobReg = await manager.registerLocalAccount({
    username: 'bob',
    password: 'bob-password-1',
    displayName: 'Bob'
  });
  assert.notEqual(bobReg.account.partition, alicePartition);

  // Bob sees ZERO of Alice's data
  assert.equal(bobReg.snapshot.bookmarks.length, 0);
  assert.equal(bobReg.snapshot.history.length, 0);
  assert.equal(bobReg.snapshot.tabs.some((t) => t.url.includes('alice.test')), false);
  assert.equal(manager.activeSession.vault.listCredentials().length, 0);

  await manager.logout();

  // 4. Wrong password cannot unlock Alice's account
  await assert.rejects(() =>
    manager.login({ emailOrUsername: 'alice', password: 'wrong-password' })
  );

  // 5. Alice recovers password using her Recovery Key and logs in with new password
  const recRes = await manager.recoverWithRecoveryKey({
    emailOrUsername: 'alice',
    recoveryKey: aliceReg.recoveryKey,
    newPassword: 'alice-new-password-2'
  });
  assert.equal(recRes.recovered, true);

  const aliceLogin = await manager.login({
    emailOrUsername: 'alice',
    password: 'alice-new-password-2'
  });

  // Alice's full session, bookmarks, history, and encrypted vault are restored!
  assert.ok(aliceLogin.snapshot.bookmarks.some((b) => b.url === 'https://bank.alice.test'));
  assert.ok(aliceLogin.snapshot.tabs.some((t) => t.url === 'https://mail.alice.test'));
  assert.ok(aliceLogin.snapshot.history.some((h) => h.url === 'https://secret.alice.test'));
  assert.equal(manager.activeSession.vault.listCredentials()[0].password, 'AliceBankPassword!');

  await manager.logout();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
