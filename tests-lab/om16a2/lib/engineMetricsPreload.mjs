/**
 * OBS MASTER V10 — OM-16A.3 Read-Only Engine Metrics & Disk I/O Instrumentation Preload.
 *
 * Loaded via Node `--import` strictly inside lab child processes to record:
 * - Event-loop delay (`perf_hooks.monitorEventLoopDelay`)
 * - Process RSS / heap / external memory and CPU usage
 * - Direct physical disk I/O instrumentation inside `STDQ_DATA_DIR` (without modifying
 *   any production code): `writeSync`/`handle.write`, `fsyncSync`/`handle.sync`
 *   (separating file fsync vs POSIX directory fsync), atomic `renameSync`/`rename`,
 *   and `unlinkSync`/`unlink`.
 *
 * Uses `module.syncBuiltinESMExports()` so ESM named imports in `atomicStorage.ts`
 * bind to the instrumented counters transparently.
 * Supports on-demand snapshot flush via `SIGUSR2` to `OM16A2_ENGINE_IO_FILE` for exact
 * before/after burst deltas without restarting the engine.
 */
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const outFile = process.env.OM16A2_ENGINE_METRICS_FILE;
const ioOutFile = process.env.OM16A2_ENGINE_IO_FILE;
const dataDir = process.env.STDQ_DATA_DIR ? path.resolve(process.env.STDQ_DATA_DIR) : null;

const rawWriteFileSync = fs.writeFileSync.bind(fs);

function isInsideDataDir(targetPath) {
  if (!dataDir || !targetPath) return false;
  try {
    const abs = path.resolve(String(targetPath));
    return abs === dataDir || abs.startsWith(dataDir + path.sep);
  } catch {
    return false;
  }
}

const diskIo = {
  instrumented: Boolean(dataDir),
  syncOpenFileFds: 0,
  syncOpenDirFds: 0,
  writeSyscallsSync: 0,
  writeSyscallsAsync: 0,
  bytesWrittenSync: 0,
  bytesWrittenAsync: 0,
  fileFsyncSyncCalls: 0,
  dirFsyncSyncCalls: 0,
  fileFsyncAsyncCalls: 0,
  dirFsyncAsyncCalls: 0,
  atomicRenamesSync: 0,
  atomicRenamesAsync: 0,
  unlinkSyncCalls: 0,
  unlinkAsyncCalls: 0,
  byTargetBasename: {},
};

function bumpBasename(targetPath, kind) {
  const name = path.basename(String(targetPath || 'unknown'));
  if (!diskIo.byTargetBasename[name]) {
    diskIo.byTargetBasename[name] = { renames: 0, unlinks: 0 };
  }
  diskIo.byTargetBasename[name][kind] += 1;
}

const fsFaultFile = process.env.OM16B3_FS_FAULT_FILE ? path.resolve(process.env.OM16B3_FS_FAULT_FILE) : null;
const rawReadFileSync = fs.readFileSync.bind(fs);

