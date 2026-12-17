/**
 * OBS WebSocket Credential Manager & Safe Legacy Migration (Checkpoints 04.6 & 04.7).
 *
 * Guarantees:
 * - NEVER writes passwords to localStorage, sessionStorage, or HTTP endpoints.
 * - Delegates persistent storage and OBS v5 SHA-256 challenge computation to Electron's
 *   main-process `obsMasterSecurity` bridge (safeStorage) when running in desktop mode.
 * - Falls back strictly to volatile in-memory session storage when no OS keyring is available.
 * - Migrates legacy plaintext passwords idempotently without creating new plaintext copies.
 */

import type { OBSConnectionConfig } from '../types/index.ts';

export const OBS_CONFIG_STORAGE_KEY = 'stdq_obs_connection_config';
export const OBS_LEGACY_STORAGE_KEY = 'stdq_obs_master_connection_v3';

export type CredentialStorageMode = 'os_keychain' | 'session_memory' | 'none';

export interface OBSCredentialStatus {
  available: boolean;
  backend: string;
  persistentAvailable: boolean;
  storageMode: CredentialStorageMode;
  hasPassword: boolean;
  migratedFromLegacy?: boolean;
  rotationRecommended?: boolean;
  reason?: string;
}

export interface CredentialMigrationResult {
  detectedLegacySecret: boolean;
  migrated: boolean;
  removedLegacySecret: boolean;
  requiresReentryOnRestart: boolean;
  rotationRecommended: boolean;
  storageMode: CredentialStorageMode;
  error?: string;
}

export interface ElectronSecurityBridge {
  getCredentialStatus: () => Promise<OBSCredentialStatus>;
  setCredentialPassword: (password: string) => Promise<OBSCredentialStatus>;
  clearCredentialPassword: () => Promise<OBSCredentialStatus>;
  computeObsAuthResponse: (challenge: string, salt: string) => Promise<{ ok: boolean; authResponse?: string; code?: string }>;
}

async function sha256Base64WebCrypto(str: string): Promise<string> {
  const buffer = new TextEncoder().encode(str);
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const binary = String.fromCharCode(...new Uint8Array(digest));
  return btoa(binary);
}

function getElectronBridge(): ElectronSecurityBridge | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { obsMasterSecurity?: ElectronSecurityBridge }).obsMasterSecurity;
  if (
    candidate
    && typeof candidate.getCredentialStatus === 'function'
    && typeof candidate.setCredentialPassword === 'function'
    && typeof candidate.clearCredentialPassword === 'function'
    && typeof candidate.computeObsAuthResponse === 'function'
  ) {
    return candidate;
  }
  return null;
}

export function stripPasswordFromConfig(config: Partial<OBSConnectionConfig>): Omit<Partial<OBSConnectionConfig>, 'password'> {
  const sanitized: Record<string, unknown> = {};
  if (typeof config.host === 'string') sanitized.host = config.host;
  if (typeof config.port === 'number' && Number.isFinite(config.port)) sanitized.port = config.port;
  if (typeof config.autoConnect === 'boolean') sanitized.autoConnect = config.autoConnect;
  if (typeof config.useSsl === 'boolean') sanitized.useSsl = config.useSsl;
  return sanitized;
}

export class OBSCredentialManager {
  // Strictly volatile in-memory secret used ONLY when Electron OS vault is unavailable or in browser mode.
  private sessionPassword: string | null = null;
  private lastStatus: OBSCredentialStatus = {
    available: false,
    backend: 'browser_session',
    persistentAvailable: false,
    storageMode: 'none',
    hasPassword: false,
  };
  private migrationDone = false;

