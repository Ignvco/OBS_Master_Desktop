/**
 * OBS MASTER V5.0 — Transactional Recovery & Backup Engine (Fase 02).
 * Portable release backups. No tokens, credentials, or OBS WebSocket passwords.
 * Non-destructive retention (never deletes backups automatically).
 * Multi-file restores execute via staged validation + write-ahead transaction journal +
 * automatic rollback from safety backup on failure or startup crash recovery.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { validStudioPreset, MAX_STUDIO_PRESETS } from '../utils/studioPresets.ts';
import {
  PersistenceError,
  atomicWriteFile,
  cleanupOrphanTemps,
  syncDirectory,
  type StorageFaultHooks,
} from './atomicStorage.ts';
import {
  STATION_SCHEMA_VERSION,
  computePayloadChecksum,
  neutralizeLiveBroadcastFlags,
  stripSecrets,
  validateAndMigrateStation,
  type StationDocument,
} from './persistenceSchema.ts';

export const BACKUP_LIMIT_BYTES = 512 * 1024 * 1024;
export const MAX_BACKUPS = 5; // Exported legacy reference; automatic deletion is disabled in V5.0.
const BACKUP_ID = /^\d{13}-[0-9a-f]{8}$/;
const ROOT_FILES = ['station.json', 'library.json', 'studio-presets.json'];
const MEDIA_FOLDERS = ['media', 'assets'];
export const RESTORE_JOURNAL_FILE = '.restore-journal.json';

type BackupFile = { path: string; size: number; sha256: string };
export type BackupManifest = {
  id: string;
  createdAt: string;
  format: 1;
  schemaVersion?: number;
  files: BackupFile[];
  totalBytes: number;
  missingMediaRefs?: string[];
};

export type BackupStatus = 'COMPLETE' | 'INCOMPLETE' | 'INVALID' | 'INCOMPATIBLE';

export interface BackupInspection {
  id: string;
  status: BackupStatus;
  reason?: string;
  createdAt?: string;
  totalBytes?: number;
  fileCount?: number;
  schemaVersion?: number;
  missingMediaRefs?: string[];
  manifest?: BackupManifest;
}

export interface RestoreJournal {
  txId: string;
  status: 'COMMITTING';
  backupId: string;
  safetyBackupId: string;
  startedAt: string;
  files: { path: string; stagedSha256: string }[];
}

export interface RestoreFaultHooks extends StorageFaultHooks {
  afterSafetyBackup?: (safetyId: string) => void | Promise<void>;
  afterJournalWrite?: (journalPath: string, journal: RestoreJournal) => void | Promise<void>;
  beforeCommitFile?: (relPath: string, index: number) => void | Promise<void>;
  afterCommitFile?: (relPath: string, index: number) => void | Promise<void>;
}

function safePath(root: string, target: string) {
  const absRoot = resolve(root);
  const absTarget = resolve(absRoot, target);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + sep)) {
    throw new Error('Ruta no permitida');
  }
  return absTarget;
}

function isSafeId(id: string): boolean {
  return BACKUP_ID.test(id);
}

async function digest(file: string): Promise<string> {
  return new Promise((done, fail) => {
    const h = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('data', (chunk: string | Buffer) => {
      h.update(chunk);
    });
    stream.on('error', fail);
    stream.on('end', () => done(h.digest('hex')));
  });
}

async function copyFileDurable(src: string, dest: string, mode = 0o600): Promise<void> {
  await mkdir(dirname(dest), { recursive: true });
  const bytes = await readFile(src);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dest, 'w', mode);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
      if (bytesWritten < 1) throw new Error('Escritura incompleta durante copia de respaldo');
      offset += bytesWritten;
    }
    await handle.sync();
  } finally {
    if (handle) await handle.close().catch(() => undefined);
  }
}

async function discover(dataDir: string): Promise<string[]> {
  const found: string[] = [];
  for (const f of ROOT_FILES) {
    try {
      const info = await lstat(join(dataDir, f));
      if (info.isFile()) found.push(f);
    } catch (err: any) {
      if (err.code !== 'ENOENT') throw err;
    }
  }
  for (const folder of MEDIA_FOLDERS) {
    const root = join(dataDir, folder);
    let items: string[];
    try {
      items = await readdir(root);
    } catch (err: any) {
      if (err.code === 'ENOENT') continue;
      throw err;
    }
    for (const item of items.sort()) {
      // Flat regular files only; ignore symlinks, nested dirs, and orphan temp files.
      if (item.endsWith('.partial') || item.startsWith('.')) continue;
      const rel = `${folder}/${item}`;
      const info = await lstat(safePath(dataDir, rel));
      if (info.isFile()) found.push(rel);
    }
  }
  return found;
}

function findMissingMediaRefs(libraryObj: unknown, presentPaths: Set<string>): string[] {
  if (!libraryObj || typeof libraryObj !== 'object' || Array.isArray(libraryObj)) return [];
  const assets = (libraryObj as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) return [];
  const missing: string[] = [];
  for (const asset of assets) {
    if (!asset || typeof asset !== 'object') continue;
    const url = (asset as { url?: unknown }).url;
    if (typeof url === 'string' && url.startsWith('/api/station/media/')) {
      const filename = url.slice('/api/station/media/'.length);
      const rel = `media/${filename}`;
      if (!presentPaths.has(rel)) missing.push(rel);
    }
  }
  return missing;
}

function validManifest(value: unknown): value is BackupManifest {
  const v = value as BackupManifest;
  return (
    !!v &&
    v.format === 1 &&
    typeof v.id === 'string' &&
    isSafeId(v.id) &&
    Array.isArray(v.files) &&
    Number.isFinite(v.totalBytes) &&
    v.totalBytes >= 0 &&
    new Set(v.files.map(f => f?.path)).size === v.files.length &&
    v.files.reduce((sum, f) => sum + (Number.isInteger(f?.size) ? f.size : 0), 0) === v.totalBytes &&
    v.files.every(
      f =>
        f &&
        typeof f.path === 'string' &&
        (ROOT_FILES.includes(f.path) || MEDIA_FOLDERS.some(d => f.path.startsWith(d + '/'))) &&
        !f.path.includes('..') &&
        !f.path.includes('\\') &&
        f.path.split('/').length <= 2 &&
        Number.isInteger(f.size) &&
        f.size >= 0 &&
        /^[a-f0-9]{64}$/.test(f.sha256),
    )
  );
}

async function verifyBackupContents(source: string, manifest: BackupManifest): Promise<void> {
  for (const file of manifest.files) {
    const saved = safePath(source, file.path);
    const info = await lstat(saved);
    if (!info.isFile() || info.size !== file.size || (await digest(saved)) !== file.sha256) {
      throw new Error(`Respaldo alterado o incompleto: ${basename(file.path)}`);
    }
    if (ROOT_FILES.includes(file.path)) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(saved, 'utf8'));
      } catch {
        throw new Error(`Los metadatos del respaldo no son JSON válido: ${file.path}`);
      }
      if (file.path === 'studio-presets.json') {
        if (!Array.isArray(parsed) || parsed.length > MAX_STUDIO_PRESETS || !parsed.every(validStudioPreset)) {
          throw new Error(`Los metadatos del respaldo no son JSON válido: ${file.path}`);
        }
      } else if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Los metadatos del respaldo no son JSON válido: ${file.path}`);
      } else if (file.path === 'station.json') {
        try {
          validateAndMigrateStation(parsed);
        } catch (err) {
          if (err instanceof PersistenceError && err.code === 'SCHEMA_UNSUPPORTED') throw err;
          throw new Error(`Los metadatos del respaldo no son JSON válido: ${file.path}`);
        }
      }
    }
  }
}

/**
 * Classifies every directory in backups/ into COMPLETE, INCOMPLETE, INVALID, or INCOMPATIBLE.
 */