function maybeTriggerFsFault(point, targetPath, sourcePath = null) {
  if (!fsFaultFile || !dataDir || !isInsideDataDir(targetPath)) return;
  let rule = null;
  try {
    if (!fs.existsSync(fsFaultFile)) return;
    rule = JSON.parse(rawReadFileSync(fsFaultFile, 'utf8'));
  } catch {
    return;
  }
  if (!rule || rule.armed !== true || rule.point !== point) return;
  const base = path.basename(String(targetPath));
  if (rule.targetBasename && base !== rule.targetBasename) return;
  if (rule.matchText && sourcePath) {
    try {
      const srcContent = rawReadFileSync(String(sourcePath), 'utf8');
      if (!srcContent.includes(rule.matchText)) return;
    } catch {
      return;
    }
  }
  if (rule.requireJournalStageInSource && sourcePath) {
    try {
      const srcJson = JSON.parse(rawReadFileSync(String(sourcePath), 'utf8'));
      if (srcJson?.stage !== rule.requireJournalStageInSource) return;
    } catch {
      return;
    }
  }
  if (rule.requireLibraryOnDiskMatch) {
    try {
      const libText = rawReadFileSync(path.join(dataDir, 'library.json'), 'utf8');
      if (!libText.includes(rule.requireLibraryOnDiskMatch)) return;
    } catch {
      return;
    }
  }

  // Capture authoritative pre-fault on-disk evidence before acting
  let stationText = '';
  let libraryText = '';
  let journalStage = null;
  try { stationText = rawReadFileSync(path.join(dataDir, 'station.json'), 'utf8'); } catch { /* ignore */ }
  try { libraryText = rawReadFileSync(path.join(dataDir, 'library.json'), 'utf8'); } catch { /* ignore */ }
  try {
    const jObj = JSON.parse(rawReadFileSync(path.join(dataDir, '.episode-sync-journal.json'), 'utf8'));
    journalStage = jObj?.stage ?? null;
  } catch { /* ignore */ }

  const marker = {
    hit: true,
    point,
    action: rule.action,
    targetBasename: base,
    pid: process.pid,
    at: Date.now(),
    journalOnDiskStage: journalStage,
    stationOnDiskHasMatch: rule.evidenceText ? stationText.includes(rule.evidenceText) : null,
    libraryOnDiskHasMatch: rule.evidenceText ? libraryText.includes(rule.evidenceText) : null,
  };
  if (rule.markerFile) {
    try { rawWriteFileSync(String(rule.markerFile), JSON.stringify(marker, null, 2), 'utf8'); } catch { /* ignore */ }
  }
  if (rule.once !== false) {
    try { rawWriteFileSync(fsFaultFile, JSON.stringify({ ...rule, armed: false }), 'utf8'); } catch { /* ignore */ }
  }
  if (rule.action === 'sigkill') {
    process.kill(process.pid, 'SIGKILL');
    return;
  }
  if (rule.action === 'ENOSPC') {
    const err = new Error(`ENOSPC: no space left on device, rename '${base}'`);
    err.code = 'ENOSPC';
    err.errno = -28;
    err.syscall = 'rename';
    err.path = String(targetPath);
    throw err;
  }
}