  public loadSanitizedConfig(defaults: OBSConnectionConfig): OBSConnectionConfig {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(OBS_CONFIG_STORAGE_KEY) : null;
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<OBSConnectionConfig>;
        return {
          ...defaults,
          ...stripPasswordFromConfig(parsed),
          password: '', // Never expose stored password into React state / config
        };
      }
    } catch {
      // Fallback to defaults
    }
    return { ...defaults, password: '' };
  }

  public saveSanitizedConfig(config: OBSConnectionConfig): void {
    try {
      if (typeof localStorage === 'undefined') return;
      const sanitized = stripPasswordFromConfig(config);
      localStorage.setItem(OBS_CONFIG_STORAGE_KEY, JSON.stringify(sanitized));
    } catch {
      // Non-fatal storage error
    }
  }

  public getCachedStatus(): OBSCredentialStatus {
    return { ...this.lastStatus };
  }

  public async refreshStatus(): Promise<OBSCredentialStatus> {
    const bridge = getElectronBridge();
    if (bridge) {
      try {
        const status = await bridge.getCredentialStatus();
        this.lastStatus = {
          ...status,
          migratedFromLegacy: this.lastStatus.migratedFromLegacy,
          rotationRecommended: this.lastStatus.rotationRecommended,
        };
        return this.getCachedStatus();
      } catch {
        this.lastStatus = {
          available: false,
          backend: 'bridge_error',
          persistentAvailable: false,
          storageMode: this.sessionPassword ? 'session_memory' : 'none',
          hasPassword: Boolean(this.sessionPassword),
          reason: 'No se pudo consultar el almacén seguro de credenciales.',
        };
        return this.getCachedStatus();
      }
    }

    this.lastStatus = {
      available: false,
      backend: 'browser_session',
      persistentAvailable: false,
      storageMode: this.sessionPassword ? 'session_memory' : 'none',
      hasPassword: Boolean(this.sessionPassword),
      reason: 'Modo navegador sin almacén seguro del SO; contraseña retenida solo en memoria de sesión.',
    };
    return this.getCachedStatus();
  }

  public async setPassword(password: string): Promise<OBSCredentialStatus> {
    const clean = typeof password === 'string' ? password : '';
    if (!clean) {
      return await this.clearPassword();
    }
    const bridge = getElectronBridge();
    if (bridge) {
      const status = await bridge.setCredentialPassword(clean);
      // Never retain duplicate plaintext in renderer when main vault accepted it.
      this.sessionPassword = null;
      this.lastStatus = {
        ...status,
        migratedFromLegacy: this.lastStatus.migratedFromLegacy,
        rotationRecommended: this.lastStatus.rotationRecommended,
      };
      return this.getCachedStatus();
    }
    // Browser / unit-test mode: volatile session memory ONLY, never written to localStorage.
    this.sessionPassword = clean;
    this.lastStatus = {
      available: false,
      backend: 'browser_session',
      persistentAvailable: false,
      storageMode: 'session_memory',
      hasPassword: true,
      reason: 'Almacén seguro del SO no disponible; contraseña retenida solo en memoria de sesión.',
    };
    return this.getCachedStatus();
  }

  public async clearPassword(): Promise<OBSCredentialStatus> {
    this.sessionPassword = null;
    const bridge = getElectronBridge();
    if (bridge) {
      const status = await bridge.clearCredentialPassword();
      this.lastStatus = status;
      return this.getCachedStatus();
    }
    this.lastStatus = {
      available: false,
      backend: 'browser_session',
      persistentAvailable: false,
      storageMode: 'none',
      hasPassword: false,
    };
    return this.getCachedStatus();
  }

  /**
   * Computes OBS WebSocket v5 challenge-response without leaking password to logs or disk.
   * When Electron main vault is present, password never leaves Electron main process.
   */
  public async computeAuthResponse(challenge: string, salt: string): Promise<{ ok: true; authResponse: string } | { ok: false; code: string }> {
    const bridge = getElectronBridge();
    if (bridge) {
      const res = await bridge.computeObsAuthResponse(challenge, salt);
      if (res && res.ok && typeof res.authResponse === 'string') {
        return { ok: true, authResponse: res.authResponse };
      }
      // If bridge had no stored password but volatile sessionPassword exists (edge fallback), use it
      if (!this.sessionPassword) {
        return { ok: false, code: res?.code || 'NO_PASSWORD' };
      }
    }
    const pwd = this.sessionPassword ?? '';
    const secret = await sha256Base64WebCrypto(pwd + salt);
    const authResponse = await sha256Base64WebCrypto(secret + challenge);
    return { ok: true, authResponse };
  }

  /**
   * Idempotent migration from legacy plaintext localStorage OBS config (Checkpoint 04.7).
   * - Never deletes legacy secret before secure persistence succeeds (when backend is persistent).
   * - Removes plaintext from localStorage once migrated or moved into volatile session memory.
   * - Never includes secrets in error messages or logs.
   */
  public async migrateLegacyCredentials(options?: { force?: boolean }): Promise<CredentialMigrationResult> {
    if (this.migrationDone && !options?.force) {
      const status = await this.refreshStatus();
      return {
        detectedLegacySecret: false,
        migrated: Boolean(status.migratedFromLegacy),
        removedLegacySecret: false,
        requiresReentryOnRestart: !status.persistentAvailable,
        rotationRecommended: Boolean(status.rotationRecommended),
        storageMode: status.storageMode,
      };
    }

    let legacyPassword = '';
    let parsedPrimary: Record<string, unknown> | null = null;
    let foundInLegacyV3 = false;

    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(OBS_CONFIG_STORAGE_KEY);
        if (raw) {
          parsedPrimary = JSON.parse(raw) as Record<string, unknown>;
          if (typeof parsedPrimary?.password === 'string' && parsedPrimary.password.length > 0) {
            legacyPassword = parsedPrimary.password;
          }
        }
        const rawV3 = localStorage.getItem(OBS_LEGACY_STORAGE_KEY);
        if (rawV3) {
          const parsedV3 = JSON.parse(rawV3) as Record<string, unknown>;
          if (typeof parsedV3?.password === 'string' && parsedV3.password.length > 0) {
            foundInLegacyV3 = true;
            if (!legacyPassword) legacyPassword = parsedV3.password;
          }
        }
      }
    } catch {
      // Ignore corrupt legacy JSON
    }

    if (!legacyPassword) {
      this.migrationDone = true;
      const status = await this.refreshStatus();
      return {
        detectedLegacySecret: false,
        migrated: false,
        removedLegacySecret: false,
        requiresReentryOnRestart: !status.persistentAvailable,
        rotationRecommended: false,
        storageMode: status.storageMode,
      };
    }

    const bridge = getElectronBridge();
    if (bridge) {
      try {
        const preStatus = await bridge.getCredentialStatus();
        if (preStatus.persistentAvailable) {
          // Step 1: Write into OS encrypted vault FIRST
          const saved = await bridge.setCredentialPassword(legacyPassword);
          // Step 2: Verify stored before deleting legacy plaintext
          const verified = await bridge.getCredentialStatus();
          if (!saved.hasPassword || !verified.hasPassword || verified.storageMode !== 'os_keychain') {
            return {
              detectedLegacySecret: true,
              migrated: false,
              removedLegacySecret: false,
              requiresReentryOnRestart: true,
              rotationRecommended: true,
              storageMode: verified.storageMode,
              error: 'No se pudo verificar el guardado seguro; se preservó el origen para reintento.',
            };
          }
          // Step 3: Remove legacy plaintext ONLY after verified secure migration
          this.stripLegacyPlaintextKeys(parsedPrimary, foundInLegacyV3);
          this.migrationDone = true;
          this.lastStatus = {
            ...verified,
            migratedFromLegacy: true,
            rotationRecommended: true,
          };
          return {
            detectedLegacySecret: true,
            migrated: true,
            removedLegacySecret: true,
            requiresReentryOnRestart: false,
            rotationRecommended: true,
            storageMode: 'os_keychain',
          };
        }

        // Secure backend unavailable (e.g. Linux basic_text): move to volatile session memory and strip plaintext from disk.
        const saved = await bridge.setCredentialPassword(legacyPassword);
        this.stripLegacyPlaintextKeys(parsedPrimary, foundInLegacyV3);
        this.migrationDone = true;
        this.lastStatus = {
          ...saved,
          migratedFromLegacy: true,
          rotationRecommended: true,
        };
        return {
          detectedLegacySecret: true,
          migrated: false,
          removedLegacySecret: true,
          requiresReentryOnRestart: true,
          rotationRecommended: true,
          storageMode: 'session_memory',
        };
      } catch {
        // Interrupted migration: NEVER delete legacy secret before verification, and NEVER leak password in error
        return {
          detectedLegacySecret: true,
          migrated: false,
          removedLegacySecret: false,
          requiresReentryOnRestart: true,
          rotationRecommended: true,
          storageMode: 'none',
          error: 'Migración interrumpida al acceder al almacén seguro; no se eliminó el origen.',
        };
      }
    }

    // Pure browser / non-Electron mode: keep in volatile session memory and remove plaintext from localStorage
    this.sessionPassword = legacyPassword;
    this.stripLegacyPlaintextKeys(parsedPrimary, foundInLegacyV3);
    this.migrationDone = true;
    this.lastStatus = {
      available: false,
      backend: 'browser_session',
      persistentAvailable: false,
      storageMode: 'session_memory',
      hasPassword: true,
      migratedFromLegacy: true,
      rotationRecommended: true,
    };
    return {
      detectedLegacySecret: true,
      migrated: false,
      removedLegacySecret: true,
      requiresReentryOnRestart: true,
      rotationRecommended: true,
      storageMode: 'session_memory',
    };
  }

  private stripLegacyPlaintextKeys(parsedPrimary: Record<string, unknown> | null, foundInLegacyV3: boolean): void {
    if (typeof localStorage === 'undefined') return;
    try {
      if (parsedPrimary) {
        const clean = stripPasswordFromConfig(parsedPrimary as Partial<OBSConnectionConfig>);
        localStorage.setItem(OBS_CONFIG_STORAGE_KEY, JSON.stringify(clean));
      }
      if (foundInLegacyV3) {
        const rawV3 = localStorage.getItem(OBS_LEGACY_STORAGE_KEY);
        if (rawV3) {
          const parsedV3 = JSON.parse(rawV3) as Record<string, unknown>;
          delete parsedV3.password;
          localStorage.setItem(OBS_LEGACY_STORAGE_KEY, JSON.stringify(parsedV3));
        }
      }
    } catch {
      // ignore
    }
  }

  /** Helper used strictly by tests to verify zero plaintext leakage. */
  public getVolatileSecretsForRedaction(): string[] {
    return this.sessionPassword ? [this.sessionPassword] : [];
  }
}
