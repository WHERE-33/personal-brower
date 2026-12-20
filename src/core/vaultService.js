const {
  deriveSubKey,
  encryptAESGCM,
  decryptAESGCM,
  randomHex
} = require('./crypto');

/**
 * End-to-End Encrypted credential vault per account.
 * Credentials are encrypted with a dedicated vault subkey derived from the user's DEK,
 * so neither the local disk nor Supabase Postgres ever stores plaintext passwords.
 */
class VaultService {
  constructor(localDb, dek) {
    this.localDb = localDb;
    this.vaultKey = deriveSubKey(dek, 'e2ee-credential-vault');
  }

  listCredentials() {
    const rows = this.localDb.listRawVaultCredentials();
    return rows.map((row) => {
      try {
        const secret = JSON.parse(decryptAESGCM(row.encrypted_payload, this.vaultKey));
        return {
          id: row.id,
          origin: row.origin,
          username: secret.username || '',
          password: secret.password || '',
          notes: secret.notes || '',
          updated_at: row.updated_at,
          version: row.version
        };
      } catch {
        return {
          id: row.id,
          origin: row.origin,
          username: '[Unable to decrypt]',
          password: '',
          notes: '',
          decryptionError: true,
          updated_at: row.updated_at,
          version: row.version
        };
      }
    });
  }

  saveCredential({ id, origin, username, password, notes = '' }) {
    if (!origin || !username || !password) {
      throw new Error('Origin, username, and password are required');
    }
    const cleanOrigin = String(origin).trim();
    const credId = id || `cred_${randomHex(6)}`;
    const encryptedPayload = encryptAESGCM(
      JSON.stringify({ username, password, notes }),
      this.vaultKey
    );

    const saved = this.localDb.saveRawVaultCredential({
      id: credId,
      origin: cleanOrigin,
      encrypted_payload: encryptedPayload
    });

    return {
      id: saved.id,
      origin: saved.origin,
      username,
      password,
      notes,
      updated_at: saved.updated_at,
      version: saved.version
    };
  }

  deleteCredential(id) {
    this.localDb.deleteRawVaultCredential(id);
  }

  close() {
    if (this.vaultKey) {
      this.vaultKey.fill(0);
    }
  }
}

module.exports = { VaultService };
