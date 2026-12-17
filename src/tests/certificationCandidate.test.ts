/**
 * OBS MASTER V5.0 — Fase 09A Certification Candidate Regression Tests (09A.1, 09A.2, 09A.4, 09A.6, 09A.9, 09A.14, 09A.20)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import {
  atomicWriteFile,
  cleanupOrphanTempsSync,
  PersistenceError,
  SerializedQueue,
  type StorageFaultHooks,
} from '../server/atomicStorage.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);
const { computeDataDirHash } = require('../../desktop-app/engineClient.cjs');

test('09A.1 Async persistence 12-point interruption matrix preserves atomic consistency, bounds queue depth, and drains cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09a-persist-'));
  try {
    const target = path.join(dir, 'station.json');
    const v1 = JSON.stringify({ _persistence: { revision: 1, epoch: 'ep-1' }, ok: true });
    await atomicWriteFile(target, v1, { mode: 0o600, tag: 'tmp' });
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8'))._persistence.revision, 1);

    // Pre-rename fault points MUST leave v1 untouched and clean up orphan temps
    const preRenamePoints: Array<[string, keyof StorageFaultHooks]> = [
      ['BEFORE_TEMP_FILE', 'beforeWrite'],
      ['AFTER_TEMP_FILE', 'afterTempCreate'],
      ['DURING_WRITE', 'duringWrite'],
      ['AFTER_WRITE_BEFORE_FSYNC', 'afterWriteBeforeSync'],
      ['AFTER_FSYNC_BEFORE_CLOSE', 'afterSyncBeforeClose'],
      ['BEFORE_RENAME', 'beforeRename'],
    ];

    let rev = 2;
    for (const [label, hookName] of preRenamePoints) {
      const payload = JSON.stringify({ _persistence: { revision: rev++, epoch: 'ep-1' }, label });
      const hooks: StorageFaultHooks = {
        [hookName]: () => {
          throw new Error(`INJECTED_FAULT:${label}`);
        },
      };
      await assert.rejects(() => atomicWriteFile(target, payload, { mode: 0o600, tag: 'tmp', hooks }), PersistenceError);
      // Canonical file MUST still be intact v1
      const current = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.equal(current._persistence.revision, 1, `Pre-rename fault ${label} corrupted committed revision`);
      // No orphan temp files left behind
      const orphans = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
      assert.equal(orphans.length, 0, `Orphan temp left after ${label}: ${orphans.join(',')}`);
    }

    // Post-rename fault points MUST preserve the atomically committed new revision on disk
    const postRenamePoints: Array<[string, keyof StorageFaultHooks]> = [
      ['AFTER_RENAME', 'afterRename'],
      ['BEFORE_DIR_SYNC', 'beforeDirSync'],
      ['AFTER_DIR_SYNC', 'afterDirSync'],
    ];
    for (const [label, hookName] of postRenamePoints) {
      const expectedRev = rev++;
      const payload = JSON.stringify({ _persistence: { revision: expectedRev, epoch: 'ep-1' }, label });
      const hooks: StorageFaultHooks = {
        [hookName]: () => {
          throw new Error(`INJECTED_FAULT:${label}`);
        },
      };
      await assert.rejects(() => atomicWriteFile(target, payload, { mode: 0o600, tag: 'tmp', hooks }), PersistenceError);
      const current = JSON.parse(fs.readFileSync(target, 'utf8'));
      assert.equal(current._persistence.revision, expectedRev, `Post-rename commit ${label} was lost`);
    }

    // Verify BEFORE_HTTP_ACK and BEFORE_SSE_PUBLICATION ordering in stationBridge.ts:
    // await save() completes atomicWriteFile() BEFORE cached update, SSE broadcast, and HTTP 200 ACK.
    const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'stationBridge.ts'), 'utf8');
    const saveFnStart = bridgeSrc.indexOf('async function save(');
    const saveFnBody = bridgeSrc.slice(saveFnStart, saveFnStart + 1600);
    const idxWrite = saveFnBody.indexOf('await atomicWriteFile(');
    const idxCached = saveFnBody.indexOf('cached = stamped');
    const idxSse = saveFnBody.indexOf('if (notifyBroadcast)');
    assert.ok(idxWrite > 0 && idxCached > idxWrite && idxSse > idxCached, 'save() must await atomicWriteFile before updating cache and broadcasting SSE');

    // Bounded SerializedQueue rejects overflow with 503 QUEUE_OVERLOADED and drains in-flight tasks cleanly
    const q = new SerializedQueue(3);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    const t1 = q.enqueue(async () => { await gate; return 'ok1'; });
    const t2 = q.enqueue(async () => 'ok2');
    const t3 = q.enqueue(async () => 'ok3');
    await assert.rejects(
      () => q.enqueue(async () => 'overflow'),
      (err: unknown) => err instanceof PersistenceError && err.code === 'QUEUE_OVERLOADED' && err.httpStatus === 503,
    );
    releaseFirst();
    const drained = await q.drain(2000);
    assert.equal(drained, true);
    assert.deepEqual(await Promise.all([t1, t2, t3]), ['ok1', 'ok2', 'ok3']);
    assert.equal(q.depth, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('09A.1 Real child-process SIGKILL mid-burst leaves valid JSON revision and recovers orphan temps cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09a-sigkill-'));
  try {
    const target = path.join(dir, 'station.json');
    await atomicWriteFile(target, JSON.stringify({ _persistence: { revision: 1 }, safe: true }), { mode: 0o600, tag: 'tmp' });

    const workerScript = `
      import { atomicWriteFile } from ${JSON.stringify(path.join(ROOT, 'src', 'server', 'atomicStorage.ts'))};
      const target = process.argv[2];
      let rev = 2;
      async function loop() {
        while (rev < 500) {
          await atomicWriteFile(target, JSON.stringify({ _persistence: { revision: rev }, payload: 'x'.repeat(2048) }), { mode: 0o600, tag: 'tmp' });
          if (rev === 4) console.log('WRITING_READY');
          rev++;
        }
      }
      void loop();
    `;
    const workerFile = path.join(dir, 'worker.ts');
    fs.writeFileSync(workerFile, workerScript, 'utf8');

    const child = spawn(process.execPath, ['--experimental-strip-types', workerFile, target], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('SIGKILL worker did not reach steady writes')), 5000);
      child.stdout.on('data', (chunk) => {
        if (chunk.toString('utf8').includes('WRITING_READY')) {
          clearTimeout(timeout);
          child.kill('SIGKILL');
          resolve();
        }
      });
      child.once('error', (err) => { clearTimeout(timeout); reject(err); });
    });

    const exitSignal = await new Promise<string | null>((resolve) => {
      child.once('exit', (_code, signal) => resolve(signal));
    });
    assert.equal(exitSignal, 'SIGKILL');

    // Run startup orphan cleanup and verify canonical file parses cleanly without truncation
    cleanupOrphanTempsSync(dir);
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(Number.isInteger(parsed._persistence?.revision) && parsed._persistence.revision >= 4);
    const orphansAfter = fs.readdirSync(dir).filter((f) => f.includes('.tmp-'));
    assert.equal(orphansAfter.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('09A.2 Production build isolation excludes all simulation markers byte-by-byte across dist/ and enforces compile-time guard', () => {
  const viteSrc = fs.readFileSync(path.join(ROOT, 'vite.config.ts'), 'utf8');
  assert.match(viteSrc, /OBS_MASTER_CERT_BUILD/);
  assert.match(viteSrc, /__OBS_MASTER_ALLOW_LAB_SIMULATIONS__/);

  const pkgSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'package-desktop.mjs'), 'utf8');
  assert.match(pkgSrc, /FORBIDDEN_SIMULATION_MARKERS/);

  const distDir = path.join(ROOT, 'dist');
  assert.ok(fs.existsSync(distDir), 'dist/ must exist');
  const markers = ['guardianLabScenarios', 'buildGuardianLabScenario', 'buildSyntheticLabSnapshot', 'obsLabMode', 'guardianScenario', 'mcScenario'];

  const walk = (d: string): string[] =>
    fs.readdirSync(d, { withFileTypes: true }).flatMap((ent) => {
      const full = path.join(d, ent.name);
      return ent.isDirectory() ? walk(full) : [full];
    });

  const files = walk(distDir).filter((f) => /\.(js|mjs|html)$/i.test(f));
  assert.ok(files.length >= 4, 'Expected built JS/HTML files in dist/');
  for (const f of files) {
    const content = fs.readFileSync(f, 'utf8');
    for (const marker of markers) {
      assert.ok(!content.includes(marker), `Forbidden simulation marker "${marker}" leaked in ${path.relative(ROOT, f)}`);
    }
  }
});

test('09A.4 / 09A.9 Standalone Debian builder fallback and isolated OBS_MASTER_USER_DATA profile separation', () => {
  const debScript = path.join(ROOT, 'scripts', 'build-linux-deb.sh');
  execFileSync('bash', ['-n', debScript]);
  const debSrc = fs.readFileSync(debScript, 'utf8');
  // Standalone artifact icon resolution without requiring source repo
  assert.match(debSrc, /\$\{SRC_DIR\}\/icon\.png/);
  assert.match(debSrc, /\$\{ROOT_DIR\}\/assets\/icon\.png/);
  assert.match(debSrc, /dpkg-deb --build --root-owner-group -Zxz/);

  // 09A.9 Isolated application profile in main.cjs does not weaken security and produces distinct dataDirHash
  const mainSrc = fs.readFileSync(path.join(ROOT, 'desktop-app', 'main.cjs'), 'utf8');
  assert.match(mainSrc, /OBS_MASTER_USER_DATA/);
  assert.match(mainSrc, /sandbox:\s*true/);
  assert.match(mainSrc, /contextIsolation:\s*true/);
  assert.match(mainSrc, /webSecurity:\s*true/);

  const prodHash = computeDataDirHash('/home/studio/.config/STDQ OBS Master/.stdq-runtime');
  const certHash = computeDataDirHash('/home/studio/.config/obs-master-cert-profile/.stdq-runtime');
  assert.notEqual(prodHash, certHash, 'Certification profile must yield distinct dataDirHash from production profile');
});

test('09A.6 / 09A.14 Read-only BROADCAST-01 preflight and certification monitor scripts are syntax-valid, non-mutating, and executable in dry temp dir', () => {
  const preflight = path.join(ROOT, 'scripts', 'broadcast-01-preflight.sh');
  const monitor = path.join(ROOT, 'scripts', 'broadcast-01-certification-monitor.sh');
  execFileSync('bash', ['-n', preflight]);
  execFileSync('bash', ['-n', monitor]);

  const forbiddenMutations = /\b(apt|apt-get|dpkg\s+-i|dpkg\s+-r|sudo|chmod|chown|rm\s+-rf|systemctl\s+(enable|disable|start|stop|restart)|killall|pkill|speedtest)\b/;
  for (const scriptPath of [preflight, monitor]) {
    const active = fs.readFileSync(scriptPath, 'utf8').split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    assert.doesNotMatch(active, forbiddenMutations, `Mutating command detected in ${path.basename(scriptPath)}`);
  }

  // Dry-run both scripts into an isolated temp directory on this dev host (never touches BROADCAST-01!)
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09a-ro-scripts-'));
  try {
    const preOut = path.join(tmpOut, 'pre');
    execFileSync('bash', [preflight, preOut], { timeout: 10000 });
    assert.ok(fs.existsSync(path.join(preOut, 'summary.txt')));
    assert.ok(fs.existsSync(path.join(preOut, 'checks.tsv')));
    const checksText = fs.readFileSync(path.join(preOut, 'checks.tsv'), 'utf8');
    assert.match(checksText, /\b(AVAILABLE|UNAVAILABLE|UNSUPPORTED|PERMISSION_DENIED|NOT RUN)\b/);

    const monOut = path.join(tmpOut, 'mon');
    execFileSync('bash', [monitor, '--interval', '1', '--duration', '1', '--out', monOut, '--port', '39999'], { timeout: 10000 });
    assert.ok(fs.existsSync(path.join(monOut, 'telemetry.csv')));
    assert.ok(fs.existsSync(path.join(monOut, 'telemetry.jsonl')));
    const csvLines = fs.readFileSync(path.join(monOut, 'telemetry.csv'), 'utf8').trim().split('\n');
    assert.ok(csvLines.length >= 2, 'Monitor must record header + at least 1 sample row');
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});
