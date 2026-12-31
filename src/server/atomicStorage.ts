/**
 * OBS MASTER V5.0 — Atomic & Durable Storage Primitives (Fase 02).
 * Provides unique temp-file staging, fsync before rename, best-effort POSIX directory fsync,
 * Windows transient rename retry, orphan temp cleanup, serialized write queues, and structured errors.
 */
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { mkdir, open, readdir, rename, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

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

const ORPHAN_FILE_PATTERN = /(^.*\.tmp$)|(^.*\.(tmp|restore-tmp)-[0-9]+-[0-9]+-[0-9a-f]+$)|(^.*\.restore-tmp$)|(^.*\.partial$)/;
const ORPHAN_DIR_PATTERN = /^(\.creating-|\.restore-stage-)/;

/**
 * Removes abandoned temporary files/staging folders left by interrupted crashes.
 * Never touches canonical data files, completed backups, or quarantine files.
 */
export function cleanupOrphanTempsSync(dataDir: string): string[] {
  const removed: string[] = [];
  const root = resolve(dataDir);
  const sweepFiles = (dir: string) => {
    let items: string[];
    try { items = readdirSync(dir); } catch { return; }
    for (const item of items) {
      if (!ORPHAN_FILE_PATTERN.test(item)) continue;
      const full = join(dir, item);
      try {
        rmSync(full, { force: true });
        removed.push(full);
      } catch { /* ignore busy/permission */ }
    }
  };
  sweepFiles(root);
  sweepFiles(join(root, 'media'));
  sweepFiles(join(root, 'assets'));

  const backupsDir = join(root, 'backups');
  try {
    for (const item of readdirSync(backupsDir)) {
      if (!ORPHAN_DIR_PATTERN.test(item)) continue;
      const full = join(backupsDir, item);
      try {
        rmSync(full, { recursive: true, force: true });
        removed.push(full);
      } catch { /* ignore */ }
    }
  } catch { /* backups dir may not exist yet */ }
  return removed;
}

export async function cleanupOrphanTemps(dataDir: string): Promise<string[]> {
  const removed: string[] = [];
  const root = resolve(dataDir);
  const sweepFiles = async (dir: string) => {
    let items: string[];
    try { items = await readdir(dir); } catch { return; }
    for (const item of items) {
      if (!ORPHAN_FILE_PATTERN.test(item)) continue;
      const full = join(dir, item);
      try {
        await rm(full, { force: true });
        removed.push(full);
      } catch { /* ignore */ }
    }
  };
  await sweepFiles(root);
  await sweepFiles(join(root, 'media'));
  await sweepFiles(join(root, 'assets'));

  const backupsDir = join(root, 'backups');
  try {
    for (const item of await readdir(backupsDir)) {
      if (!ORPHAN_DIR_PATTERN.test(item)) continue;
      const full = join(backupsDir, item);
      try {
        await rm(full, { recursive: true, force: true });
        removed.push(full);
      } catch { /* ignore */ }
    }
  } catch { /* backups dir may not exist yet */ }
  return removed;
}