if (dataDir) {
  const fdKinds = new Map(); // fd -> 'file' | 'dir'

  const origOpenSync = fs.openSync;
  const origCloseSync = fs.closeSync;
  const origWriteSync = fs.writeSync;
  const origFsyncSync = fs.fsyncSync;
  const origRenameSync = fs.renameSync;
  const origUnlinkSync = fs.unlinkSync;
  const origRmSync = fs.rmSync;

  fs.openSync = function instrumentedOpenSync(p, flags, mode) {
    const fd = origOpenSync.apply(this, arguments);
    if (isInsideDataDir(p)) {
      const isDir = flags === 'r' && (path.resolve(String(p)) === dataDir || (() => {
        try { return fs.statSync(String(p)).isDirectory(); } catch { return false; }
      })());
      fdKinds.set(fd, isDir ? 'dir' : 'file');
      if (isDir) diskIo.syncOpenDirFds += 1;
      else diskIo.syncOpenFileFds += 1;
    }
    return fd;
  };

  fs.closeSync = function instrumentedCloseSync(fd) {
    fdKinds.delete(fd);
    return origCloseSync.apply(this, arguments);
  };

  fs.writeSync = function instrumentedWriteSync(fd) {
    const written = origWriteSync.apply(this, arguments);
    if (fdKinds.has(fd) && typeof written === 'number' && written > 0) {
      diskIo.writeSyscallsSync += 1;
      diskIo.bytesWrittenSync += written;
    }
    return written;
  };

  fs.fsyncSync = function instrumentedFsyncSync(fd) {
    const kind = fdKinds.get(fd);
    const res = origFsyncSync.apply(this, arguments);
    if (kind === 'dir') diskIo.dirFsyncSyncCalls += 1;
    else if (kind === 'file') diskIo.fileFsyncSyncCalls += 1;
    return res;
  };

  fs.renameSync = function instrumentedRenameSync(oldPath, newPath) {
    const base = path.basename(String(newPath));
    if (base === 'station.json') {
      maybeTriggerFsFault('before_station_replace', newPath, oldPath);
    } else if (base === '.episode-sync-journal.json') {
      maybeTriggerFsFault('before_library_pending_journal', newPath, oldPath);
    } else if (base === 'library.json') {
      maybeTriggerFsFault('before_library_replace', newPath, oldPath);
    }
    const res = origRenameSync.apply(this, arguments);
    if (isInsideDataDir(newPath) || isInsideDataDir(oldPath)) {
      diskIo.atomicRenamesSync += 1;
      bumpBasename(newPath, 'renames');
    }
    return res;
  };

  fs.unlinkSync = function instrumentedUnlinkSync(p) {
    if (path.basename(String(p)) === '.episode-sync-journal.json') {
      maybeTriggerFsFault('before_journal_clear', p, null);
    }
    const res = origUnlinkSync.apply(this, arguments);
    if (isInsideDataDir(p)) {
      diskIo.unlinkSyncCalls += 1;
      bumpBasename(p, 'unlinks');
    }
    return res;
  };

  fs.rmSync = function instrumentedRmSync(p, opts) {
    if (path.basename(String(p)) === '.episode-sync-journal.json') {
      maybeTriggerFsFault('before_journal_clear', p, null);
    }
    return origRmSync.apply(this, arguments);
  };

  // Async fs/promises instrumentation
  const origOpenAsync = fsPromises.open;
  const origRenameAsync = fsPromises.rename;
  const origUnlinkAsync = fsPromises.unlink;

  fsPromises.open = async function instrumentedOpenAsync(p, flags, mode) {
    const handle = await origOpenAsync.apply(this, arguments);
    if (isInsideDataDir(p)) {
      const isDir = flags === 'r' && (path.resolve(String(p)) === dataDir || (() => {
        try { return fs.statSync(String(p)).isDirectory(); } catch { return false; }
      })());
      const origWrite = handle.write.bind(handle);
      const origSync = handle.sync.bind(handle);
      handle.write = async function instrumentedHandleWrite() {
        const res = await origWrite(...arguments);
        if (res && typeof res.bytesWritten === 'number' && res.bytesWritten > 0) {
          diskIo.writeSyscallsAsync += 1;
          diskIo.bytesWrittenAsync += res.bytesWritten;
        }
        return res;
      };
      handle.sync = async function instrumentedHandleSync() {
        const res = await origSync(...arguments);
        if (isDir) diskIo.dirFsyncAsyncCalls += 1;
        else diskIo.fileFsyncAsyncCalls += 1;
        return res;
      };
    }
    return handle;
  };

  fsPromises.rename = async function instrumentedRenameAsync(oldPath, newPath) {
    const base = path.basename(String(newPath));
    if (base === 'station.json') {
      maybeTriggerFsFault('before_station_replace', newPath, oldPath);
    } else if (base === 'library.json') {
      maybeTriggerFsFault('before_library_replace', newPath, oldPath);
    }
    const res = await origRenameAsync.apply(this, arguments);
    if (isInsideDataDir(newPath) || isInsideDataDir(oldPath)) {
      diskIo.atomicRenamesAsync += 1;
      bumpBasename(newPath, 'renames');
    }
    return res;
  };

  fsPromises.unlink = async function instrumentedUnlinkAsync(p) {
    if (path.basename(String(p)) === '.episode-sync-journal.json') {
      maybeTriggerFsFault('before_journal_clear', p, null);
    }
    const res = await origUnlinkAsync.apply(this, arguments);
    if (isInsideDataDir(p)) {
      diskIo.unlinkAsyncCalls += 1;
      bumpBasename(p, 'unlinks');
    }
    return res;
  };

  // Propagate patched functions to ESM named bindings (`import { fsyncSync, renameSync, rmSync } from 'node:fs'`)
  syncBuiltinESMExports();
}

