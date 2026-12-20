const crypto = require('crypto');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;

/**
 * Generate a random hex string of `bytes` length.
 */
function randomHex(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Generate a human-readable recovery key (e.g., XXXX-XXXX-XXXX-XXXX-XXXX-XXXX).
 */
function generateRecoveryKey() {
  const raw = crypto.randomBytes(18).toString('hex').toUpperCase();
  return raw.match(/.{1,4}/g).join('-');
}

/**
 * Derive a 32-byte key from a secret (password or recovery key) and salt using scrypt.
 */
function deriveKey(secret, saltHex, info = 'master') {
  const saltBuf = Buffer.from(saltHex, 'hex');
  const master = crypto.scryptSync(String(secret), saltBuf, KEY_LEN, SCRYPT_PARAMS);
  const subKey = crypto.hkdfSync('sha256', master, saltBuf, Buffer.from(info, 'utf8'), KEY_LEN);
  master.fill(0);
  return Buffer.from(subKey);
}

/**
 * Derive a subkey from an existing 32-byte Buffer key using HKDF-SHA256.
 */
function deriveSubKey(baseKey, info) {
  return Buffer.from(
    crypto.hkdfSync('sha256', baseKey, Buffer.alloc(0), Buffer.from(info, 'utf8'), KEY_LEN)
  );
}

/**
 * Create a verifier hash for offline password authentication (timing-safe comparable).
 */
function createAuthVerifier(password, saltHex) {
  const authKey = deriveKey(password, saltHex, 'offline-auth');
  const digest = crypto.createHash('sha256').update(authKey).digest('hex');
  authKey.fill(0);
  return digest;
}

/**
 * Verify a password against a stored offlineAuthVerifier in constant time.
 */
function verifyAuthVerifier(password, saltHex, expectedDigestHex) {
  if (!expectedDigestHex) return false;
  const candidateHex = createAuthVerifier(password, saltHex);
  const a = Buffer.from(candidateHex, 'hex');
  const b = Buffer.from(expectedDigestHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Encrypt arbitrary UTF-8 string or Buffer with AES-256-GCM.
 * Returns compact JSON string: {"v":1,"iv":"...","tag":"...","data":"..."}
 */
function encryptAESGCM(plaintext, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const input = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8');
  const encrypted = Buffer.concat([cipher.update(input), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    data: encrypted.toString('base64')
  });
}

/**
 * Decrypt AES-256-GCM payload produced by encryptAESGCM. Returns Buffer.
 */
function decryptAESGCMToBuffer(payloadJson, keyBuf) {
  const parsed = typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson;
  if (!parsed || parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.data) {
    throw new Error('Invalid encrypted payload format');
  }
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    keyBuf,
    Buffer.from(parsed.iv, 'hex')
  );
  decipher.setAuthTag(Buffer.from(parsed.tag, 'hex'));
  return Buffer.concat([
    decipher.update(Buffer.from(parsed.data, 'base64')),
    decipher.final()
  ]);
}

/**
 * Decrypt AES-256-GCM payload to UTF-8 string.
 */
function decryptAESGCM(payloadJson, keyBuf) {
  return decryptAESGCMToBuffer(payloadJson, keyBuf).toString('utf8');
}

/**
 * Wrap a 32-byte DEK using a secret (password or recovery key) and salt.
 */
function wrapDataKey(dekBuf, secret, saltHex, info = 'kek') {
  const kek = deriveKey(secret, saltHex, info);
  try {
    return encryptAESGCM(dekBuf.toString('hex'), kek);
  } finally {
    kek.fill(0);
  }
}

/**
 * Unwrap a 32-byte DEK using a secret (password or recovery key) and salt.
 */
function unwrapDataKey(wrappedJson, secret, saltHex, info = 'kek') {
  const kek = deriveKey(secret, saltHex, info);
  try {
    const hex = decryptAESGCM(wrappedJson, kek);
    return Buffer.from(hex, 'hex');
  } finally {
    kek.fill(0);
  }
}

module.exports = {
  randomHex,
  generateRecoveryKey,
  deriveKey,
  deriveSubKey,
  createAuthVerifier,
  verifyAuthVerifier,
  encryptAESGCM,
  decryptAESGCM,
  decryptAESGCMToBuffer,
  wrapDataKey,
  unwrapDataKey
};
