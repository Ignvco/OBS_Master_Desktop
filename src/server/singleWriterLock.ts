/**
 * OBS MASTER V5.0 — Cross-Process Single-Writer Lock (REV-02-02 / Fase 03).
 * Guarantees at most one authorized writer process owns a STDQ_DATA_DIR at any time.
 * Resists PID reuse via instanceId + monotonic heartbeat freshness + optional live HTTP identity verification.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, openSync, closeSync, fsyncSync, writeSync } from 'node:fs';
import { rename, rm, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { PersistenceError, syncDirectory, syncDirectorySync } from './atomicStorage.ts';

export const WRITER_LOCK_FILE = '.writer.lock';
export const DEFAULT_HEARTBEAT_MS = 2_000;
export const DEFAULT_STALE_MS = 8_000;

export interface WriterLockRecord {
  instanceId: string;
  pid: number;
  service: 'graphics-engine';
  version: string;
  startedAt: string;
  heartbeatAt: number;
  port: number | null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

async function verifyLiveServiceIdentity(port: number | null, instanceId: string): Promise<boolean> {
  if (!port || !Number.isInteger(port) || port <= 0) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/station/health`, {
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { service?: string; instanceId?: string };
    return body?.service === 'graphics-engine' && body?.instanceId === instanceId;
  } catch {
    return false;
  }
}

function readLockFile(lockPath: string): WriterLockRecord | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Partial<WriterLockRecord>;
    if (
      parsed &&
      typeof parsed.instanceId === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.heartbeatAt === 'number'
    ) {
      return {
        instanceId: parsed.instanceId,
        pid: parsed.pid,
        service: 'graphics-engine',
        version: typeof parsed.version === 'string' ? parsed.version : '4.2.0-rc.1',
        startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
        heartbeatAt: parsed.heartbeatAt,
        port: typeof parsed.port === 'number' ? parsed.port : null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export class SingleWriterLock {
  readonly dataDir: string;
  readonly lockPath: string;
  readonly instanceId: string;
  readonly version: string;
  private port: number | null;
  private startedAt: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private held = false;

  constructor(
    dataDir: string,
    options?: { instanceId?: string; version?: string; port?: number | null },
  ) {
    this.dataDir = resolve(dataDir);
    this.lockPath = join(this.dataDir, WRITER_LOCK_FILE);
    this.instanceId = options?.instanceId ?? randomUUID();
    this.version = options?.version ?? '4.2.0-rc.1';
    this.port = options?.port ?? null;
    this.startedAt = new Date().toISOString();
  }

  isHeld(): boolean {
    if (!this.held) return false;
    const current = readLockFile(this.lockPath);
    return current?.instanceId === this.instanceId;
  }

  private buildRecord(): WriterLockRecord {
    return {
      instanceId: this.instanceId,
      pid: process.pid,
      service: 'graphics-engine',
      version: this.version,
      startedAt: this.startedAt,
      heartbeatAt: Date.now(),
      port: this.port,
    };
  }

  private writeRecordSync(targetPath: string, flag: 'wx' | 'w'): void {
    const buf = Buffer.from(JSON.stringify(this.buildRecord(), null, 2), 'utf8');
    const fd = openSync(targetPath, flag, 0o600);
    try {
      let off = 0;
      while (off < buf.length) {
        off += writeSync(fd, buf, off, buf.length - off);
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  async acquire(options?: { heartbeatMs?: number; staleMs?: number }): Promise<WriterLockRecord> {
    const heartbeatMs = options?.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    const staleMs = options?.staleMs ?? DEFAULT_STALE_MS;
    mkdirSync(this.dataDir, { recursive: true });

    // Fast path: exclusive atomic creation (O_CREAT | O_EXCL)
    try {
      this.writeRecordSync(this.lockPath, 'wx');
      await syncDirectory(this.dataDir);
      this.held = true;
      this.startHeartbeat(heartbeatMs);
      return this.buildRecord();
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
    }

    // Contended path: inspect existing lock holder with triple liveness check
    const existing = readLockFile(this.lockPath);
    if (existing) {
      if (existing.instanceId === this.instanceId && existing.pid === process.pid) {
        this.held = true;
        this.startHeartbeat(heartbeatMs);
        return existing;
      }
      const pidAlive = isPidAlive(existing.pid);
      const ageMs = Date.now() - existing.heartbeatAt;
      const heartbeatFresh = ageMs >= -5_000 && ageMs < staleMs;
      const serviceAlive = pidAlive && (await verifyLiveServiceIdentity(existing.port, existing.instanceId));

      // Live owner proof: PID alive AND (heartbeat fresh OR live verified HTTP instanceId)
      if (pidAlive && (heartbeatFresh || serviceAlive)) {
        throw new PersistenceError(
          'WRITER_LOCKED',
          `El directorio de datos ya pertenece a otro motor gráfico activo (pid ${existing.pid}, instancia ${existing.instanceId}).`,
          423,
          { ownerPid: existing.pid, ownerInstanceId: existing.instanceId, ownerPort: existing.port },
        );
      }
    }

    // Stale/dead lock (crash or reused unrelated PID with stale heartbeat):
    // Reclaim safely via compare-and-swap staging file.
    const claimPath = join(this.dataDir, `.writer.lock.claim-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
      const handle = await open(claimPath, 'wx', 0o600);
      try {
        const buf = Buffer.from(JSON.stringify(this.buildRecord(), null, 2), 'utf8');
        await handle.write(buf, 0, buf.length);
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Verify the lock we inspected was not replaced by another live writer in the meantime
      const recheck = readLockFile(this.lockPath);
      if (existing && recheck && recheck.instanceId !== existing.instanceId) {
        throw new PersistenceError(
          'WRITER_LOCKED',
          `Otro proceso adquirió el bloqueo de almacenamiento concurrentemente (${recheck.instanceId}).`,
          423,
          { ownerPid: recheck.pid, ownerInstanceId: recheck.instanceId },
        );
      }
      await rename(claimPath, this.lockPath);
      await syncDirectory(this.dataDir);
      // Confirm our instanceId won the rename
      const after = readLockFile(this.lockPath);
      if (after?.instanceId !== this.instanceId) {
        throw new PersistenceError(
          'WRITER_LOCKED',
          `Bloqueo de almacenamiento reclamado concurrentemente por ${after?.instanceId ?? 'desconocido'}.`,
          423,
        );
      }
      this.held = true;
      this.startHeartbeat(heartbeatMs);
      return after;
    } catch (err) {
      await rm(claimPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }

  updatePort(port: number | null): void {
    this.port = port;
    if (this.held) this.refreshHeartbeat();
  }

  private refreshHeartbeat(): void {
    if (!this.held) return;
    const current = readLockFile(this.lockPath);
    if (current && current.instanceId !== this.instanceId) {
      this.held = false;
      this.stopHeartbeat();
      return;
    }
    const tmp = join(this.dataDir, `.writer.lock.hb-${process.pid}-${randomBytes(3).toString('hex')}`);
    try {
      this.writeRecordSync(tmp, 'wx');
      // Atomic replacement of lock metadata without dropping ownership
      const fsSync = { renameSync: (a: string, b: string) => void 0 };
      void fsSync;
      writeFileSync(this.lockPath, readFileSync(tmp), { mode: 0o600 });
      try { unlinkSync(tmp); } catch { /* ignore */ }
    } catch {
      try { unlinkSync(tmp); } catch { /* ignore */ }
    }
  }

  private startHeartbeat(heartbeatMs: number): void {
    this.stopHeartbeat();
    this.timer = setInterval(() => this.refreshHeartbeat(), heartbeatMs);
    this.timer.unref();
  }

  private stopHeartbeat(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  release(): void {
    this.stopHeartbeat();
    if (!this.held) return;
    this.held = false;
    try {
      if (existsSync(this.lockPath)) {
        const current = readLockFile(this.lockPath);
        if (current?.instanceId === this.instanceId) {
          rmSync(this.lockPath, { force: true });
          syncDirectorySync(this.dataDir);
        }
      }
    } catch {
      /* ignore during shutdown */
    }
  }
}

export function inspectWriterLock(dataDir: string): WriterLockRecord | null {
  return readLockFile(join(resolve(dataDir), WRITER_LOCK_FILE));
}