function getDiskIoSummary() {
  const totalPhysicalAtomicWrites = diskIo.atomicRenamesSync + diskIo.atomicRenamesAsync;
  const totalFileFsyncCalls = diskIo.fileFsyncSyncCalls + diskIo.fileFsyncAsyncCalls;
  const totalDirFsyncCalls = diskIo.dirFsyncSyncCalls + diskIo.dirFsyncAsyncCalls;
  return {
    instrumented: diskIo.instrumented,
    totalPhysicalAtomicWrites,
    atomicRenamesSync: diskIo.atomicRenamesSync,
    atomicRenamesAsync: diskIo.atomicRenamesAsync,
    totalFsyncCalls: totalFileFsyncCalls + totalDirFsyncCalls,
    totalFileFsyncCalls,
    totalDirFsyncCalls,
    fileFsyncSyncCalls: diskIo.fileFsyncSyncCalls,
    fileFsyncAsyncCalls: diskIo.fileFsyncAsyncCalls,
    dirFsyncSyncCalls: diskIo.dirFsyncSyncCalls,
    dirFsyncAsyncCalls: diskIo.dirFsyncAsyncCalls,
    writeSyscallsTotal: diskIo.writeSyscallsSync + diskIo.writeSyscallsAsync,
    writeSyscallsSync: diskIo.writeSyscallsSync,
    writeSyscallsAsync: diskIo.writeSyscallsAsync,
    bytesWrittenTotal: diskIo.bytesWrittenSync + diskIo.bytesWrittenAsync,
    unlinkCallsTotal: diskIo.unlinkSyncCalls + diskIo.unlinkAsyncCalls,
    byTargetBasename: structuredClone(diskIo.byTargetBasename),
  };
}

if (ioOutFile) {
  const writeIoSnapshot = () => {
    try {
      rawWriteFileSync(ioOutFile, JSON.stringify({ capturedAtMs: Date.now(), diskIo: getDiskIoSummary() }), 'utf8');
    } catch { /* ignore */ }
  };
  process.on('SIGUSR2', writeIoSnapshot);
}

if (outFile) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  const cpuStart = process.cpuUsage();
  const hrStart = process.hrtime.bigint();
  const samples = [];

  const captureSample = () => {
    const mem = process.memoryUsage();
    const elapsedSec = Number(process.hrtime.bigint() - hrStart) / 1e9;
    const cpu = process.cpuUsage(cpuStart);
    samples.push({
      tSec: Number(elapsedSec.toFixed(3)),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(3)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(3)),
      heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(3)),
      externalMb: Number((mem.external / (1024 * 1024)).toFixed(3)),
      cpuUserMs: Number((cpu.user / 1000).toFixed(3)),
      cpuSystemMs: Number((cpu.system / 1000).toFixed(3)),
    });
  };

  captureSample();
  const intervalMs = Math.max(100, Number(process.env.OM16A2_METRICS_SAMPLE_MS || 500));
  const timer = setInterval(captureSample, intervalMs);
  timer.unref();

  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    clearInterval(timer);
    captureSample();
    histogram.disable();
    const elapsedMs = Number(process.hrtime.bigint() - hrStart) / 1e6;
    const cpuTotal = process.cpuUsage(cpuStart);
    const totalCpuMs = (cpuTotal.user + cpuTotal.system) / 1000;
    const nsToMs = (ns) => (Number.isFinite(ns) && ns >= 0 ? Number((ns / 1e6).toFixed(3)) : null);
    const summary = {
      pid: process.pid,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      cpuUserMs: Number((cpuTotal.user / 1000).toFixed(3)),
      cpuSystemMs: Number((cpuTotal.system / 1000).toFixed(3)),
      cpuAvgPercent: elapsedMs > 0 ? Number(((totalCpuMs / elapsedMs) * 100).toFixed(2)) : null,
      eventLoopDelayMs: {
        min: nsToMs(histogram.min),
        mean: nsToMs(histogram.mean),
        p50: nsToMs(histogram.percentile(50)),
        p95: nsToMs(histogram.percentile(95)),
        p99: nsToMs(histogram.percentile(99)),
        max: nsToMs(histogram.max),
      },
      memoryEndMb: samples[samples.length - 1] ?? null,
      memoryPeakRssMb: samples.length ? Math.max(...samples.map((s) => s.rssMb)) : null,
      memoryPeakHeapMb: samples.length ? Math.max(...samples.map((s) => s.heapUsedMb)) : null,
      diskIo: getDiskIoSummary(),
      sampleCount: samples.length,
      samples,
    };
    try {
      rawWriteFileSync(outFile, JSON.stringify(summary, null, 2), 'utf8');
    } catch {
      /* ignore write error on abrupt teardown */
    }
    if (ioOutFile) {
      try {
        rawWriteFileSync(ioOutFile, JSON.stringify({ capturedAtMs: Date.now(), diskIo: summary.diskIo }), 'utf8');
      } catch { /* ignore */ }
    }
  };

  process.on('exit', flush);
  process.prependListener('SIGTERM', flush);
  process.prependListener('SIGINT', flush);
}