export async function inspectBackups(dataDir: string): Promise<BackupInspection[]> {
  const root = join(resolve(dataDir), 'backups');
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (e: any) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  const results: BackupInspection[] = [];
  for (const entry of entries.sort().reverse()) {
    const entryPath = join(root, entry);
    let entryStat;
    try {
      entryStat = await lstat(entryPath);
    } catch {
      continue;
    }
    if (!entryStat.isDirectory()) continue;
    if (entry.startsWith('.creating-') || entry.startsWith('.restore-stage-')) {
      results.push({ id: entry, status: 'INCOMPLETE', reason: 'Operación temporal interrumpida' });
      continue;
    }
    if (!isSafeId(entry)) {
      results.push({ id: entry, status: 'INVALID', reason: 'Identificador de respaldo fuera de formato' });
      continue;
    }
    const manifestPath = join(entryPath, 'manifest.json');
    let rawText: string;
    try {
      rawText = await readFile(manifestPath, 'utf8');
    } catch (e: any) {
      results.push({
        id: entry,
        status: e?.code === 'ENOENT' ? 'INCOMPLETE' : 'INVALID',
        reason: e?.code === 'ENOENT' ? 'Falta manifest.json' : 'No se pudo leer manifest.json',
      });
      continue;
    }
    let parsed: any;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      results.push({ id: entry, status: 'INVALID', reason: 'manifest.json corrupto o truncado' });
      continue;
    }
    if (parsed && typeof parsed.format === 'number' && parsed.format > 1) {
      results.push({
        id: entry,
        status: 'INCOMPATIBLE',
        reason: `Formato de respaldo no soportado (${parsed.format})`,
      });
      continue;
    }
    if (parsed && typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > STATION_SCHEMA_VERSION) {
      results.push({
        id: entry,
        status: 'INCOMPATIBLE',
        schemaVersion: parsed.schemaVersion,
        reason: `Versión de esquema no soportada (${parsed.schemaVersion})`,
      });
      continue;
    }
    if (!validManifest(parsed) || parsed.id !== entry) {
      results.push({ id: entry, status: 'INVALID', reason: 'Estructura de manifest.json inválida' });
      continue;
    }
    try {
      await verifyBackupContents(entryPath, parsed);
      results.push({
        id: entry,
        status: 'COMPLETE',
        createdAt: parsed.createdAt,
        totalBytes: parsed.totalBytes,
        fileCount: parsed.files.length,
        schemaVersion: parsed.schemaVersion ?? 1,
        missingMediaRefs: parsed.missingMediaRefs ?? [],
        manifest: parsed,
      });
    } catch (err: any) {
      const status: BackupStatus =
        err instanceof PersistenceError && err.code === 'SCHEMA_UNSUPPORTED'
          ? 'INCOMPATIBLE'
          : err?.code === 'ENOENT'
            ? 'INCOMPLETE'
            : 'INVALID';
      results.push({
        id: entry,
        status,
        createdAt: parsed.createdAt,
        totalBytes: parsed.totalBytes,
        fileCount: parsed.files.length,
        reason: err?.message || 'Error verificando integridad del respaldo',
      });
    }
  }
  return results;
}

