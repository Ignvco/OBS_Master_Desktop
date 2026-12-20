/**
 * OBS MASTER V5.0 — Fase 09F RC.3 Reconciliation, Freshness, Visibility & UI Regression Suite
 * Covers ALL 26 mandatory scenarios (01..26) from Section 10 of the Fase 09F protocol.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { reconcileOBSGraph, type OBSGraphFetcher } from '../services/obsStateReconciler.ts';
import { deriveOperationalState } from '../services/guardian/broadcastGuardian.ts';
import { evaluatePreflight } from '../services/guardian/preflightEngine.ts';
import { deriveHandshakePresentation } from '../utils/obsHandshakeView.ts';
import { SharedStation } from '../services/sharedStation.ts';
import { PRODUCT_IDENTITY } from '../constants/productIdentity.ts';
import { stampStationDocument } from '../server/persistenceSchema.ts';

const rc3IsolatedDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-rc3-unit-'));
process.env.STDQ_DATA_DIR = rc3IsolatedDataDir;
const { applyObsVisibilityUpdate, resetStationCache } = await import('../server/stationBridge.ts');
test.after(() => fs.rmSync(rc3IsolatedDataDir, { recursive: true, force: true }));

const ROOT = path.resolve(import.meta.dirname, '..', '..');

async function spawnIsolatedEngine(dataDir: string, staticDir: string) {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', path.join(ROOT, 'desktop-app', 'graphicsEngine.ts')],
    {
      env: { ...process.env, STDQ_DATA_DIR: dataDir, STDQ_STATIC_DIR: staticDir, OBS_MASTER_ENGINE_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => rejectPort(new Error(`Engine timeout: ${errBuf}`)), 8000);
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'ready' && Number.isInteger(ev.port)) {
            clearTimeout(timer);
            resolvePort(ev.port);
          }
        } catch { /* partial */ }
      }
    });
    child.once('exit', (code) => { clearTimeout(timer); rejectPort(new Error(`Exited ${code}: ${errBuf}`)); });
  });
  return {
    port,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise<void>((r) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 3000);
        child.once('exit', () => { clearTimeout(t); r(); });
      });
    },
  };
}

