import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createBackup, RESTORE_JOURNAL_FILE } from '../server/recovery.ts';
import { SingleWriterLock, WRITER_LOCK_FILE } from '../server/singleWriterLock.ts';
import { RevisionConflictError, SharedStation } from '../services/sharedStation.ts';
import { applyPublication } from '../utils/publicationEngine.ts';
import { neutralizeLiveBroadcastFlags, stampStationDocument } from '../server/persistenceSchema.ts';
import { ENGINE_CONTROL_TOKEN_FILE } from '../server/graphicsEngineCore.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const ENGINE_SCRIPT = resolve(ROOT, 'desktop-app/compiled/desktop-app/graphicsEngine.js');
const require = createRequire(import.meta.url);
const engineClient = require('../../desktop-app/engineClient.cjs');

async function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => res(port));
    });
  });
}

function killPidSafe(pid: number | null | undefined) {
  if (!pid) return;
  try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
}

test('03 REV-02-01 corrupt journal locks engine in DEGRADED/503, preserves journal, and recovers cleanly via verified backup restore', async (t) => {
  if (!existsSync(ENGINE_SCRIPT)) { t.skip('compiled graphicsEngine.js not built yet'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'obs03-rev01-'));
  const st = mkdtempSync(join(tmpdir(), 'obs03-st-'));
  writeFileSync(join(st, 'index.html'), '<html></html>');
  const port = await getFreePort();
  let pid: number | null = null;
  try {
    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'GOOD-GEN', rundown: [] } }));
    const goodBkp = await createBackup(dir);
    // Simulate corrupt journal after partial overwrite
    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'MIXED-GEN', rundown: [] } }));
    writeFileSync(join(dir, RESTORE_JOURNAL_FILE), '{"txId":"broken","status":"COMMITTING"');

    const started = await engineClient.ensureGraphicsEngine({
      port, dataDir: dir, staticDir: st, engineScript: ENGINE_SCRIPT,
      execPath: process.execPath, useElectronAsNode: false,
    });
    pid = started.pid;
    assert.equal(started.health.status, 'DEGRADED');
    assert.equal(started.health.readiness, false);
    assert.equal(existsSync(join(dir, RESTORE_JOURNAL_FILE)), true, 'Corrupt journal must be preserved');

    // Ready probe returns 503 while DEGRADED, liveness returns 200
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/station/health/live`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/station/health/ready`)).status, 503);

    // State GET and PATCH are blocked with 503 RECOVERY_LOCKED
    const blockedGet = await fetch(`http://127.0.0.1:${port}/api/station/state`);
    assert.equal(blockedGet.status, 503);
    assert.equal((await blockedGet.json()).code, 'RECOVERY_LOCKED');

    const blockedPatch = await fetch(`http://127.0.0.1:${port}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countdown: { isRunning: false, remainingSeconds: 5 } }),
    });
    assert.equal(blockedPatch.status, 503);

    // Explicit restore from verified COMPLETE backup unlocks cleanly!
    const restored = await fetch(`http://127.0.0.1:${port}/api/station/recovery`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'restore', id: goodBkp.id, confirm: 'RESTAURAR' }),
    });
    assert.equal(restored.status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/station/health/ready`)).status, 200);
    const recoveredState = await (await fetch(`http://127.0.0.1:${port}/api/station/state`)).json();
    assert.equal(recoveredState.state.episode.title, 'GOOD-GEN');
  } finally {
    await engineClient.requestEngineShutdown({ port, dataDir: dir }).catch(() => undefined);
    killPidSafe(pid);
    rmSync(dir, { recursive: true, force: true });
    rmSync(st, { recursive: true, force: true });
  }
});

