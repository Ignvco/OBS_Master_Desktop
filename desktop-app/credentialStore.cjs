'use strict';

/**
 * OBS MASTER — Secure OBS WebSocket Credential Vault (Electron Main Process Only).
 *
 * Security invariants (ADR-04-CREDENTIALS):
 * - NEVER stores passwords in plaintext on disk.
 * - NEVER accepts Electron Linux `basic_text` or `unknown` backend as persistent storage.
 * - NEVER calls `safeStorage.setUsePlainTextEncryption(true)`.
 * - NEVER exposes plaintext passwords or generic decrypt operations to the renderer.
 * - Computes OBS WebSocket v5 SHA-256 challenge-response inside Electron main process.
 * - Falls back strictly to volatile process-memory session storage when no OS vault exists.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const VAULT_FILE = 'obs-credentials.enc';
const MAX_PASSWORD_LENGTH = 1024;
const MAX_CHALLENGE_LENGTH = 512;

const ALLOWED_LINUX_BACKENDS = new Set([
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
]);

function sha256Base64(input) {
  return crypto.createHash('sha256').update(input, 'utf8').digest('base64');
}

function atomicWriteFile0600(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmpPath, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch { /* Windows NTFS ignores POSIX chmod */ }
}

function createCredentialVault({ userDataDir, safeStorage, platform = process.platform }) {
  if (!userDataDir || typeof userDataDir !== 'string') {
    throw new Error('userDataDir is required for credential vault');
  }
  const vaultPath = path.join(userDataDir, VAULT_FILE);
  let sessionSecret = null;

  async function inspectBackend() {
    if (!safeStorage) {
      return {
        backend: 'unavailable',
        persistentAvailable: false,
        reason: 'safeStorage API unavailable',
      };
    }

    let encryptionAvailable = false;
    try {
      if (typeof safeStorage.isAsyncEncryptionAvailable === 'function') {
        encryptionAvailable = Boolean(await safeStorage.isAsyncEncryptionAvailable());
      } else if (typeof safeStorage.isEncryptionAvailable === 'function') {
        encryptionAvailable = Boolean(safeStorage.isEncryptionAvailable());
      }
    } catch {
      encryptionAvailable = false;
    }

    if (platform === 'linux') {
      let linuxBackend = 'unknown';
      try {
        if (typeof safeStorage.getSelectedStorageBackend === 'function') {
          linuxBackend = String(safeStorage.getSelectedStorageBackend() || 'unknown');
        }
      } catch {
        linuxBackend = 'unknown';
      }
      if (!ALLOWED_LINUX_BACKENDS.has(linuxBackend)) {
        return {
          backend: linuxBackend,
          persistentAvailable: false,
          reason: linuxBackend === 'basic_text'
            ? 'Linux basic_text backend rejected (not secure persistent storage).'
            : `Linux backend "${linuxBackend}" is not a verified OS keyring.`,
        };
      }
      return {
        backend: linuxBackend,
        persistentAvailable: encryptionAvailable,
        reason: encryptionAvailable ? undefined : 'OS keyring not ready.',
      };
    }

    if (platform === 'darwin') {
      return {
        backend: encryptionAvailable ? 'keychain' : 'unavailable',
        persistentAvailable: encryptionAvailable,
        reason: encryptionAvailable ? undefined : 'macOS Keychain encryption unavailable.',
      };
    }

    if (platform === 'win32') {
      return {
        backend: encryptionAvailable ? 'dpapi' : 'unavailable',
        persistentAvailable: encryptionAvailable,
        reason: encryptionAvailable ? undefined : 'Windows DPAPI encryption unavailable.',
      };
    }

    return {
      backend: 'unsupported',
      persistentAvailable: false,
      reason: `Unsupported platform "${platform}" for persistent OS encryption.`,
    };
  }

  function hasVaultFile() {
    try {
      return fs.existsSync(vaultPath);
    } catch {
      return false;
    }
  }

  async function encryptSecret(plainText) {
    if (typeof safeStorage.encryptStringAsync === 'function') {
      return await safeStorage.encryptStringAsync(plainText);
    }
    return safeStorage.encryptString(plainText);
  }

  async function decryptSecret(buffer) {
    if (typeof safeStorage.decryptStringAsync === 'function') {
      const res = await safeStorage.decryptStringAsync(buffer);
      if (res && typeof res === 'object' && typeof res.result === 'string') {
        return { result: res.result, shouldReEncrypt: Boolean(res.shouldReEncrypt) };
      }
      return { result: String(res || ''), shouldReEncrypt: false };
    }
    return { result: safeStorage.decryptString(buffer), shouldReEncrypt: false };
  }

  async function getStatus() {
    const info = await inspectBackend();
    const persistentStored = info.persistentAvailable && hasVaultFile();
    const hasSession = typeof sessionSecret === 'string' && sessionSecret.length > 0;
    const storageMode = persistentStored
      ? 'os_keychain'
      : hasSession
        ? 'session_memory'
        : 'none';
    return {
      available: true,
      backend: info.backend,
      persistentAvailable: info.persistentAvailable,
      storageMode,
      hasPassword: persistentStored || hasSession,
      ...(info.reason ? { reason: info.reason } : {}),
    };
  }

  async function setPassword(password) {
    if (typeof password !== 'string') {
      throw new Error('Contraseña inválida.');
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new Error('La contraseña excede la longitud máxima permitida.');
    }
    if (password.length === 0) {
      return await clearPassword();
    }

    const info = await inspectBackend();
    if (info.persistentAvailable) {
      const encrypted = await encryptSecret(password);
      if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
        throw new Error('El almacén seguro no produjo un bloque cifrado válido.');
      }
      const record = {
        version: 1,
        backend: info.backend,
        ciphertextBase64: encrypted.toString('base64'),
        updatedAt: new Date().toISOString(),
      };
      atomicWriteFile0600(vaultPath, JSON.stringify(record));
      // Clear volatile copy so secret is not duplicated unnecessarily when persisted.
      sessionSecret = null;
      return {
        available: true,
        backend: info.backend,
        persistentAvailable: true,
        storageMode: 'os_keychain',
        hasPassword: true,
      };
    }

    // No secure OS keyring (including Linux basic_text): NEVER persist plaintext to disk.
    sessionSecret = password;
    return {
      available: true,
      backend: info.backend,
      persistentAvailable: false,
      storageMode: 'session_memory',
      hasPassword: true,
      reason: info.reason,
    };
  }

  async function clearPassword() {
    sessionSecret = null;
    try {
      if (fs.existsSync(vaultPath)) {
        fs.unlinkSync(vaultPath);
      }
    } catch { /* ignore */ }
    return await getStatus();
  }

  async function resolveSecretInternal() {
    if (typeof sessionSecret === 'string' && sessionSecret.length > 0) {
      return sessionSecret;
    }
    const info = await inspectBackend();
    if (!info.persistentAvailable || !hasVaultFile()) {
      return null;
    }
    const raw = fs.readFileSync(vaultPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || typeof parsed.ciphertextBase64 !== 'string' || !parsed.ciphertextBase64) {
      throw new Error('Archivo de credenciales OBS inválido o corrupto.');
    }
    const cipherBuf = Buffer.from(parsed.ciphertextBase64, 'base64');
    const { result, shouldReEncrypt } = await decryptSecret(cipherBuf);
    if (shouldReEncrypt && result) {
      await setPassword(result);
    }
    return result;
  }

  /**
   * Computes OBS WebSocket v5 authentication hash inside main process without exposing the password.
   */
  async function computeAuthResponse(challenge, salt) {
    if (
      typeof challenge !== 'string' || !challenge || challenge.length > MAX_CHALLENGE_LENGTH
      || typeof salt !== 'string' || !salt || salt.length > MAX_CHALLENGE_LENGTH
    ) {
      return { ok: false, code: 'INVALID_CHALLENGE' };
    }
    try {
      const secretPassword = await resolveSecretInternal();
      if (!secretPassword) {
        return { ok: false, code: 'NO_PASSWORD' };
      }
      const secretHash = sha256Base64(secretPassword + salt);
      const authResponse = sha256Base64(secretHash + challenge);
      return { ok: true, authResponse };
    } catch {
      return { ok: false, code: 'VAULT_READ_ERROR' };
    }
  }

  return {
    getStatus,
    setPassword,
    clearPassword,
    computeAuthResponse,
  };
}

module.exports = {
  createCredentialVault,
  ALLOWED_LINUX_BACKENDS,
  VAULT_FILE,
};
