const test = require('node:test');
const assert = require('node:assert/strict');
const {
  randomHex,
  generateRecoveryKey,
  createAuthVerifier,
  verifyAuthVerifier,
  encryptAESGCM,
  decryptAESGCM,
  wrapDataKey,
  unwrapDataKey
} = require('../src/core/crypto');

test('createAuthVerifier and verifyAuthVerifier validate passwords in constant time', () => {
  const salt = randomHex(32);
  const verifier = createAuthVerifier('CorrectHorseBattery99!', salt);

  assert.equal(verifyAuthVerifier('CorrectHorseBattery99!', salt, verifier), true);
  assert.equal(verifyAuthVerifier('WrongPassword', salt, verifier), false);
  assert.equal(verifyAuthVerifier('CorrectHorseBattery99!', randomHex(32), verifier), false);
});

test('encryptAESGCM and decryptAESGCM roundtrip and reject tampered ciphertext or wrong key', () => {
  const key = Buffer.from(randomHex(32), 'hex');
  const wrongKey = Buffer.from(randomHex(32), 'hex');
  const secret = JSON.stringify({ username: 'alice', password: 's3cr3t-password' });

  const encrypted = encryptAESGCM(secret, key);
  assert.equal(encrypted.includes('s3cr3t-password'), false);
  assert.equal(decryptAESGCM(encrypted, key), secret);

  assert.throws(() => decryptAESGCM(encrypted, wrongKey));

  const parsed = JSON.parse(encrypted);
  parsed.data = Buffer.from('tampered').toString('base64');
  assert.throws(() => decryptAESGCM(JSON.stringify(parsed), key));
});

test('DEK wrapping works with both password and recovery key', () => {
  const salt = randomHex(32);
  const dek = Buffer.from(randomHex(32), 'hex');
  const recoveryKey = generateRecoveryKey();

  const wrappedByPassword = wrapDataKey(dek, 'pass1234', salt, 'password-kek');
  const wrappedByRecovery = wrapDataKey(dek, recoveryKey, salt, 'recovery-kek');

  assert.deepEqual(unwrapDataKey(wrappedByPassword, 'pass1234', salt, 'password-kek'), dek);
  assert.deepEqual(unwrapDataKey(wrappedByRecovery, recoveryKey, salt, 'recovery-kek'), dek);
  assert.throws(() => unwrapDataKey(wrappedByRecovery, 'BAD-RECOVERY-KEY', salt, 'recovery-kek'));
});