export async function listBackups(dataDir: string): Promise<BackupManifest[]> {
  const inspections = await inspectBackups(dataDir);
  return inspections
    .filter((i): i is BackupInspection & { manifest: BackupManifest } => i.status === 'COMPLETE' && Boolean(i.manifest))
    .map(i => i.manifest)
    .sort((a, b) => b.id.localeCompare(a.id));
}

export async function createBackup(
  dataDir: string,
  _preserveId = '',
  hooks?: StorageFaultHooks,
): Promise<BackupManifest> {
  const root = resolve(dataDir);
  const backupsDir = join(root, 'backups');
  await mkdir(backupsDir, { recursive: true });
  const files = await discover(root);
  let bytes = 0;
  for (const filename of files) {
    bytes += (await stat(safePath(root, filename))).size;
    if (bytes > BACKUP_LIMIT_BYTES) {
      throw new Error('Los recursos superan 512 MB. Exporta tus videos grandes por separado antes del respaldo.');
    }
  }
  const id = `${Date.now()}-${randomBytes(4).toString('hex')}`;
  const staging = join(backupsDir, `.creating-${id}-${randomBytes(3).toString('hex')}`);
  const target = join(backupsDir, id);
  await mkdir(staging, { mode: 0o700 });
  try {
    const backed: BackupFile[] = [];
    const present = new Set(files);
    let missingMediaRefs: string[] = [];
    for (const filename of files) {
      const srcPath = safePath(root, filename);
      const destination = safePath(staging, filename);
      if (filename === 'library.json') {
        try {
          const libObj = JSON.parse(await readFile(srcPath, 'utf8'));
          missingMediaRefs = findMissingMediaRefs(libObj, present);
        } catch {
          /* preserve raw file if inspecting fails */
        }
      }
      await copyFileDurable(srcPath, destination, 0o600);
      const info = await stat(destination);
      backed.push({ path: filename, size: info.size, sha256: await digest(destination) });
    }
    const manifest: BackupManifest = {
      id,
      createdAt: new Date().toISOString(),
      format: 1,
      schemaVersion: STATION_SCHEMA_VERSION,
      files: backed,
      totalBytes: backed.reduce((sum, f) => sum + f.size, 0),
      ...(missingMediaRefs.length ? { missingMediaRefs } : {}),
    };
    await atomicWriteFile(join(staging, 'manifest.json'), JSON.stringify(stripSecrets(manifest), null, 2), {
      mode: 0o600,
      hooks,
    });
    await rename(staging, target);
    await syncDirectory(backupsDir);
    // V5.0 policy: NEVER automatically delete older backups.
    return manifest;
  } catch (err) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

function prepareRestoredStationBytes(rawJson: string): Buffer {
  const parsed = JSON.parse(rawJson) as StationDocument;
  const neutralized = neutralizeLiveBroadcastFlags(parsed);
  if (neutralized._persistence && typeof neutralized._persistence === 'object') {
    // Rotate storage epoch on every restore so SSE clients reconcile cleanly across revision resets (REV-02-03).
    neutralized._persistence.epoch = randomUUID();
    neutralized._persistence.checksum = computePayloadChecksum(neutralized);
  }
  return Buffer.from(JSON.stringify(neutralized), 'utf8');
}

async function rollbackFromSafetyBackup(
  root: string,
  safetyBackupId: string,
  touchedPaths: string[],
): Promise<{ verified: boolean; restoredFromSafety: string[] }> {
  const safetyDir = join(root, 'backups', safetyBackupId);
  const manifest = JSON.parse(await readFile(join(safetyDir, 'manifest.json'), 'utf8')) as BackupManifest;
  if (!validManifest(manifest) || manifest.id !== safetyBackupId) {
    throw new PersistenceError('RESTORE_ROLLBACK', 'El respaldo de seguridad para rollback es inválido.', 500);
  }
  const safetySet = new Set(manifest.files.map(f => f.path));
  const restoredFromSafety: string[] = [];

  for (const file of manifest.files) {
    const src = safePath(safetyDir, file.path);
    const dest = safePath(root, file.path);
    const bytes = await readFile(src);
    await atomicWriteFile(dest, bytes, { mode: 0o600, tag: 'rollback-tmp' });
    const actualHash = await digest(dest);
    if (actualHash !== file.sha256) {
      throw new PersistenceError(
        'RESTORE_ROLLBACK',
        `Fallo de verificación tras rollback de ${file.path}.`,
        500,
      );
    }
    restoredFromSafety.push(file.path);
  }

  // Remove any file created solely by the failed restore that did not exist in the safety snapshot.
  for (const rel of touchedPaths) {
    if (!safetySet.has(rel)) {
      await rm(safePath(root, rel), { force: true }).catch(() => undefined);
    }
  }
  return { verified: true, restoredFromSafety };
}

/**
 * 9-step Transactional Restore Engine:
 * VALIDATE MANIFEST -> VALIDATE ALL ASSETS -> CREATE SAFETY BACKUP -> PREPARE STAGING ->
 * VALIDATE STAGING -> WRITE JOURNAL -> COMMIT (atomic per file) -> VERIFY -> COMPLETE.
 * On any commit/verification error: automatic rollback from safetyBackup + consistency check.
 */
export async function restoreBackup(
  dataDir: string,
  id: string,
  hooks?: RestoreFaultHooks,
): Promise<{ restored: string[]; safetyBackup: string; transactionId: string }> {
  if (!isSafeId(id)) throw new Error('Identificador de respaldo inválido');
  const root = resolve(dataDir);
  const source = join(root, 'backups', id);

  // 1 & 2. Validate manifest
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8'));
  } catch {
    throw new Error('El manifiesto del respaldo es inválido');
  }
  if (!validManifest(manifest) || manifest.id !== id) {
    throw new Error('El manifiesto del respaldo es inválido');
  }

  // 3. Validate ALL backup assets before touching runtime files
  await verifyBackupContents(source, manifest);

  // 4. Create verified non-destructive safety backup
  const safety = await createBackup(root, id);
  if (hooks?.afterSafetyBackup) await hooks.afterSafetyBackup(safety.id);

  // 5. Prepare isolated staging directory
  const txId = randomUUID();
  const stageDir = join(root, 'backups', `.restore-stage-${txId}`);
  const journalPath = join(root, RESTORE_JOURNAL_FILE);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  const ordered = [...manifest.files].sort(
    (a, b) => Number(ROOT_FILES.includes(a.path)) - Number(ROOT_FILES.includes(b.path)),
  );
  const stagedEntries: { path: string; stagedSha256: string }[] = [];

  try {
    for (const file of ordered) {
      const srcPath = safePath(source, file.path);
      const stagedPath = safePath(stageDir, file.path);
      await mkdir(dirname(stagedPath), { recursive: true });
      if (file.path === 'station.json') {
        const prepared = prepareRestoredStationBytes(await readFile(srcPath, 'utf8'));
        await atomicWriteFile(stagedPath, prepared, { mode: 0o600, tag: 'stage' });
      } else {
        await copyFileDurable(srcPath, stagedPath, 0o600);
      }
      stagedEntries.push({ path: file.path, stagedSha256: await digest(stagedPath) });
    }

    // 6. Validate staging completeness & integrity
    for (const entry of stagedEntries) {
      const stagedPath = safePath(stageDir, entry.path);
      const actual = await digest(stagedPath);
      if (actual !== entry.stagedSha256) {
        throw new Error(`Error de validación en staging para ${entry.path}`);
      }
    }

    // 7. Write transaction journal durably BEFORE mutating any live file
    const journal: RestoreJournal = {
      txId,
      status: 'COMMITTING',
      backupId: id,
      safetyBackupId: safety.id,
      startedAt: new Date().toISOString(),
      files: stagedEntries,
    };
    await atomicWriteFile(journalPath, JSON.stringify(journal, null, 2), { mode: 0o600, tag: 'journal' });
    if (hooks?.afterJournalWrite) await hooks.afterJournalWrite(journalPath, journal);

    // 8. Commit staged files atomically; rollback cleanly on ANY error
    const committed: string[] = [];
    try {
      for (let i = 0; i < stagedEntries.length; i += 1) {
        const entry = stagedEntries[i];
        if (hooks?.beforeCommitFile) await hooks.beforeCommitFile(entry.path, i);
        const stagedBytes = await readFile(safePath(stageDir, entry.path));
        const dest = safePath(root, entry.path);
        await atomicWriteFile(dest, stagedBytes, { mode: 0o600, hooks, tag: 'restore-tmp' });
        committed.push(entry.path);
        if (hooks?.afterCommitFile) await hooks.afterCommitFile(entry.path, i);
      }

      // 9. Post-commit consistency verification
      for (const entry of stagedEntries) {
        const actual = await digest(safePath(root, entry.path));
        if (actual !== entry.stagedSha256) {
          throw new Error(`Verificación post-commit fallida para ${entry.path}`);
        }
      }
    } catch (commitErr) {
      // Automatic rollback from verified safety backup -> zero mixed generations!
      await rollbackFromSafetyBackup(root, safety.id, committed);
      await rm(journalPath, { force: true }).catch(() => undefined);
      const causeMsg = commitErr instanceof Error ? commitErr.message : String(commitErr);
      throw new PersistenceError(
        'RESTORE_ROLLBACK',
        `La restauración falló y se revirtió completamente al punto de seguridad (${safety.id}): ${causeMsg}`,
        422,
        { safetyBackup: safety.id, rolledBack: true, cause: causeMsg },
      );
    }

    // Complete: clear journal & staging
    await rm(journalPath, { force: true }).catch(() => undefined);
    await syncDirectory(root);
    return { restored: manifest.files.map(f => f.path), safetyBackup: safety.id, transactionId: txId };
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface RecoveryStartupResult {
  recovered: boolean;
  blocked: boolean;
  action:
    | 'none'
    | 'rolled_back'
    | 'locked_corrupt_journal'
    | 'locked_missing_safety_backup'
    | 'locked_rollback_failed'
    | 'locked_journal_delete_failed';
  reason?: string;
  txId?: string;
  safetyBackupId?: string;
  cleanedTemps: string[];
}

/**
 * Startup transaction recovery (REV-02-01 hardened):
 * - NEVER silently deletes a corrupt, truncated, or unrecoverable .restore-journal.json.
 * - If consistency cannot be proved via verified safety backup rollback, preserves all files,
 *   returns blocked=true so the engine enters DEGRADED/RECOVERY_LOCKED mode, blocks mutations,
 *   and refuses to serve a potentially mixed generation.
 */
export async function recoverPendingTransactions(
  dataDir: string,
  hooks?: { beforeDeleteJournal?: (journalPath: string) => void | Promise<void> },
): Promise<RecoveryStartupResult> {
  const root = resolve(dataDir);
  const journalPath = join(root, RESTORE_JOURNAL_FILE);

  let raw: string;
  try {
    raw = await readFile(journalPath, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      const cleanedTemps = await cleanupOrphanTemps(root);
      return { recovered: false, blocked: false, action: 'none', cleanedTemps };
    }
    return {
      recovered: false,
      blocked: true,
      action: 'locked_corrupt_journal',
      reason: `No se pudo leer ${RESTORE_JOURNAL_FILE}: ${err?.message || err}`,
      cleanedTemps: [],
    };
  }

  let journal: RestoreJournal | null = null;
  try {
    journal = JSON.parse(raw) as RestoreJournal;
  } catch {
    return {
      recovered: false,
      blocked: true,
      action: 'locked_corrupt_journal',
      reason: 'Journal de restauración corrupto o truncado; se preserva evidencia y se bloquean mutaciones hasta restauración manual verificada.',
      cleanedTemps: [],
    };
  }

  if (
    !journal ||
    typeof journal !== 'object' ||
    journal.status !== 'COMMITTING' ||
    typeof journal.txId !== 'string' ||
    !isSafeId(journal.safetyBackupId)
  ) {
    return {
      recovered: false,
      blocked: true,
      action: 'locked_corrupt_journal',
      reason: 'Journal de restauración con estructura o referencias inválidas; se bloquea el almacenamiento por seguridad.',
      txId: typeof journal?.txId === 'string' ? journal.txId : undefined,
      cleanedTemps: [],
    };
  }

  const safetyManifestPath = join(root, 'backups', journal.safetyBackupId, 'manifest.json');
  try {
    await stat(safetyManifestPath);
  } catch {
    return {
      recovered: false,
      blocked: true,
      action: 'locked_missing_safety_backup',
      reason: `Respaldo de seguridad (${journal.safetyBackupId}) ausente; no se puede demostrar consistencia.`,
      txId: journal.txId,
      safetyBackupId: journal.safetyBackupId,
      cleanedTemps: [],
    };
  }

  try {
    await rollbackFromSafetyBackup(
      root,
      journal.safetyBackupId,
      Array.isArray(journal.files) ? journal.files.map(f => f.path) : [],
    );
  } catch (err: any) {
    return {
      recovered: false,
      blocked: true,
      action: 'locked_rollback_failed',
      reason: `Fallo durante el rollback desde ${journal.safetyBackupId}: ${err?.message || err}`,
      txId: journal.txId,
      safetyBackupId: journal.safetyBackupId,
      cleanedTemps: [],
    };
  }

  try {
    if (hooks?.beforeDeleteJournal) await hooks.beforeDeleteJournal(journalPath);
    await rm(journalPath, { force: true });
    await syncDirectory(root);
  } catch (err: any) {
    return {
      recovered: false,
      blocked: true,
      action: 'locked_journal_delete_failed',
      reason: `Rollback aplicado pero no se pudo eliminar ${RESTORE_JOURNAL_FILE}: ${err?.message || err}`,
      txId: journal.txId,
      safetyBackupId: journal.safetyBackupId,
      cleanedTemps: [],
    };
  }

  const cleanedTemps = await cleanupOrphanTemps(root);
  return {
    recovered: true,
    blocked: false,
    action: 'rolled_back',
    txId: journal.txId,
    safetyBackupId: journal.safetyBackupId,
    cleanedTemps,
  };
}

export async function inspectRuntime(dataDir: string) {
  const root = resolve(dataDir);
  const results: { id: string; ok: boolean; description: string }[] = [];
  for (const filename of ROOT_FILES) {
    try {
      const content = await readFile(join(root, filename), 'utf8');
      const value = JSON.parse(content);
      if (filename === 'station.json') {
        validateAndMigrateStation(value);
      } else if (filename === 'studio-presets.json') {
        if (!Array.isArray(value) || value.length > MAX_STUDIO_PRESETS || !value.every(validStudioPreset)) {
          throw new Error('Estructura inválida');
        }
      } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Estructura inválida');
      }
      results.push({ id: filename, ok: true, description: 'Archivo JSON legible e íntegro' });
    } catch (e: any) {
      results.push({
        id: filename,
        ok: e?.code === 'ENOENT',
        description:
          e?.code === 'ENOENT'
            ? 'Aún no se ha creado'
            : e instanceof PersistenceError
              ? e.message
              : 'No se pudo leer/analizar el JSON',
      });
    }
  }
  let pendingJournal = false;
  try {
    await stat(join(root, RESTORE_JOURNAL_FILE));
    pendingJournal = true;
  } catch { /* none */ }
  results.push({
    id: 'transaction_journal',
    ok: !pendingJournal,
    description: pendingJournal
      ? 'Existe una transacción de restauración pendiente de recuperación'
      : 'Sin transacciones interrumpidas pendientes',
  });
  try {
    await mkdir(root, { recursive: true });
    const marker = join(root, `.write-test-${randomBytes(4).toString('hex')}`);
    await atomicWriteFile(marker, 'ok', { mode: 0o600 });
    await rm(marker, { force: true });
    results.push({ id: 'writable', ok: true, description: 'AppData permite guardar datos' });
  } catch {
    results.push({ id: 'writable', ok: false, description: 'AppData no permite escritura' });
  }
  return { version: '4.1.0-rc.1', checks: results, timestamp: new Date().toISOString() };
}