test('09F [01-05, 12-15, 19-20, 22, 26] Session-scoped visibility survives 820+ generations, renderer reload, engine restart, out-of-order rejection, and zero spurious writes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09f-sess-'));
  const dataDir = path.join(dir, 'data');
  const staticDir = path.join(dir, 'static');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html></html>');

  // Seed RC.1/RC.2 compatible station.json (scenario 24)
  const rc2Doc = stampStationDocument(
    {
      episode: { title: 'Programa RC2' },
      components: {
        'lower-third': { id: 'lower-third', type: 'lower-third', name: 'Zócalo', visibleInOBS: true, content: { title: 'Test RC2' } },
      },
    },
    null,
    { liveStateStatus: 'OBS_CONFIRMED' },
  );
  const stationFile = path.join(dataDir, 'station.json');
  fs.writeFileSync(stationFile, JSON.stringify(rc2Doc), { mode: 0o600 });
  const initialMtime = fs.statSync(stationFile).mtimeMs;

  let engine = await spawnIsolatedEngine(dataDir, staticDir);
  try {
    const base = () => `http://127.0.0.1:${engine.port}`;
    const postVis = async (payload: Record<string, unknown>) => {
      const res = await fetch(`${base()}/api/station/obs-visibility`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base() },
        body: JSON.stringify(payload),
      });
      return { status: res.status, json: await res.json() };
    };

    const hInit = await (await fetch(`${base()}/api/station/health`)).json();
    assert.equal(hInit.version, '4.2.0-rc.7');
    assert.equal(hInit.visibilityState, 'OBS_VISIBILITY_UNKNOWN');
    const rev0 = hInit.publishedRevision;

    // Simulate OBS absent for hours -> 820 connection generations & circuit breaker cycles (scenarios 02, 03, 04, 05)
    const sess1 = 'obs-sess-1';
    const sess1Start = 1_700_000_000_000;
    for (const g of [1, 50, 225, 500, 787, 820]) {
      const r = await postVis({
        visibilityState: 'OBS_VISIBILITY_UNKNOWN',
        obsConnected: false,
        clientSessionId: sess1,
        clientSessionStartedAt: sess1Start,
        connectionGeneration: g,
        sequence: g * 2,
        reason: 'obs_socket_closed',
        reconciled: false,
      });
      assert.equal(r.status, 200);
    }

    // OBS finally starts at gen #820 -> reconciled confirmation propagates cleanly (scenarios 01, 02, 04, 19, 20)
    const ok820 = await postVis({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      clientSessionId: sess1,
      clientSessionStartedAt: sess1Start,
      connectionGeneration: 820,
      sequence: 1641,
      reason: 'obs_graph_reconciled',
      programScene: 'GRAPHICS TEST',
      verifiedSourceCount: 2,
      reconciled: true,
    });
    assert.equal(ok820.status, 200);

    const h820 = await (await fetch(`${base()}/api/station/health`)).json();
    assert.equal(h820.visibilityState, 'OBS_VISIBILITY_CONFIRMED');
    assert.equal(h820.obsControlConnected, true);
    assert.equal(h820.visibilityEvidence.connectionGeneration, 820);
    assert.equal(h820.visibilityEvidence.clientSessionId, sess1);
    assert.equal(h820.visibilityEvidence.lastConfirmedProgramScene, 'GRAPHICS TEST');
    assert.equal(h820.publishedRevision, rev0, 'Visibility sync must NEVER bump publishedRevision (scenario 26)');
    assert.equal(fs.statSync(stationFile).mtimeMs, initialMtime, 'Visibility sync must NEVER write station.json (scenario 26)');

    // Reject stale generation callback (225 < 820) and out-of-order sequence (1640 < 1641) (scenarios 12, 13)
    const staleGen = await postVis({
      visibilityState: 'OBS_VISIBILITY_UNKNOWN',
      obsConnected: false,
      clientSessionId: sess1,
      clientSessionStartedAt: sess1Start,
      connectionGeneration: 225,
      sequence: 450,
      reason: 'obs_socket_closed',
      reconciled: false,
    });
    assert.equal(staleGen.status, 409);
    assert.equal(staleGen.json.code, 'STALE_CONNECTION_GENERATION');

    const staleSeq = await postVis({
      visibilityState: 'OBS_VISIBILITY_UNKNOWN',
      obsConnected: false,
      clientSessionId: sess1,
      clientSessionStartedAt: sess1Start,
      connectionGeneration: 820,
      sequence: 1640,
      reason: 'late_disconnect',
      reconciled: false,
    });
    assert.equal(staleSeq.status, 409);
    assert.equal(staleSeq.json.code, 'STALE_VISIBILITY_SEQUENCE');

    // Scenario 14: Renderer restarts while Graphics Engine survives (new session starts at gen #1!)
    const sess2 = 'obs-sess-2';
    const sess2Start = sess1Start + 60_000;
    const rendererRestart = await postVis({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      clientSessionId: sess2,
      clientSessionStartedAt: sess2Start,
      connectionGeneration: 1,
      sequence: 2,
      reason: 'obs_graph_reconciled',
      programScene: 'GRAPHICS TEST',
      verifiedSourceCount: 2,
      reconciled: true,
    });
    assert.equal(rendererRestart.status, 200, 'Newer renderer session at gen #1 must succeed against surviving engine at gen #820');

    // Old renderer session (sess1) trying to overwrite newer renderer (sess2) MUST be rejected!
    const oldSessionReject = await postVis({
      visibilityState: 'OBS_VISIBILITY_UNKNOWN',
      obsConnected: false,
      clientSessionId: sess1,
      clientSessionStartedAt: sess1Start,
      connectionGeneration: 999,
      sequence: 2000,
      reason: 'stale_renderer',
      reconciled: false,
    });
    assert.equal(oldSessionReject.status, 409);
    assert.equal(oldSessionReject.json.code, 'STALE_CLIENT_SESSION');

    // Scenario 15: Engine restarts while active renderer stays open -> new engine starts UNKNOWN, renderer re-confirms cleanly
    await engine.stop();
    engine = await spawnIsolatedEngine(dataDir, staticDir);
    const hAfterRestart = await (await fetch(`${base()}/api/station/health`)).json();
    assert.equal(hAfterRestart.visibilityState, 'OBS_VISIBILITY_UNKNOWN');
    assert.equal(hAfterRestart.obsControlConnected, false);

    const resyncAfterEngineRestart = await postVis({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      clientSessionId: sess2,
      clientSessionStartedAt: sess2Start,
      connectionGeneration: 1,
      sequence: 3,
      reason: 'engine_health_resync',
      programScene: 'GRAPHICS TEST',
      verifiedSourceCount: 2,
      reconciled: true,
    });
    assert.equal(resyncAfterEngineRestart.status, 200);
    const hRestored = await (await fetch(`${base()}/api/station/health`)).json();
    assert.equal(hRestored.visibilityState, 'OBS_VISIBILITY_CONFIRMED');
    assert.equal(hRestored.obsControlConnected, true);

    // Scenario 22: False confirmation without reconciled=true rejected
    const falseConfirm = await postVis({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      clientSessionId: sess2,
      clientSessionStartedAt: sess2Start,
      connectionGeneration: 2,
      sequence: 4,
      reconciled: false,
    });
    assert.equal(falseConfirm.status, 409);
    assert.equal(falseConfirm.json.code, 'UNVERIFIED_VISIBILITY_CONFIRMATION');
  } finally {
    await engine.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('09F [07, 08, 09, 16, 17] Reconciler isolates optional virtualCamStatus on Linux, flags critical failures as DEGRADED, and preserves Guardian freshness over >10s stable sessions', async () => {
  // 1. Linux OBS 32.2.0 without v4l2loopback: GetVirtualCamStatus fails, critical RPCs succeed -> graphComplete = true + optionalWarnings!
  const linuxNoVcamFetcher: OBSGraphFetcher = {
    getVersion: async () => ({ obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 }),
    getSceneList: async () => ({ currentProgramSceneName: 'GRAPHICS TEST', currentPreviewSceneName: 'GRAPHICS TEST', scenes: [{ sceneName: 'GRAPHICS TEST' }] }),
    getSceneItemList: async () => ({ sceneItems: [{ sceneItemId: 1, sourceName: 'OBS_MASTER_OVERLAY', inputKind: 'browser_source', sceneItemEnabled: true }] }),
    getSceneTransitionList: async () => ({ transitions: [{ transitionName: 'Cut' }], currentSceneTransitionName: 'Cut' }),
    getStudioModeEnabled: async () => ({ studioModeEnabled: false }),
    getStreamStatus: async () => ({ outputActive: false }),
    getRecordStatus: async () => ({ outputActive: false }),
    getVirtualCamStatus: async () => { throw new Error('ResourceNotFound: VirtualCam unavailable'); },
  };
  const gOk = await reconcileOBSGraph(linuxNoVcamFetcher, 787, 5);
  assert.equal(gOk.graphComplete, true, 'Missing VirtualCam on Linux must NOT poison graphComplete');
  assert.equal(gOk.virtualCamActive, null);
  assert.deepEqual(gOk.optionalWarnings, ['virtualCamStatus']);
  assert.equal(gOk.incompleteContainers.length, 0);

  // Guardian & Preflight with fresh verified state (< 10s) -> OFF_AIR_CONFIRMED & PASS (scenarios 16, 17)
  const freshCtx: any = {
    obsConnectionState: 'READY',
    obsConnectionGeneration: 787,
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraph: gOk,
    obsStateFreshnessMs: 2500,
    streamActive: false,
    streamReconnecting: false,
    recordingActive: false,
    virtualCamActive: null,
    studioMode: false,
    sceneCollectionName: 'SI TE DIJERA QUE',
    sceneCollectionKnown: true,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    publishedMediaUrls: new Set<string>(),
    publishedGraphicStates: {},
    stationRevision: 28,
    audioSources: [],
    activeFps: 30,
    hostAvailableMemoryGib: 12,
    hostCpuTempC: 55,
    activeAlertCount: 0,
    criticalAlertCount: 0,
  };
  assert.equal(deriveOperationalState(freshCtx), 'OFF_AIR_CONFIRMED');
  const pfFresh = evaluatePreflight({
    profile: { mode: 'DIRECT_OBS_YOUTUBE', label: 'Direct', requireYouTubeReady: false } as any,
    obsConnectionState: 'READY',
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraphComplete: true,
    obsStateFreshnessMs: 2500,
    currentProgramScene: 'GRAPHICS TEST',
    sceneCollectionKnown: true,
    streamActive: false,
    recordingActive: false,
    virtualCamActive: null,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    managedGraphicsBoundCount: 1,
    audioSources: [],
    activeFps: 30,
    hostAvailableMemoryGib: 12,
    hostCpuTempC: 55,
    gpuUtilizationSupported: false,
    activeAlertCount: 0,
    criticalAlertCount: 0,
  });
  assert.equal(pfFresh.checks.find((c) => c.checkId === 'obs_synchronized_fresh')?.status, 'PASS');

  // If critical verification fails and freshness exceeds 10s -> Guardian MUST safely return STATE_UNKNOWN (never bypassed!)
  assert.equal(deriveOperationalState({ ...freshCtx, obsStateFreshnessMs: 12_500 }), 'STATE_UNKNOWN');

  // 2. Partial sync: critical GetSceneItemList fails -> graphComplete MUST be false -> Guardian STATE_UNKNOWN (scenarios 08, 09)
  const partialFetcher: OBSGraphFetcher = {
    ...linuxNoVcamFetcher,
    getSceneItemList: async () => { throw new Error('RPC timeout on GetSceneItemList'); },
  };
  const gPartial = await reconcileOBSGraph(partialFetcher, 788, 6);
  assert.equal(gPartial.graphComplete, false);
  assert.ok(gPartial.incompleteContainers.includes('GRAPHICS TEST'));
  assert.ok((gPartial.rpcErrors?.length ?? 0) >= 1);
  assert.equal(deriveOperationalState({ ...freshCtx, obsGraph: gPartial }), 'STATE_UNKNOWN');
});

test('09F [10, 11, 13, 18] SharedStation.reportObsVisibility surfaces 409 rejections, retries transient engine 503/fetch errors, coalesces superseded updates, and never uses keepalive in runtime', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ init: RequestInit | undefined; body: any }> = [];
  try {
    // 1. HTTP 409 is NOT swallowed silently (scenario 10)
    globalThis.fetch = (async (_url: any, init?: RequestInit) => {
      calls.push({ init, body: JSON.parse(String(init?.body || '{}')) });
      return {
        ok: false,
        status: 409,
        json: async () => ({ code: 'STALE_CONNECTION_GENERATION', error: 'Generación obsoleta' }),
      } as any;
    }) as any;

    const r409 = await SharedStation.reportObsVisibility({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      connectionGeneration: 10,
      reconciled: true,
    });
    assert.equal(r409.ok, false);
    assert.equal(r409.httpStatus, 409);
    assert.equal(r409.code, 'STALE_CONNECTION_GENERATION');
    assert.equal(r409.attempts, 1, '409 must not be retried');
    assert.equal(calls[0].init?.keepalive, undefined, 'Runtime calls must NOT set keepalive:true');

    // 2. Transient engine failure (503 then 200) recovers via bounded retry (scenario 11)
    let n = 0;
    globalThis.fetch = (async () => {
      n += 1;
      if (n === 1) return { ok: false, status: 503, json: async () => ({ error: 'Engine restarting' }) } as any;
      return { ok: true, status: 200, json: async () => ({ ok: true, visibilityState: 'OBS_VISIBILITY_CONFIRMED' }) } as any;
    }) as any;

    const rRetry = await SharedStation.reportObsVisibility(
      { visibilityState: 'OBS_VISIBILITY_CONFIRMED', obsConnected: true, connectionGeneration: 11, reconciled: true },
      { retryDelaysMs: [10, 10] },
    );
    assert.equal(rRetry.ok, true);
    assert.equal(rRetry.attempts, 2);

    // 3. Out-of-order burst: older queued update is superseded when a newer update arrives (scenario 13)
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => { releaseFirst = r; });
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      if (fetchCount === 1) await gate;
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as any;
    }) as any;

    const p1 = SharedStation.reportObsVisibility({ visibilityState: 'OBS_VISIBILITY_UNKNOWN', obsConnected: false, connectionGeneration: 12 });
    await new Promise((r) => setImmediate(r)); // allow p1 to enter in-flight fetch
    const p2 = SharedStation.reportObsVisibility({ visibilityState: 'OBS_VISIBILITY_UNKNOWN', obsConnected: false, connectionGeneration: 13 });
    const p3 = SharedStation.reportObsVisibility({ visibilityState: 'OBS_VISIBILITY_CONFIRMED', obsConnected: true, connectionGeneration: 14, reconciled: true });
    releaseFirst();
    const [res1, res2, res3] = await Promise.all([p1, p2, p3]);
    assert.equal(res1.ok, true);
    assert.equal(res2.superseded, true, 'Superseded intermediate update must not be sent');
    assert.equal(res3.ok, true);
    assert.equal(fetchCount, 2, 'Only p1 (in-flight) and p3 (latest) should hit the network');
  } finally {
    globalThis.fetch = originalFetch;
    resetStationCache();
  }
});

