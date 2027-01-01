/**
 * OBS MASTER V5.0 — Atomic & Durable Storage Primitives (Fase 02).
 * Provides unique temp-file staging, fsync before rename, best-effort POSIX directory fsync,
 * Windows transient rename retry, orphan temp cleanup, serialized write queues, and structured errors.
 */
import { randomBytes } from 'node:crypto';
import fs, {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import fsPromises, { mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

export type PersistenceErrorCode =
  | 'ENOSPC'
  | 'PERMISSION_DENIED'
  | 'CORRUPT_DATA'
  | 'SCHEMA_UNSUPPORTED'
  | 'REVISION_CONFLICT'
  | 'RESTORE_ROLLBACK'
  | 'WRITER_LOCKED'
  | 'RECOVERY_LOCKED'
  | 'QUEUE_OVERLOADED'
  | 'MEDIA_IN_USE_PUBLISHED'
  | 'MEDIA_IN_USE'
  | 'MEDIA_DELETE_STATE_UNKNOWN'
  | 'MEDIA_REFERENCE_NOT_FOUND'
  | 'MEDIA_REFERENCE_STATE_UNKNOWN'
  | 'EPISODE_CONFLICT'
  | 'EPISODE_NOT_FOUND'
  | 'PARTIAL_PERSISTENCE'
  | 'IO_ERROR';

export class PersistenceError extends Error {
  readonly code: PersistenceErrorCode;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: PersistenceErrorCode,
    message: string,
    httpStatus = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PersistenceError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

export interface StorageFaultHooks {
  beforeWrite?: (target: string, temp: string) => void | Promise<void>;
  afterTempCreate?: (target: string, temp: string) => void | Promise<void>;
  duringWrite?: (target: string, temp: string, bytesWritten: number) => void | Promise<void>;
  afterWriteBeforeSync?: (target: string, temp: string) => void | Promise<void>;
  afterSyncBeforeClose?: (target: string, temp: string) => void | Promise<void>;
  beforeRename?: (target: string, temp: string) => void | Promise<void>;
  afterRename?: (target: string) => void | Promise<void>;
  beforeDirSync?: (target: string, parentDir: string) => void | Promise<void>;
  afterDirSync?: (target: string, parentDir: string) => void | Promise<void>;
}

/** Tracks in-process active temporary paths (uploads & atomic writes) so auxiliary cleanup calls never remove live files (OM-16B.2). */
const activeTempPaths = new Map<string, number>();

function expandActiveTempKeys(tempPath: string): string[] {
  const abs = resolve(tempPath);
  const keys = [abs];
  try {
    const realParent = fs.realpathSync(dirname(abs));
    const realKey = join(realParent, basename(abs));
    if (realKey !== abs) keys.push(realKey);
  } catch {
    // Parent directory may not exist yet before mkdirSync; resolved path is still tracked.
  }
  return keys;
}

export function registerActiveTempPath(tempPath: string): void {
  for (const key of expandActiveTempKeys(tempPath)) {
    activeTempPaths.set(key, (activeTempPaths.get(key) ?? 0) + 1);
  }
}

export function unregisterActiveTempPath(tempPath: string): void {
  for (const key of expandActiveTempKeys(tempPath)) {
    const next = (activeTempPaths.get(key) ?? 0) - 1;
    if (next <= 0) activeTempPaths.delete(key);
    else activeTempPaths.set(key, next);
  }
}

export function classifyFsError(err: unknown, context: string): PersistenceError {
  if (err instanceof PersistenceError) return err;
  const code = String((err as NodeJS.ErrnoException)?.code ?? '');
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return new PersistenceError(
      'ENOSPC',
      `Espacio insuficiente en disco al guardar ${context}. Libera espacio antes de continuar.`,
      507,
      { fsCode: code },
    );
  }
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return new PersistenceError(
      'PERMISSION_DENIED',
      `Permisos insuficientes o almacenamiento de solo lectura al guardar ${context}.`,
      503,
      { fsCode: code },
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new PersistenceError('IO_ERROR', `Error de persistencia en ${context}: ${msg}`, 500, {
    fsCode: code || undefined,
  });
}

export function uniqueTempPath(targetPath: string, tag = 'tmp'): string {
  const dir = dirname(targetPath);
  const name = basename(targetPath);
  return join(dir, `.${name}.${tag}-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`);
}

export function syncDirectorySync(dirPath: string): void {
  // Windows and some virtual filesystems do not support fsync on directory FDs.
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = openSync(dirPath, 'r');
    fsyncSync(fd);
  } catch {
    // Best-effort POSIX directory metadata sync; EINVAL/EISDIR/EPERM are non-fatal.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export async function syncDirectory(dirPath: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(dirPath, 'r');
    await handle.sync();
  } catch {
    // Best-effort POSIX directory metadata sync.
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}

function renameSyncWithRetry(from: string, to: string, maxAttempts = 4): void {
  let attempt = 0;
  while (true) {
    try {
      renameSync(from, to);
      return;
    } catch (err: any) {
      attempt += 1;
      const transient = process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY');
      if (!transient || attempt >= maxAttempts) throw err;
    }
  }
}

async function renameWithRetry(from: string, to: string, maxAttempts = 5): Promise<void> {
  let attempt = 0;
  while (true) {
    try {
      await rename(from, to);
      return;
    } catch (err: any) {
      attempt += 1;
      const transient = process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EBUSY');
      if (!transient || attempt >= maxAttempts) throw err;
      await new Promise(r => setTimeout(r, 15 * attempt));
    }
  }
}

/**
 * Synchronous durable atomic write:
 * unique wx temp (0600) -> full write -> fsync(fd) -> close -> atomic rename -> best-effort dir fsync.
 */
export function atomicWriteFileSync(
  targetPath: string,
  data: string | Buffer,
  options?: { mode?: number; hooks?: StorageFaultHooks; tag?: string },
): void {
  const absTarget = resolve(targetPath);
  const parent = dirname(absTarget);
  const mode = options?.mode ?? 0o600;
  const hooks = options?.hooks;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const temp = uniqueTempPath(absTarget, options?.tag ?? 'tmp');
  let fd: number | undefined;
  let created = false;
  registerActiveTempPath(temp);
  try {
    mkdirSync(parent, { recursive: true });
    if (hooks?.beforeWrite) hooks.beforeWrite(absTarget, temp);
    fd = openSync(temp, 'wx', mode);
    created = true;
    let offset = 0;
    while (offset < buf.length) {
      const written = writeSync(fd, buf, offset, buf.length - offset);
      if (written < 1) throw new Error('Escritura incompleta en archivo temporal');
      offset += written;
    }
    if (hooks?.afterWriteBeforeSync) hooks.afterWriteBeforeSync(absTarget, temp);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (hooks?.beforeRename) hooks.beforeRename(absTarget, temp);
    renameSyncWithRetry(temp, absTarget);
    created = false;
    syncDirectorySync(parent);
    if (hooks?.afterRename) hooks.afterRename(absTarget);
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (created) {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
    throw classifyFsError(err, basename(absTarget));
  } finally {
    unregisterActiveTempPath(temp);
  }
}

/**
 * Async durable atomic write:
 * unique wx temp (0600) -> full write -> handle.sync() -> close -> atomic rename -> best-effort dir sync.
 */
export async function atomicWriteFile(
  targetPath: string,
  data: string | Buffer,
  options?: { mode?: number; hooks?: StorageFaultHooks; tag?: string },
): Promise<void> {
  const absTarget = resolve(targetPath);
  const parent = dirname(absTarget);
  const mode = options?.mode ?? 0o600;
  const hooks = options?.hooks;
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  const temp = uniqueTempPath(absTarget, options?.tag ?? 'tmp');
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let created = false;
  registerActiveTempPath(temp);
  try {
    await mkdir(parent, { recursive: true });
    if (hooks?.beforeWrite) await hooks.beforeWrite(absTarget, temp);
    handle = await open(temp, 'wx', mode);
    created = true;
    if (hooks?.afterTempCreate) await hooks.afterTempCreate(absTarget, temp);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesWritten } = await handle.write(buf, offset, buf.length - offset);
      if (bytesWritten < 1) throw new Error('Escritura incompleta en archivo temporal');
      offset += bytesWritten;
      if (hooks?.duringWrite) await hooks.duringWrite(absTarget, temp, offset);
    }
    if (hooks?.afterWriteBeforeSync) await hooks.afterWriteBeforeSync(absTarget, temp);
    await handle.sync();
    if (hooks?.afterSyncBeforeClose) await hooks.afterSyncBeforeClose(absTarget, temp);
    await handle.close();
    handle = undefined;
    if (hooks?.beforeRename) await hooks.beforeRename(absTarget, temp);
    await renameWithRetry(temp, absTarget);
    created = false;
    if (hooks?.afterRename) await hooks.afterRename(absTarget);
    if (hooks?.beforeDirSync) await hooks.beforeDirSync(absTarget, parent);
    await syncDirectory(parent);
    if (hooks?.afterDirSync) await hooks.afterDirSync(absTarget, parent);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (created) {
      await unlink(temp).catch(() => undefined);
    }
    throw classifyFsError(err, basename(absTarget));
  } finally {
    unregisterActiveTempPath(temp);
  }
}

/**
 * Bounded in-process async FIFO serializer preventing interleaved mutations and unbounded queues (09A.1).
 */
export class SerializedQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private pendingCount = 0;
  readonly maxDepth: number;

  constructor(maxDepth = 128) {
    this.maxDepth = Math.max(1, maxDepth);
  }

  get depth(): number {
    return this.pendingCount;
  }

  enqueue<T>(task: () => Promise<T> | T): Promise<T> {
    if (this.pendingCount >= this.maxDepth) {
      return Promise.reject(
        new PersistenceError(
          'QUEUE_OVERLOADED',
          `Cola de persistencia saturada (${this.pendingCount}/${this.maxDepth}). Reintenta en unos segundos.`,
          503,
          { depth: this.pendingCount, maxDepth: this.maxDepth },
        ),
      );
    }
    this.pendingCount += 1;
    const run = this.tail.then(
      () => task(),
      () => task(),
    );
    const finalized = run.finally(() => {
      this.pendingCount -= 1;
    });
    this.tail = finalized.catch(() => undefined);
    return finalized;
  }

  /** Waits for all currently queued tasks to settle (used for graceful shutdown draining). */
  async drain(timeoutMs = 5000): Promise<boolean> {
    const settled = this.tail.then(() => true, () => true);
    if (timeoutMs <= 0) return settled;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    try {
      return await Promise.race([settled, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export type OrphanTempDirScope = 'root' | 'media' | 'assets';

const ORPHAN_FILE_PATTERN = /(^.*\.tmp$)|(^.*\.(tmp|restore-tmp)-[0-9]+-[0-9]+-[0-9a-f]+$)|(^.*\.restore-tmp$)|(^.*\.partial$)/;
const UUID_V4_LOWER_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const UPLOAD_PARTIAL_TEMP_PATTERN = new RegExp(
  `^\\.${UUID_V4_LOWER_PATTERN}\\.partial-[1-9][0-9]*-[1-9][0-9]{9,15}$`,
);
const LOGO_ATOMIC_TEMP_PATTERN = new RegExp(
  `^\\.${UUID_V4_LOWER_PATTERN}\\.(png|jpg|webp)\\.logo-tmp-[1-9][0-9]*-[1-9][0-9]{9,15}-[0-9a-f]{8}$`,
);
const ORPHAN_DIR_PATTERN = /^(\.creating-|\.restore-stage-)/;
const WRITER_LOCK_FILENAME = '.writer.lock';
const RESTORE_JOURNAL_FILENAME = '.restore-journal.json';

/**
 * Shared directory-scoped orphan filename classifier used by BOTH `cleanupOrphanTempsSync`
 * and `cleanupOrphanTemps` (OM-16B.2 / H02.3):
 * - Preserves legacy `.tmp`, `.(tmp|restore-tmp)-*`, `.restore-tmp`, and `.partial` rules across root/media/assets.
 * - Matches `uploadMedia` partials (`media/.<uuid>.partial-<pid>-<ms>`) ONLY inside `media/`.
 * - Matches `storeLogo` atomic temps (`assets/.<uuid>.<png|jpg|webp>.logo-tmp-<pid>-<ms>-<8hex>`) ONLY inside `assets/`.
 * - Never matches canonical files, `.media-delete-tx-*`, `.media-delete-staged-*`, backups, quarantine, or decoys.
 */
export function isOrphanTempFilename(scope: OrphanTempDirScope, name: string): boolean {
  if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return false;
  if (ORPHAN_FILE_PATTERN.test(name)) return true;
  if (scope === 'media') return UPLOAD_PARTIAL_TEMP_PATTERN.test(name);
  if (scope === 'assets') return LOGO_ATOMIC_TEMP_PATTERN.test(name);
  return false;
}

function isInsideRealRoot(realRoot: string, candidateRealPath: string): boolean {
  return candidateRealPath === realRoot || candidateRealPath.startsWith(realRoot + sep);
}

function isOwnedWriterLockRecord(rawText: string): boolean {
  try {
    const parsed = JSON.parse(rawText) as { pid?: unknown; instanceId?: unknown };
    return Boolean(
      parsed
      && typeof parsed === 'object'
      && !Array.isArray(parsed)
      && typeof parsed.instanceId === 'string'
      && parsed.instanceId.length > 0
      && Number.isInteger(parsed.pid)
      && parsed.pid === process.pid,
    );
  } catch {
    return false;
  }
}

function canSafelyCleanDataDirSync(root: string): string | null {
  let rootStat: fs.Stats;
  let realRoot: string;
  try {
    rootStat = fs.lstatSync(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    realRoot = fs.realpathSync(root);
  } catch {
    return null;
  }

  // Respect pending / locked recovery state: never sweep while .restore-journal.json is present or unverifiable.
  const journalPath = join(root, RESTORE_JOURNAL_FILENAME);
  try {
    fs.lstatSync(journalPath);
    return null;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return null;
  }

  // Cross-process single-writer ownership check: if .writer.lock exists, only the owning process may clean.
  const lockPath = join(root, WRITER_LOCK_FILENAME);
  try {
    const lockStat = fs.lstatSync(lockPath);
    if (!lockStat.isFile() || lockStat.isSymbolicLink()) return null;
    const raw = fs.readFileSync(lockPath, 'utf8');
    if (!isOwnedWriterLockRecord(raw)) return null;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return null;
  }

  return realRoot;
}

async function canSafelyCleanDataDir(root: string): Promise<string | null> {
  let realRoot: string;
  try {
    const rootStat = await fsPromises.lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    realRoot = await fsPromises.realpath(root);
  } catch {
    return null;
  }

  const journalPath = join(root, RESTORE_JOURNAL_FILENAME);
  try {
    await fsPromises.lstat(journalPath);
    return null;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return null;
  }

  const lockPath = join(root, WRITER_LOCK_FILENAME);
  try {
    const lockStat = await fsPromises.lstat(lockPath);
    if (!lockStat.isFile() || lockStat.isSymbolicLink()) return null;
    const raw = await fsPromises.readFile(lockPath, 'utf8');
    if (!isOwnedWriterLockRecord(raw)) return null;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return null;
  }

  return realRoot;
}

function resolveSafeSubdirSync(realRoot: string, dirPath: string): string | null {
  try {
    const st = fs.lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    const realDir = fs.realpathSync(dirPath);
    return isInsideRealRoot(realRoot, realDir) ? realDir : null;
  } catch {
    return null;
  }
}

async function resolveSafeSubdir(realRoot: string, dirPath: string): Promise<string | null> {
  try {
    const st = await fsPromises.lstat(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    const realDir = await fsPromises.realpath(dirPath);
    return isInsideRealRoot(realRoot, realDir) ? realDir : null;
  } catch {
    return null;
  }
}

function isProtectedActiveTemp(full: string, safeDir: string, item: string): boolean {
  return activeTempPaths.has(resolve(full)) || activeTempPaths.has(join(safeDir, item));
}

/**
 * Removes abandoned temporary files/staging folders left by interrupted crashes.
 * Never follows symlinks, never escapes `dataDir`, never touches active in-process uploads/writes,
 * respects `.writer.lock` ownership and `.restore-journal.json` recovery lockouts,
 * and never reports a file as removed when unlinking fails or the file vanished concurrently.
 */
export function cleanupOrphanTempsSync(dataDir: string): string[] {
  const removed: string[] = [];
  const root = resolve(dataDir);
  const realRoot = canSafelyCleanDataDirSync(root);
  if (!realRoot) return removed;

  const sweepFiles = (scope: OrphanTempDirScope, dir: string) => {
    const safeDir = dir === root ? realRoot : resolveSafeSubdirSync(realRoot, dir);
    if (!safeDir) return;
    let items: string[];
    try { items = fs.readdirSync(safeDir); } catch { return; }
    for (const item of items) {
      if (!isOrphanTempFilename(scope, item)) continue;
      const full = join(dir, item);
      if (isProtectedActiveTemp(full, safeDir, item)) continue;
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        fs.unlinkSync(full);
        removed.push(full);
      } catch {
        // Ignore ENOENT (vanished between inspection & unlink) and EACCES/EPERM/EROFS without claiming removal.
      }
    }
  };
  sweepFiles('root', root);
  sweepFiles('media', join(root, 'media'));
  sweepFiles('assets', join(root, 'assets'));

  const backupsDir = join(root, 'backups');
  const safeBackupsDir = resolveSafeSubdirSync(realRoot, backupsDir);
  if (safeBackupsDir) {
    try {
      for (const item of fs.readdirSync(safeBackupsDir)) {
        if (!ORPHAN_DIR_PATTERN.test(item)) continue;
        const full = join(backupsDir, item);
        try {
          const st = fs.lstatSync(full);
          if (!st.isDirectory() || st.isSymbolicLink()) continue;
          const realCandidate = fs.realpathSync(full);
          if (!isInsideRealRoot(safeBackupsDir, realCandidate) || realCandidate === safeBackupsDir) continue;
          fs.rmSync(full, { recursive: true, force: false });
          removed.push(full);
        } catch {
          // Ignore disappeared/busy/permission errors without claiming removal.
        }
      }
    } catch { /* backups dir may not be readable */ }
  }
  return removed;
}

export async function cleanupOrphanTemps(dataDir: string): Promise<string[]> {
  const removed: string[] = [];
  const root = resolve(dataDir);
  const realRoot = await canSafelyCleanDataDir(root);
  if (!realRoot) return removed;

  const sweepFiles = async (scope: OrphanTempDirScope, dir: string) => {
    const safeDir = dir === root ? realRoot : await resolveSafeSubdir(realRoot, dir);
    if (!safeDir) return;
    let items: string[];
    try { items = await fsPromises.readdir(safeDir); } catch { return; }
    for (const item of items) {
      if (!isOrphanTempFilename(scope, item)) continue;
      const full = join(dir, item);
      if (isProtectedActiveTemp(full, safeDir, item)) continue;
      try {
        const st = await fsPromises.lstat(full);
        if (!st.isFile() || st.isSymbolicLink()) continue;
        await fsPromises.unlink(full);
        removed.push(full);
      } catch {
        // Ignore ENOENT (vanished between inspection & unlink) and EACCES/EPERM/EROFS without claiming removal.
      }
    }
  };
  await sweepFiles('root', root);
  await sweepFiles('media', join(root, 'media'));
  await sweepFiles('assets', join(root, 'assets'));

  const backupsDir = join(root, 'backups');
  const safeBackupsDir = await resolveSafeSubdir(realRoot, backupsDir);
  if (safeBackupsDir) {
    try {
      for (const item of await fsPromises.readdir(safeBackupsDir)) {
        if (!ORPHAN_DIR_PATTERN.test(item)) continue;
        const full = join(backupsDir, item);
        try {
          const st = await fsPromises.lstat(full);
          if (!st.isDirectory() || st.isSymbolicLink()) continue;
          const realCandidate = await fsPromises.realpath(full);
          if (!isInsideRealRoot(safeBackupsDir, realCandidate) || realCandidate === safeBackupsDir) continue;
          await fsPromises.rm(full, { recursive: true, force: false });
          removed.push(full);
        } catch {
          // Ignore disappeared/busy/permission errors without claiming removal.
        }
      }
    } catch { /* backups dir may not be readable */ }
  }
  return removed;
}