test('03 REV-02-02 SingleWriterLock blocks 2nd writer, resists stale PID reuse, and reclaims after crash', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs03-lock-'));
  try {
    const lockA = new SingleWriterLock(dir, { instanceId: 'inst-A' });
    await lockA.acquire({ heartbeatMs: 1000, staleMs: 5000 });
    assert.equal(lockA.isHeld(), true);

    const lockB = new SingleWriterLock(dir, { instanceId: 'inst-B' });
    await assert.rejects(() => lockB.acquire({ staleMs: 5000 }), (err: any) => err.code === 'WRITER_LOCKED');

    lockA.release();
    assert.equal(existsSync(join(dir, WRITER_LOCK_FILE)), false);

    // Simulate reused PID (our own live process.pid!) with STALE heartbeat -> must be reclaimed safely!
    writeFileSync(join(dir, WRITER_LOCK_FILE), JSON.stringify({
      instanceId: 'dead-reused-pid-inst',
      pid: process.pid,
      service: 'graphics-engine',
      version: '4.2.0-rc.1',
      startedAt: new Date(Date.now() - 60_000).toISOString(),
      heartbeatAt: Date.now() - 30_000,
      port: null,
    }));
    await lockB.acquire({ staleMs: 5000 });
    assert.equal(lockB.isHeld(), true);
    lockB.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('03 REV-02-03 SharedStation blocks silent stale retry after 409 conflict until explicit read() reconciles', async () => {
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async (_url: unknown, opts?: any) => {
    calls += 1;
    if (opts?.method === 'PATCH') {
      return {
        ok: false, status: 409,
        json: async () => ({ error: 'conflict', code: 'REVISION_CONFLICT', currentRevision: 5, expectedRevision: 2, epoch: 'ep-1' }),
      } as any;
    }
    return {
      ok: true, status: 200,
      json: async () => ({ state: { countdown: { isRunning: false, remainingSeconds: 9, durationSeconds: 10 } }, revision: 5, epoch: 'ep-1' }),
    } as any;
  }) as typeof fetch;
  try {
    SharedStation.resetRevision();
    await assert.rejects(
      () => SharedStation.publish({ countdown: { isRunning: false, isPaused: false, remainingSeconds: 1, durationSeconds: 10, message: '', style: 'minimal' } }, { expectedRevision: 2 }),
      (err: any) => err instanceof RevisionConflictError && err.currentRevision === 5,
    );
    assert.equal(SharedStation.hasConflict(), true);
    // Retrying WITHOUT explicit read() MUST be rejected locally without sending a silent overwrite!
    const callsBeforeRetry = calls;
    await assert.rejects(
      () => SharedStation.publish({ countdown: { isRunning: false, isPaused: false, remainingSeconds: 1, durationSeconds: 10, message: '', style: 'minimal' } }),
      (err: any) => err instanceof RevisionConflictError,
    );
    assert.equal(calls, callsBeforeRetry, 'Must not send network overwrite while conflict is unreconciled');

    // Explicit read() reconciles revision and clears conflict flag
    await SharedStation.read();
    assert.equal(SharedStation.hasConflict(), false);
    assert.equal(SharedStation.getRevision(), 5);
    assert.equal(SharedStation.getEpoch(), 'ep-1');
  } finally {
    globalThis.fetch = origFetch;
    SharedStation.resetRevision();
  }
});

test('03 REV-02-04 OBS_VISIBILITY_UNKNOWN preserves published content and blocks unconfirmed publish overwrite', () => {
  const doc = stampStationDocument({
    components: { banner: { id: 'banner', type: 'banner', visibleInOBS: true, content: { phrase: 'PUBLISHED-CONTENT' } } },
    draftComponents: { banner: { id: 'banner', type: 'banner', visibleInOBS: false, content: { phrase: 'NEW-DRAFT' } } },
  }, null, { liveStateStatus: 'OBS_CONFIRMED' });
  const afterRestart = neutralizeLiveBroadcastFlags(doc);
  assert.equal((afterRestart.components as any).banner.content.phrase, 'PUBLISHED-CONTENT');
  assert.equal((afterRestart.components as any).banner.visibleInOBS, false);
  assert.equal((afterRestart.components as any).banner.obsVisibilityState, 'OBS_VISIBILITY_UNKNOWN');
  assert.equal(afterRestart._persistence?.visibilityState, 'OBS_VISIBILITY_UNKNOWN');
  assert.throws(() => applyPublication(afterRestart as any, 'banner'), /Visibilidad en OBS desconocida/);
});

test('03 Real Process Independence: detached Graphics Engine survives parent UI exit & SIGKILL with 0 SSE drops and reuses instanceId', async (t) => {
  if (!existsSync(ENGINE_SCRIPT)) { t.skip('compiled graphicsEngine.js not built yet'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'obs03-indep-'));
  const st = mkdtempSync(join(tmpdir(), 'obs03-indep-st-'));
  writeFileSync(join(st, 'index.html'), '<html><body>OVERLAY</body></html>');
  const port = await getFreePort();
  let enginePid: number | null = null;
  let sseReq: ReturnType<typeof httpRequest> | undefined;
  try {
    // Spawn a simulated Electron UI parent process that launches the detached Graphics Engine and then gets SIGKILLed!
    const launcherScript = `
      const { ensureGraphicsEngine } = require(${JSON.stringify(resolve(ROOT, 'desktop-app/engineClient.cjs'))});
      ensureGraphicsEngine({
        port: ${port}, dataDir: ${JSON.stringify(dir)}, staticDir: ${JSON.stringify(st)},
        engineScript: ${JSON.stringify(ENGINE_SCRIPT)}, execPath: process.execPath, useElectronAsNode: false
      }).then(r => { console.log('LAUNCHED:' + JSON.stringify({ pid: r.pid, instanceId: r.health.instanceId })); setInterval(() => {}, 1000); });
    `;
    const fakeUi = spawn(process.execPath, ['-e', launcherScript], { stdio: ['ignore', 'pipe', 'pipe'] });
    const launched = await new Promise<{ pid: number; instanceId: string }>((res, rej) => {
      let out = '', err = '';
      fakeUi.stdout.on('data', d => {
        out += d.toString();
        const m = out.match(/LAUNCHED:(\{.*\})/);
        if (m) res(JSON.parse(m[1]));
      });
      fakeUi.stderr.on('data', d => { err += d.toString(); });
      fakeUi.on('exit', c => { if (!out.includes('LAUNCHED:')) rej(new Error(`Launcher exit ${c}: ${err}`)); });
    });
    enginePid = launched.pid;

    // Publish initial state and attach a persistent SSE Browser Source listener
    await fetch(`http://127.0.0.1:${port}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countdown: { isRunning: false, remainingSeconds: 42, durationSeconds: 60 } }),
    });

    let sseClosed = false;
    const sseEvents: string[] = [];
    await new Promise<void>((res, rej) => {
      sseReq = httpRequest({ hostname: '127.0.0.1', port, path: '/api/station/events', method: 'GET' }, r => {
        r.setEncoding('utf8');
        r.on('data', chunk => {
          sseEvents.push(chunk);
          if (chunk.includes('event: update')) res();
        });
        r.on('end', () => { sseClosed = true; });
        r.on('close', () => { sseClosed = true; });
      });
      sseReq.on('error', rej);
      sseReq.end();
    });

    // NOW SIGKILL the simulated Electron UI process!
    fakeUi.kill('SIGKILL');
    await new Promise(r => fakeUi.once('exit', r));
    await new Promise(r => setTimeout(r, 250));

    // Graphics Engine MUST STILL BE ALIVE, SAME instanceId, 0 SSE disconnects, HTTP 200!
    assert.equal(sseClosed, false, 'SSE stream must NOT disconnect when Electron UI receives SIGKILL');
    const healthAfterKill = await (await fetch(`http://127.0.0.1:${port}/api/station/health`)).json();
    assert.equal(healthAfterKill.instanceId, launched.instanceId);
    assert.equal(healthAfterKill.status, 'READY');
    assert.equal(healthAfterKill.sseClients, 1);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/station/state`)).json()).state.countdown.remainingSeconds, 42);

    // Reopening UI must REUSE the exact same live engine (reused: true, same instanceId)
    const reconnected = await engineClient.ensureGraphicsEngine({
      port, dataDir: dir, staticDir: st, engineScript: ENGINE_SCRIPT,
      execPath: process.execPath, useElectronAsNode: false,
    });
    assert.equal(reconnected.reused, true);
    assert.equal(reconnected.health.instanceId, launched.instanceId);

    // Local security checks on live engine: DNS rebinding Host header -> 403; unauthenticated shutdown -> 403
    const rebindStatus = await new Promise<number>((res, rej) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, path: '/api/station/health', headers: { Host: `evil.example:${port}` } }, r => {
        r.resume(); r.on('end', () => res(r.statusCode || 0));
      });
      req.on('error', rej); req.end();
    });
    assert.equal(rebindStatus, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/engine/shutdown`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/engine/shutdown`, { method: 'POST', headers: { 'X-Engine-Control-Token': 'wrong-token' } })).status, 403);

    // Health response must NOT leak controlToken or raw dataDir path
    const healthText = JSON.stringify(healthAfterKill);
    assert.ok(!healthText.includes(dir), 'Health diagnostics must not leak raw filesystem paths');
    assert.ok(!healthText.includes(readFileSync(join(dir, ENGINE_CONTROL_TOKEN_FILE), 'utf8').trim()));

    // Authenticated explicit shutdown cleanly stops engine, releases lock & removes token!
    sseReq?.destroy();
    const stopped = await engineClient.requestEngineShutdown({ port, dataDir: dir });
    assert.equal(stopped.stopped, true);
    assert.equal(existsSync(join(dir, WRITER_LOCK_FILE)), false);
    assert.equal(existsSync(join(dir, ENGINE_CONTROL_TOKEN_FILE)), false);
  } finally {
    sseReq?.destroy();
    await engineClient.requestEngineShutdown({ port, dataDir: dir }).catch(() => undefined);
    killPidSafe(enginePid);
    rmSync(dir, { recursive: true, force: true });
    rmSync(st, { recursive: true, force: true });
  }
});

test('03 Foreign service on target port rejected with FOREIGN_PORT_CONFLICT without connecting or killing it', async (t) => {
  if (!existsSync(ENGINE_SCRIPT)) { t.skip('compiled graphicsEngine.js not built yet'); return; }
  const dir = mkdtempSync(join(tmpdir(), 'obs03-foreign-'));
  const st = mkdtempSync(join(tmpdir(), 'obs03-foreign-st-'));
  const foreign = createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ service: 'other-app' })); });
  await new Promise<void>(r => foreign.listen(0, '127.0.0.1', r));
  const port = (foreign.address() as any).port;
  try {
    await assert.rejects(
      () => engineClient.ensureGraphicsEngine({
        port, dataDir: dir, staticDir: st, engineScript: ENGINE_SCRIPT,
        execPath: process.execPath, useElectronAsNode: false,
      }),
      (err: any) => err.code === 'FOREIGN_PORT_CONFLICT',
    );
    // Foreign server must still be alive and untouched!
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/`)).json()).service, 'other-app');
  } finally {
    await new Promise<void>(r => foreign.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
    rmSync(st, { recursive: true, force: true });
  }
});