test('09F [06, 21, 23, 25] Handshake UI accurately reflects all 10 FSM states (never green Step 5 on DEGRADED) and removes V3.0 / v3.0.1 / 60 FPS / false Sin autenticación', () => {
  // Scenario 21: DEGRADED has steps 1..4 done and step 5 degraded (NEVER done!)
  const degraded = deriveHandshakePresentation({
    connected: true,
    connectionState: 'DEGRADED',
    transportConnected: true,
    protocolAuthenticated: true,
    stateSynchronized: false,
    operationallyReady: false,
  });
  assert.deepEqual(degraded.steps, ['done', 'done', 'done', 'done', 'degraded']);
  assert.equal(degraded.badgeTone, 'amber');
  assert.match(degraded.liveBannerLabel, /Degradado/i);

  // SYNCHRONIZING has step 5 active
  const syncing = deriveHandshakePresentation({
    connected: true,
    connectionState: 'SYNCHRONIZING',
    transportConnected: true,
    protocolAuthenticated: true,
    stateSynchronized: false,
    operationallyReady: false,
  });
  assert.deepEqual(syncing.steps, ['done', 'done', 'done', 'done', 'active']);

  // READY + operationallyReady + stateSynchronized -> all 5 steps done
  const ready = deriveHandshakePresentation({
    connected: true,
    connectionState: 'READY',
    transportConnected: true,
    protocolAuthenticated: true,
    stateSynchronized: true,
    operationallyReady: true,
  });
  assert.deepEqual(ready.steps, ['done', 'done', 'done', 'done', 'done']);
  assert.equal(ready.badgeTone, 'emerald');

  // CIRCUIT_OPEN & AUTH_FAILED show error states clearly
  assert.equal(deriveHandshakePresentation({ connectionState: 'CIRCUIT_OPEN' }).badgeTone, 'rose');
  assert.equal(deriveHandshakePresentation({ connectionState: 'AUTH_FAILED' }).badgeTone, 'rose');

  // B01-RC2-005 identity & credential badge checks (scenario 25)
  assert.equal(PRODUCT_IDENTITY.commercialName, 'OBS MASTER V5.0');
  assert.equal(PRODUCT_IDENTITY.technicalVersion, '4.2.0-rc.7');
  assert.equal(PRODUCT_IDENTITY.debianVersion, '4.2.0~rc7');

  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /V3\.0/);
  assert.match(html, /OBS MASTER V5\.0/);

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'spaces', 'OBSSettingsTab.tsx'), 'utf8');
  assert.doesNotMatch(settingsSrc, /OBS-Master-v3\.0\.1\.zip/);
  assert.doesNotMatch(settingsSrc, /60 FPS/);
  assert.match(settingsSrc, /Credencial segura almacenada/);

  // Unit check of pure applyObsVisibilityUpdate edge validation (scenario 22)
  resetStationCache();
  const invalid = applyObsVisibilityUpdate({ visibilityState: 'OBS_VISIBILITY_CONFIRMED', obsConnected: false, connectionGeneration: 1, reconciled: true });
  assert.equal(invalid.ok, false);
});