test('03 Offline graphics: index.html and built dist/index.html have zero external Google Fonts or CDN links', () => {
  const srcHtml = readFileSync(join(ROOT, 'index.html'), 'utf8');
  assert.doesNotMatch(srcHtml, /fonts\.googleapis\.com|fonts\.gstatic\.com|https?:\/\/cdn/i);
  const distHtmlPath = join(ROOT, 'dist/index.html');
  if (existsSync(distHtmlPath)) {
    const distHtml = readFileSync(distHtmlPath, 'utf8');
    assert.doesNotMatch(distHtml, /fonts\.googleapis\.com|fonts\.gstatic\.com|https?:\/\/cdn/i);
  }
  const css = readFileSync(join(ROOT, 'src/index.css'), 'utf8');
  assert.match(css, /Liberation Sans/);
  assert.match(css, /DejaVu Sans/);
});

test('03 Linux systemd --user service unit defines unprivileged bounded supervision directives', () => {
  const unit = readFileSync(join(ROOT, 'packaging/linux/obs-master-graphics.service'), 'utf8');
  assert.match(unit, /^Type=simple$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^RestartSec=2$/m);
  assert.match(unit, /^StartLimitIntervalSec=60$/m);
  assert.match(unit, /^StartLimitBurst=5$/m);
  assert.match(unit, /^NoNewPrivileges=yes$/m);
  assert.match(unit, /^UMask=0077$/m);
  assert.match(unit, /^TimeoutStopSec=10$/m);
  assert.match(unit, /ELECTRON_RUN_AS_NODE=1/);
  assert.doesNotMatch(unit, /^User=root$/m);
});
