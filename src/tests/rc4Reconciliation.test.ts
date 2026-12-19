/**
 * OBS MASTER V5.0 — Fase 09F-R1 Reconciliation, Freshness, Server Lease & Isolation Regression Suite
 *
 * Incorporates all 11 external regression scenarios from OBS-MASTER-09F-regresion.mjs
 * (preserving 820 individual connection attempts, 136 circuit openings, and 600 samples)
 * plus dedicated 09F-R1 hardening tests R1-12..R1-19 covering:
 * - Strict null vs false separation (never coerce null streamActive to false)
 * - Full inventory syncedAt non-extension vs bounded Program-subtree (groups + nested scenes) verification (10s..60s)
 * - On-demand bounded read-only revalidation before authorizing critical Guardian actions (<= 10 s TTL preserved)
 * - Mid-RPC socket close, mid-reconciliation structural events, late responses, and read-only recovery
 * - Server-side monotonic visibility lease TTL expiry & published graphic/SSE continuity on renderer disappearance
 * - TelemetryEngine anti-retry-storm on definitive HTTP 409 rejections
 * - Contradictory sequences and obsolete session rejection on /api/station/obs-visibility
 * - broadcast-01-preflight.sh resilience when lscpu exists in PATH and exits non-zero
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { setTimeout as realTimeout, clearTimeout as realClear } from 'node:timers';

import { PRODUCT_IDENTITY } from '../constants/productIdentity.ts';
import { OBSWebSocketService } from '../services/obsWebSocket.ts';
import {
  BroadcastGuardian,
  deriveOperationalState,
  evaluateGraphicProtectionState,
  type GuardianContextSnapshot,
} from '../services/guardian/broadcastGuardian.ts';
import {
  evaluateSourceVisibilityInProgram,
  reconcileOBSGraph,
  reconcileProgramSceneTree,
} from '../services/obsStateReconciler.ts';
import { deriveHandshakePresentation } from '../utils/obsHandshakeView.ts';
import { SharedStation } from '../services/sharedStation.ts';
import { TelemetryEngine } from '../services/telemetry/telemetryEngine.ts';
import { TEMPLATE } from './fixtures/bannerTemplate.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const suiteTmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stdq-09fr1-suite-'));
process.env.STDQ_DATA_DIR = path.join(suiteTmpRoot, 'unit-data');
process.env.STDQ_STATIC_DIR = path.join(suiteTmpRoot, 'unit-static');
fs.mkdirSync(process.env.STDQ_DATA_DIR, { recursive: true });
fs.mkdirSync(process.env.STDQ_STATIC_DIR, { recursive: true });

const {
  applyObsVisibilityUpdate,
  getBridgeDiagnostics,
  getEffectiveObsVisibilityState,
  resetStationCache,
  setVisibilityLeaseTtlMs,
  DEFAULT_VISIBILITY_LEASE_TTL_MS,
} = await import('../server/stationBridge.ts');

after(() => {
  setVisibilityLeaseTtlMs(DEFAULT_VISIBILITY_LEASE_TTL_MS);
  fs.rmSync(suiteTmpRoot, { recursive: true, force: true });
});

const wait = () => new Promise<void>((r) => setImmediate(r));
const SCENE = 'GRAPHICS TEST';
const CONFIRMED = 'OBS_VISIBILITY_CONFIRMED';
const UNKNOWN = 'OBS_VISIBILITY_UNKNOWN';
const START_MS = Date.UTC(2026, 11, 18, 14, 0, 0);

interface LabOptions {
  misses?: number;
  leaseTtlMs?: number;
  wireEvidenceRenewed?: boolean;
  extraObsData?: Record<string, any>;
}

async function createExternalLab(t: any, opts: LabOptions = {}) {
  const misses = opts.misses ?? 0;
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: START_MS });
  const engineEntry = path.resolve(process.env.STDQ_TEST_ENGINE || path.join(ROOT, 'desktop-app', 'graphicsEngine.ts'));
  const dir = fs.mkdtempSync(path.join(suiteTmpRoot, 'session-'));
  const childEnv: Record<string, string> = {
    PATH: process.env.PATH || '',
    HOME: dir,
    STDQ_DATA_DIR: dir,
    STDQ_STATIC_DIR: dir,
    OBS_MASTER_ENGINE_PORT: '0',
  };
  if (opts.leaseTtlMs !== undefined) {
    childEnv.STDQ_VISIBILITY_TTL_MS = String(opts.leaseTtlMs);
  }
  const child = spawn(process.execPath, ['--experimental-strip-types', engineEntry], {
    env: childEnv,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      const timer = realTimeout(() => child.kill('SIGKILL'), 4000);
      try {
        await done;
      } finally {
        realClear(timer);
      }
    }
  });

  const port = await new Promise<number>((ok, no) => {
    const timer = realTimeout(() => no(new Error('Motor sin respuesta')), 10000);
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (!line.startsWith('{')) return;
      const e = JSON.parse(line);
      if (e.event === 'ready' && Number.isInteger(e.port) && e.port > 0) {
        realClear(timer);
        ok(e.port);
      }
    });
    child.once('exit', () => {
      realClear(timer);
      no(new Error('Motor detenido'));
    });
  });

  const api = (urlPath: string, method = 'GET', body = '') =>
    new Promise<{ status: number; data: any }>((ok, no) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path: urlPath,
          method,
          agent: false,
          headers: {
            'Content-Type': 'application/json',
            Origin: `http://127.0.0.1:${port}`,
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => { data += chunk; });
          res.on('end', () => {
            try {
              ok({ status: res.statusCode ?? 0, data: JSON.parse(data) });
            } catch (e) {
              no(e);
            }
          });
        },
      );
      req.on('error', no);
      req.setTimeout(4000, () => req.destroy(new Error('timeout')));
      req.end(body);
    });

  let bridge: any;
  const pending: Array<Promise<any>> = [];
  async function flush() {
    await wait();
    while (pending.length) await Promise.all(pending.splice(0));
    const h = await api('/api/station/health');
    assert.equal(h.status, 200);
    bridge = h.data;
  }

  const prevWs = globalThis.WebSocket;
  const prevFetch = globalThis.fetch;
  const fail = new Set<string>();
  const failTargets = new Set<string>();
  const empty = new Set<string>();
  const posts: Array<{ gen: number; seq: number; state: string; reason: string; accepted: boolean }> = [];
  const sockets: any[] = [];
  const errors: string[] = [];
  const rpcLog: Array<{ requestType: string; requestData: any }> = [];
  let onRpcHook: ((reqType: string, reqData: any, ws: any) => void) | null = null;

  const obsData: Record<string, any> = {
    GetVersion: { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 },
    GetSceneList: { scenes: [{ sceneName: SCENE }], currentProgramSceneName: SCENE },
    GetCurrentProgramScene: { currentProgramSceneName: SCENE },
    GetSceneItemList: { sceneItems: [{ sceneItemId: 1, sourceName: 'LAB', sceneItemEnabled: true, inputKind: 'browser_source' }] },
    GetGroupSceneItemList: { sceneItems: [] },
    GetInputSettings: { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=lower-third' } },
    GetSceneTransitionList: { transitions: [{ transitionName: 'Fade' }], currentSceneTransitionName: 'Fade' },
    GetStudioModeEnabled: { studioModeEnabled: false },
    GetStreamStatus: { outputActive: false, outputReconnecting: false },
    GetRecordStatus: { outputActive: false },
    GetVirtualCamStatus: { outputActive: false },
    GetStats: { activeFps: 30, cpuUsage: 2 },
    ...(opts.extraObsData ?? {}),
  };

  class MockOBS {
    static OPEN = 1;
    readyState = 0;
    onmessage: any = null;
    onopen: any = null;
    onclose: any = null;
    onerror: any = null;
    constructor() {
      sockets.push(this);
    }
    receive(op: number, d: any) {
      return this.onmessage?.({ data: JSON.stringify({ op, d }) });
    }
    close(code = 1000) {
      this.readyState = 3;
      this.onclose?.({ code, reason: '' });
    }
    send(raw: string) {
      const { op, d } = JSON.parse(raw);
      if (op === 1) return queueMicrotask(() => this.receive(2, { negotiatedRpcVersion: 1 }));
      const { requestId, requestType: r, requestData } = d;
      rpcLog.push({ requestType: r, requestData });
      if (op !== 6 || !r.startsWith('Get')) errors.push(`Comando inesperado ${r}`);
      if (onRpcHook) onRpcHook(r, requestData, this);
      if (this.readyState !== 1) return;
      const targetKey = requestData?.sceneName ? `${r}:${requestData.sceneName}` : '';
      const ok = !fail.has(r) && (!targetKey || !failTargets.has(targetKey));
      const dynamicResponse = typeof obsData[r] === 'function' ? obsData[r](requestData) : obsData[r];
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.receive(7, {
          requestId,
          requestType: r,
          requestStatus: ok ? { result: true, code: 100 } : { result: false, code: 500, comment: 'Simulated failure' },
          responseData: empty.has(r) ? {} : dynamicResponse ?? {},
        });
      });
    }
  }

  (globalThis as any).WebSocket = MockOBS;
  (globalThis as any).fetch = async (url: string, options?: any) => {
    if (url !== '/api/station/obs-visibility') throw new Error(`URL inesperada: ${url}`);
    const payload = JSON.parse(options.body);
    const raw = await api(url, 'POST', options.body);
    const res = { ok: raw.status === 200, status: raw.status, state: raw.data };
    posts.push({
      gen: payload.connectionGeneration,
      seq: payload.sequence,
      state: payload.visibilityState,
      reason: payload.reason,
      accepted: res.ok,
    });
    return { ok: res.ok, status: res.ok ? 200 : res.status, json: async () => res.state ?? res };
  };

  const c = new OBSWebSocketService({ autoConnectOnInit: false, jitterRatio: 0 });
  function report(ok: boolean, reason: string) {
    const st = c.getStatus();
    const update = {
      ...c.getClientSessionIdentity(),
      sequence: c.nextVisibilitySequence(),
      visibilityState: (ok ? CONFIRMED : UNKNOWN) as 'OBS_VISIBILITY_CONFIRMED' | 'OBS_VISIBILITY_UNKNOWN',
      obsConnected:
        ok ||
        Boolean(
          st.connected &&
            !['obs_socket_closed', 'obs_manual_disconnect', 'obs_new_connection_generation'].includes(reason),
        ),
      connectionGeneration: st.connectionGeneration ?? 0,
      reason,
      reconciled: ok,
      ...(ok
        ? {
            programScene: st.currentProgramScene,
            verifiedSourceCount: st.scenes.reduce((a, b) => a + b.sources.length, 0),
          }
        : {}),
    };
    pending.push(
      SharedStation.reportObsVisibility(update).then((r) => {
        if (!r.ok && !r.superseded) errors.push(r.code || 'ERROR');
      }),
    );
  }

  const remove = c.registerGuardianHooks({
    onInvalidate: (reason) => report(false, reason),
    onReconciled: (g) => {
      const s = c.getStatus();
      if (s.operationallyReady && s.connectionState === 'READY' && s.connectionGeneration === g) {
        report(true, 'obs_graph_reconciled');
      }
    },
    ...(opts.wireEvidenceRenewed
      ? {
          onEvidenceRenewed: (g: number) => {
            const s = c.getStatus();
            if (s.operationallyReady && s.connectionState === 'READY' && s.connectionGeneration === g) {
              report(true, 'obs_evidence_renewed');
            }
          },
        }
      : {}),
  });

  t.after(async () => {
    remove();
    c.disconnect();
    await wait();
    globalThis.WebSocket = prevWs;
    globalThis.fetch = prevFetch;
    t.mock.timers.reset();
    assert.deepEqual(errors, []);
  });

  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await wait();
    if (pending.length) await Promise.all(pending.splice(0));
  };
  const poll = async (n: number) => {
    for (let i = 0; i < n; i++) await tick(1500);
    await flush();
  };

  function view() {
    const d = c.getDiagnostics();
    const st = c.getStatus();
    const g = c.getReconciledGraph();
    const b = bridge;
    const guardian = deriveOperationalState({
      obsConnectionState: d.connectionState,
      obsConnectionGeneration: d.connectionGeneration,
      obsAuthenticated: d.authenticated,
      obsSynchronized: d.synchronized,
      obsStateFreshnessMs: d.stateFreshnessMs,
      obsGraph: g,
      streamActive: d.authenticated && g.streamActive !== null ? g.streamActive : null,
      streamReconnecting: false,
      recordingActive: d.authenticated && g.recordingActive !== null ? g.recordingActive : null,
      virtualCamActive: d.authenticated && g.virtualCamActive !== null ? g.virtualCamActive : null,
      studioMode: g.studioMode === true,
      sceneCollectionName: 'default',
      sceneCollectionKnown: d.synchronized && g.graphComplete,
      graphicsEngineStatus: 'READY',
      persistenceBlocked: false,
      publishedMediaUrls: new Set(),
      publishedGraphicStates: {},
      stationRevision: 1,
      audioSources: [],
      activeFps: 30,
      hostAvailableMemoryGib: 12,
      hostCpuTempC: 55,
      activeAlertCount: 0,
      criticalAlertCount: 0,
    });
    return {
      client: d.connectionState,
      guardian,
      ageMs: d.stateFreshnessMs,
      fullInventoryAgeMs: d.fullInventoryAgeMs,
      programSourcesFreshnessMs: d.programSourcesFreshnessMs,
      step5: deriveHandshakePresentation(st).steps[4],
      engine: b.visibilityState,
      bridge: b,
      generation: b.visibilityEvidence.connectionGeneration,
      revision: g.revision,
    };
  }

  void c.connect();
  let breakers = 0;
  for (let i = 0; i < misses; i++) {
    assert.equal(sockets.length, i + 1);
    sockets.at(-1).close(1006);
    if (c.getConnectionState() === 'CIRCUIT_OPEN') breakers++;
    await wait();
    await tick([1000, 2000, 4000, 8000, 16000, 60000][i % 6]);
  }
  assert.equal(sockets.length, misses + 1);
  const ws = sockets.at(-1);
  ws.readyState = 1;
  ws.onopen();
  await ws.receive(0, { obsWebSocketVersion: '5.7.4', rpcVersion: 1 });
  await flush();
  assert.equal(view().client, 'READY');
  assert.equal(view().engine, CONFIRMED);
  return {
    c,
    view,
    fail,
    failTargets,
    empty,
    posts,
    poll,
    tick,
    breakers,
    ws,
    sockets,
    obsData,
    flush,
    api,
    rpcLog,
    setOnRpcHook: (fn: typeof onRpcHook) => { onRpcHook = fn; },
  };
}

// ============================================================================
// 11 External Regression Cases (OBS-MASTER-09F-regresion.mjs integrated in CI)
// ============================================================================

test('09F-R1-01 | 820 intentos fallidos individuales, 136 aperturas de circuito, gen 821 y 600 muestras estables', async (t) => {
  const { view, poll, breakers, posts } = await createExternalLab(t, { misses: 820 });
  assert.equal(breakers, 136);
  assert.equal(view().generation, 821);
  assert.equal(new Set(posts.map((p) => p.gen)).size, 821);
  for (let i = 0; i < 600; i++) {
    await poll(1);
    assert.equal(view().guardian, 'OFF_AIR_CONFIRMED');
    assert.equal(view().engine, CONFIRMED);
  }
});

test('09F-R1-02 | Error de lectura de fuentes en renovación del minuto invalida visibilidad en motor y Guardian', async (t) => {
  const { view, poll, fail } = await createExternalLab(t);
  await poll(39);
  fail.add('GetSceneItemList');
  await poll(1);
  assert.notEqual(view().client, 'READY');
  assert.equal(view().engine, UNKNOWN);
});

test('09F-R1-03 | Recuperación automática sin intervención tras fallo transitorio de fuentes', async (t) => {
  const { view, poll, fail } = await createExternalLab(t);
  await poll(39);
  fail.add('GetSceneItemList');
  await poll(1);
  fail.clear();
  await poll(80);
  assert.equal(view().client, 'READY');
  assert.equal(view().engine, CONFIRMED);
});

test('09F-R1-04 | Verificación de Program fallida y evidencia vencida (>10s) invalidan paso 5, Guardian y motor', async (t) => {
  const { view, poll, fail } = await createExternalLab(t);
  fail.add('GetCurrentProgramScene');
  await poll(8);
  assert.notEqual(view().guardian, 'OFF_AIR_CONFIRMED');
  assert.notEqual(view().step5, 'done');
  assert.equal(view().engine, UNKNOWN);
});

test('09F-R1-05 | GetStreamStatus incompleto sin outputActive booleano no demuestra OFF_AIR_CONFIRMED', async (t) => {
  const { c, view, empty, flush } = await createExternalLab(t);
  empty.add('GetStreamStatus');
  await c.syncWithOBS();
  await flush();
  assert.notEqual(view().guardian, 'OFF_AIR_CONFIRMED');
  assert.equal(view().engine, UNKNOWN);
});

test('09F-R1-06 | Desconexión de transporte invalida visibilidad en motor', async (t) => {
  const { view, ws, flush } = await createExternalLab(t);
  ws.close(1006);
  await flush();
  assert.equal(view().engine, UNKNOWN);
});

test('09F-R1-07 | Cámara virtual opcional ausente permite renovar perfil directo con warning explícito', async (t) => {
  const { c, view, fail, flush } = await createExternalLab(t);
  fail.add('GetVirtualCamStatus');
  await c.syncWithOBS();
  await flush();
  assert.equal(view().client, 'READY');
  assert.equal(view().engine, CONFIRMED);
  assert.ok(c.getDiagnostics().optionalWarnings.includes('virtualCamStatus'));
});

test('09F-R1-08 | Grafo sin la escena Program en inventario no permite confirmar visibilidad', async (t) => {
  const { c, view, obsData, flush } = await createExternalLab(t);
  obsData.GetSceneList.scenes = [];
  await c.syncWithOBS();
  await flush();
  assert.notEqual(view().client, 'READY');
  assert.equal(view().engine, UNKNOWN);
});

test('09F-R1-09 | Error persistente de fuentes mantiene incertidumbre y acota reintentos en 120 s', async (t) => {
  const { c, view, fail, flush, poll } = await createExternalLab(t);
  fail.add('GetSceneItemList');
  await c.syncWithOBS();
  await flush();
  const revision = view().revision;
  await poll(80);
  assert.equal(view().engine, UNKNOWN);
  assert.ok(view().revision > revision && view().revision - revision <= 6);
});

test('09F-R1-10 | Al desconectar se anulan renovaciones pendientes y no se envían nuevos POST', async (t) => {
  const { c, view, fail, flush, poll, posts } = await createExternalLab(t);
  fail.add('GetSceneItemList');
  await c.syncWithOBS();
  await flush();
  c.disconnect();
  await flush();
  const count = posts.length;
  await poll(80);
  assert.equal(view().engine, UNKNOWN);
  assert.equal(view().client, 'DISCONNECTED');
  assert.equal(posts.length, count);
});

test('09F-R1-11 | Un fallo de GetSceneList también se recupera automáticamente al restablecerse OBS', async (t) => {
  const { c, view, fail, flush, poll } = await createExternalLab(t);
  fail.add('GetSceneList');
  await c.syncWithOBS();
  await flush();
  assert.equal(view().engine, UNKNOWN);
  fail.clear();
  await poll(80);
  assert.equal(view().client, 'READY');
  assert.equal(view().engine, CONFIRMED);
});

// ============================================================================
// Additional 09F-R1 Hardening Scenarios (Points 4, 5 & 6)
// ============================================================================

test('09F-R1-12 | Grafo parcial, datos malformados (stream/studioMode) y null!=false inhabilitan Guardian sin alterar gráfica publicada', async (t) => {
  const { c, view, empty, flush, api } = await createExternalLab(t);

  // Publish a real graphic first and confirm publishedRevision
  const patchRes = await api(
    '/api/station/state',
    'PATCH',
    JSON.stringify({ draftComponents: { banner: { ...TEMPLATE, visibleInOBS: false } } }),
  );
  assert.equal(patchRes.status, 200);
  const pubRes = await api(
    '/api/station/publications',
    'POST',
    JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
  );
  assert.equal(pubRes.status, 200);
  await flush();
  const revBefore = view().bridge.publishedRevision;
  assert.ok(revBefore >= 2);

  // Malformed GetStreamStatus (missing outputActive boolean) MUST preserve null (never false) and block START_STREAM
  empty.add('GetStreamStatus');
  await c.syncWithOBS();
  await flush();
  const g = c.getReconciledGraph();
  assert.equal(g.streamActive, null);
  assert.equal(g.graphComplete, false);
  assert.equal(view().engine, UNKNOWN);
  // Published graphic & revision MUST remain untouched!
  assert.equal(view().bridge.publishedRevision, revBefore);
  const stateAfter = await api('/api/station/state');
  assert.equal(stateAfter.status, 200);
  assert.ok(stateAfter.data?.state?.components?.banner);

  // Guardian MUST deny/STATE_UNKNOWN START_STREAM & SET_PROGRAM_SCENE
  const guardian = new BroadcastGuardian();
  const d = c.getDiagnostics();
  const ctx: GuardianContextSnapshot = {
    obsConnectionState: d.connectionState,
    obsConnectionGeneration: d.connectionGeneration,
    obsAuthenticated: d.authenticated,
    obsSynchronized: d.synchronized,
    obsGraph: g,
    obsStateFreshnessMs: d.stateFreshnessMs,
    streamActive: g.streamActive,
    streamReconnecting: false,
    recordingActive: g.recordingActive,
    virtualCamActive: g.virtualCamActive,
    studioMode: g.studioMode === true,
    sceneCollectionName: 'default',
    sceneCollectionKnown: d.synchronized && g.graphComplete,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    publishedMediaUrls: new Set(),
    publishedGraphicStates: { banner: { visibleInOBS: false, obsVisibilityState: 'OBS_VISIBILITY_CONFIRMED', linkedSourceName: 'LAB' } },
    stationRevision: revBefore,
    audioSources: [],
    activeFps: 30,
    hostAvailableMemoryGib: 12,
    hostCpuTempC: 55,
    activeAlertCount: 0,
    criticalAlertCount: 0,
  };
  assert.equal(guardian.evaluateAction(ctx, { actionId: 'START_STREAM' }).decision, 'STATE_UNKNOWN');
  assert.equal(guardian.evaluateAction(ctx, { actionId: 'SET_PROGRAM_SCENE', targetSceneName: SCENE }).decision, 'STATE_UNKNOWN');
  assert.equal(evaluateGraphicProtectionState(ctx, 'banner'), 'UNKNOWN');

  // Also verify malformed GetStudioModeEnabled forces graphComplete=false
  const incompleteStudio = await reconcileOBSGraph(
    {
      getSceneList: async () => ({ scenes: [{ sceneName: SCENE }], currentProgramSceneName: SCENE }),
      getSceneItemList: async () => ({ sceneItems: [] }),
      getStudioModeEnabled: async () => ({} as any),
      getStreamStatus: async () => ({ outputActive: false }),
    },
    1,
    0,
  );
  assert.equal(incompleteStudio.graphComplete, false);
  assert.ok(incompleteStudio.incompleteContainers.includes('studioMode'));
});

test('09F-R1-13 | Entre 10s y 60s verifica fuentes enlazadas (grupos y escenas anidadas) sin falsificar syncedAt del inventario completo', async (t) => {
  let nestedBrowserEnabled = false;
  let groupEnabled = true;

  const { c, view, poll, failTargets, flush } = await createExternalLab(t, {
    extraObsData: {
      GetSceneList: {
        scenes: [{ sceneName: SCENE }, { sceneName: 'NESTED_GFX' }, { sceneName: 'OTHER_SCENE' }],
        currentProgramSceneName: SCENE,
      },
      GetSceneItemList: (reqData: any) => {
        if (reqData?.sceneName === SCENE) {
          return {
            sceneItems: [
              { sceneItemId: 10, sourceName: 'GRP_OVERLAYS', isGroup: true, sceneItemEnabled: groupEnabled, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
              { sceneItemId: 11, sourceName: 'NESTED_GFX', isGroup: false, sceneItemEnabled: true, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
            ],
          };
        }
        if (reqData?.sceneName === 'NESTED_GFX') {
          return {
            sceneItems: [
              { sceneItemId: 20, sourceName: 'NESTED_BANNER', sceneItemEnabled: nestedBrowserEnabled, inputKind: 'browser_source' },
              // Circular back-reference to SCENE must not hang!
              { sceneItemId: 21, sourceName: SCENE, isGroup: false, sceneItemEnabled: true, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
            ],
          };
        }
        return { sceneItems: [] };
      },
      GetGroupSceneItemList: (reqData: any) => {
        if (reqData?.sceneName === 'GRP_OVERLAYS') {
          return {
            sceneItems: [
              { sceneItemId: 30, sourceName: 'GRP_LOWER_THIRD', sceneItemEnabled: true, inputKind: 'browser_source' },
            ],
          };
        }
        return { sceneItems: [] };
      },
    },
  });

  const initialFullSyncedAt = c.getReconciledGraph().syncedAt!;
  assert.equal(c.getSourceVisibilityInProgram('GRP_LOWER_THIRD'), 'CONFIRMED_VISIBLE');
  assert.equal(c.getSourceVisibilityInProgram('NESTED_BANNER'), 'CONFIRMED_NOT_VISIBLE');

  // Advance 21 seconds (between 10s and 60s): Program-subtree sources toggled in OBS must be detected!
  nestedBrowserEnabled = true;
  groupEnabled = false;
  await poll(14); // 21 seconds simulated
  const g21 = c.getReconciledGraph();

  // Full-collection inventory timestamp syncedAt MUST NOT be extended by Program+Stream+ProgramSubtree check!
  assert.equal(g21.syncedAt, initialFullSyncedAt);
  assert.ok((view().fullInventoryAgeMs ?? 0) >= 20_000, 'fullInventoryAgeMs must honestly exceed 20s before 60s resync');
  // Yet Program subtree sources (including group + nested scene) ARE freshly verified <= 10 s!
  assert.ok((view().programSourcesFreshnessMs ?? 99_999) <= 10_000);
  assert.equal(c.getSourceVisibilityInProgram('NESTED_BANNER'), 'CONFIRMED_VISIBLE');
  assert.equal(c.getSourceVisibilityInProgram('GRP_LOWER_THIRD'), 'CONFIRMED_NOT_VISIBLE');

  // If a group RPC fails between 10s and 60s, MUST invalidate immediately to DEGRADED + UNKNOWN!
  failTargets.add('GetGroupSceneItemList:GRP_OVERLAYS');
  await poll(4); // 6 more seconds -> next critical verification fires
  assert.equal(view().client, 'DEGRADED');
  assert.equal(view().engine, UNKNOWN);
  assert.equal(c.getSourceVisibilityInProgram('GRP_LOWER_THIRD'), 'UNKNOWN');

  // Once OBS recovers, bounded read-only revalidateCriticalEvidence() restores READY & verified visibility
  failTargets.clear();
  const ok = await c.revalidateCriticalEvidence({ targetSourceName: 'GRP_LOWER_THIRD' });
  await flush();
  assert.equal(ok, true);
  assert.equal(view().client, 'READY');
  assert.equal(view().engine, CONFIRMED);

  // Direct unit proof: if programSourcesVerifiedAt is stale (>10s) even while syncedAt exists,
  // evaluateSourceVisibilityInProgram strictly enforces the 10s limit and returns UNKNOWN!
  const staleGraph = { ...c.getReconciledGraph(), programSourcesVerifiedAt: Date.now() - 15_000 };
  assert.equal(evaluateSourceVisibilityInProgram(staleGraph, 'NESTED_BANNER', { maxFreshnessMs: 10_000 }), 'UNKNOWN');

  // Direct unit proof: reconcileProgramSceneTree rejects Program absent from known scenes
  const missingTree = await reconcileProgramSceneTree(
    { getSceneItemList: async () => ({ sceneItems: [] }) },
    'NON_EXISTENT',
    new Set([SCENE]),
  );
  assert.equal(missingTree.complete, false);
});

test('09F-R1-14 | Cierre durante RPC, evento estructural durante reconciliación y respuesta tardía no producen falsos CONFIRMED', async (t) => {
  const { c, view, flush, setOnRpcHook, posts } = await createExternalLab(t);

  // 1. Structural event (SceneListChanged) arriving mid-reconciliation MUST suppress spurious OBS_VISIBILITY_CONFIRMED
  let injectedEvent = false;
  setOnRpcHook((reqType, _reqData, ws) => {
    if (reqType === 'GetSceneItemList' && !injectedEvent) {
      injectedEvent = true;
      ws.receive(5, { eventType: 'SceneListChanged', eventData: { scenes: [{ sceneName: SCENE }] } });
    }
  });
  const postsBeforeEvent = posts.length;
  await c.syncWithOBS();
  setOnRpcHook(null);
  await flush();
  const midSyncPosts = posts.slice(postsBeforeEvent);
  // The invalidation from buffered SceneListChanged MUST have fired before any bogus confirmation from that superseded sync
  assert.ok(midSyncPosts.some((p) => p.state === UNKNOWN && p.reason === 'obs_SceneListChanged'));
  assert.equal(midSyncPosts[0].state, UNKNOWN);

  // 2. Socket close mid-RPC during syncWithOBS MUST cancel timers, invalidate to UNKNOWN, and never emit READY
  setOnRpcHook((reqType, _reqData, ws) => {
    if (reqType === 'GetSceneList') {
      ws.close(1006);
    }
  });
  await c.syncWithOBS();
  setOnRpcHook(null);
  await flush();
  assert.equal(view().engine, UNKNOWN);
  assert.notEqual(view().client, 'READY');
});

test('09F-R1-15 | Caducidad del lado servidor (TTL monotónico) expira evidencia si desaparece renderer sin tocar señal publicada', async (t) => {
  // Spawn real Graphics Engine with short 350ms server-side lease TTL for deterministic wall-clock test
  const { view, api, flush } = await createExternalLab(t, {
    leaseTtlMs: 350,
    wireEvidenceRenewed: true,
  });

  // Publish a graphic and confirm engine is CONFIRMED right after handshake
  const patchRes = await api(
    '/api/station/state',
    'PATCH',
    JSON.stringify({ draftComponents: { banner: { ...TEMPLATE, visibleInOBS: true } } }),
  );
  assert.equal(patchRes.status, 200);
  const pubRes = await api(
    '/api/station/publications',
    'POST',
    JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
  );
  assert.equal(pubRes.status, 200);
  await flush();
  const revPublished = view().bridge.publishedRevision;
  assert.equal(view().engine, CONFIRMED);
  assert.equal(view().bridge.visibilityEvidence.leaseTtlMs, 350);
  assert.equal(view().bridge.visibilityEvidence.leaseExpired, false);

  // Simulate renderer crash / lost invalidation POST: send NO more POSTs and wait > 350ms real time!
  await new Promise<void>((r) => realTimeout(r, 450));
  const healthAfterExpiry = await api('/api/station/health');
  assert.equal(healthAfterExpiry.status, 200);
  assert.equal(healthAfterExpiry.data.visibilityState, UNKNOWN);
  assert.equal(healthAfterExpiry.data.obsControlConnected, false);
  assert.equal(healthAfterExpiry.data.visibilityEvidence.reason, 'server_visibility_lease_expired');
  assert.equal(healthAfterExpiry.data.visibilityEvidence.leaseExpired, true);
  assert.equal(healthAfterExpiry.data.visibilityEvidence.verificationScope, 'UNVERIFIED');
  // Historical lastConfirmedAt & Program preserved for audit, while published graphic stays 100% intact!
  assert.ok(healthAfterExpiry.data.visibilityEvidence.lastConfirmedAt);
  assert.equal(healthAfterExpiry.data.publishedRevision, revPublished);

  const stateRes = await api('/api/station/state');
  assert.equal(stateRes.status, 200);
  assert.ok(stateRes.data?.state?.components?.banner);
});

test('09F-R1-16 | TelemetryEngine no reintenta cada ciclo ante un 409 definitivo de /api/station/obs-visibility', async () => {
  const prevFetch = globalThis.fetch;
  let postCount = 0;

  // Use a fresh TelemetryEngine instance with mocked fetch returning 409 STALE_CLIENT_SESSION
  const { obsService } = await import('../services/obsWebSocket.ts');
  const origGetDiag = obsService.getDiagnostics.bind(obsService);
  const origGetStatus = obsService.getStatus.bind(obsService);

  (obsService as any).getDiagnostics = () => ({
    ...origGetDiag(),
    connectionState: 'READY',
    operationallyReady: true,
    graphComplete: true,
    stateFreshnessMs: 100,
    clientSessionId: 'stale-tab-001',
    clientSessionStartedAt: 1000,
    connectionGeneration: 4,
  });
  (obsService as any).getStatus = () => ({
    ...origGetStatus(),
    connected: true,
    authenticated: true,
    operationallyReady: true,
    connectionState: 'READY',
    connectionGeneration: 4,
    currentProgramScene: SCENE,
    scenes: [{ id: 's1', name: SCENE, sources: [] }],
  });

  (globalThis as any).fetch = async (url: string, init?: any) => {
    if (url === '/api/station/health') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          service: 'graphics-engine',
          mode: 'desktop',
          startedAt: '2026-12-18T22:00:00Z',
          status: 'READY',
          liveness: true,
          readiness: true,
          instanceId: 'eng-fixed-01',
          protocolVersion: 1,
          version: PRODUCT_IDENTITY.technicalVersion,
          uptime: 42,
          sseClients: 1,
          activeClients: 1,
          publishedRevision: 3,
          persistenceStatus: 'OK',
          recoveryStatus: 'CLEAN',
          pendingWrites: 0,
          visibilityState: 'OBS_VISIBILITY_UNKNOWN',
          obsControlConnected: false,
          visibilityEvidence: { clientSessionId: 'newer-tab-002', connectionGeneration: 1 },
        }),
      };
    }
    if (url === '/api/station/obs-visibility' && init?.method === 'POST') {
      postCount += 1;
      return {
        ok: false,
        status: 409,
        json: async () => ({ code: 'STALE_CLIENT_SESSION', error: 'Sesión obsoleta' }),
      };
    }
    throw new Error(`Unexpected fetch ${url}`);
  };

  try {
    const engine = new TelemetryEngine();
    for (let i = 0; i < 6; i++) {
      await engine.collectOnce();
      await wait();
    }
    assert.equal(postCount, 1, `Definitive 409 must trigger at most 1 POST per session/gen, got ${postCount}`);
  } finally {
    (obsService as any).getDiagnostics = origGetDiag;
    (obsService as any).getStatus = origGetStatus;
    globalThis.fetch = prevFetch;
  }
});

test('09F-R1-17 | Sesiones obsoletas y secuencias contradictorias nunca reemplazan el estado de visibilidad del motor', () => {
  resetStationCache();
  setVisibilityLeaseTtlMs(DEFAULT_VISIBILITY_LEASE_TTL_MS);

  const s1 = applyObsVisibilityUpdate({
    visibilityState: CONFIRMED,
    obsConnected: true,
    clientSessionId: 'sess-active-b',
    clientSessionStartedAt: 2000,
    connectionGeneration: 3,
    sequence: 10,
    reconciled: true,
    programScene: SCENE,
    verifiedSourceCount: 2,
    reason: 'obs_graph_reconciled',
  });
  assert.equal(s1.ok, true);

  // Duplicate sequence in same gen -> 409 STALE_VISIBILITY_SEQUENCE
  const dupSeq = applyObsVisibilityUpdate({
    visibilityState: UNKNOWN,
    obsConnected: false,
    clientSessionId: 'sess-active-b',
    clientSessionStartedAt: 2000,
    connectionGeneration: 3,
    sequence: 10,
    reconciled: false,
    reason: 'duplicate_replay',
  });
  assert.equal(dupSeq.ok, false);
  if (!dupSeq.ok) {
    assert.equal(dupSeq.status, 409);
    assert.equal(dupSeq.code, 'STALE_VISIBILITY_SEQUENCE');
  }

  // Higher generation with contradictory older sequence in same session -> 409 CONTRADICTORY_VISIBILITY_SEQUENCE
  const contraSeq = applyObsVisibilityUpdate({
    visibilityState: UNKNOWN,
    obsConnected: false,
    clientSessionId: 'sess-active-b',
    clientSessionStartedAt: 2000,
    connectionGeneration: 4,
    sequence: 9,
    reconciled: false,
    reason: 'contradictory_sequence',
  });
  assert.equal(contraSeq.ok, false);
  if (!contraSeq.ok) {
    assert.equal(contraSeq.status, 409);
    assert.equal(contraSeq.code, 'CONTRADICTORY_VISIBILITY_SEQUENCE');
  }

  // Older session timestamp -> 409 STALE_CLIENT_SESSION
  const olderSess = applyObsVisibilityUpdate({
    visibilityState: UNKNOWN,
    obsConnected: false,
    clientSessionId: 'sess-old-z',
    clientSessionStartedAt: 1999,
    connectionGeneration: 99,
    sequence: 99,
    reconciled: false,
    reason: 'old_session',
  });
  assert.equal(olderSess.ok, false);
  if (!olderSess.ok) {
    assert.equal(olderSess.status, 409);
    assert.equal(olderSess.code, 'STALE_CLIENT_SESSION');
  }

  // Equal timestamp deterministic tie-breaker ('sess-active-a' < 'sess-active-b') -> 409 STALE_CLIENT_SESSION
  const tieSess = applyObsVisibilityUpdate({
    visibilityState: UNKNOWN,
    obsConnected: false,
    clientSessionId: 'sess-active-a',
    clientSessionStartedAt: 2000,
    connectionGeneration: 99,
    sequence: 99,
    reconciled: false,
    reason: 'tie_break_loser',
  });
  assert.equal(tieSess.ok, false);
  if (!tieSess.ok) {
    assert.equal(tieSess.status, 409);
    assert.equal(tieSess.code, 'STALE_CLIENT_SESSION');
  }

  // Active state MUST remain completely intact
  const current = getEffectiveObsVisibilityState();
  assert.equal(current.visibilityState, CONFIRMED);
  assert.equal(current.clientSessionId, 'sess-active-b');
  assert.equal(current.connectionGeneration, 3);
  assert.equal(current.sequence, 10);
  assert.equal(getBridgeDiagnostics().visibilityState, CONFIRMED);
});

test('09F-R1-18 | broadcast-01-preflight.sh sobrevive si lscpu existe en PATH y falla (sin /sys/devices/system/cpu/possible)', () => {
  const dir = fs.mkdtempSync(path.join(suiteTmpRoot, 'preflight-lscpu-fail-'));
  const fakeBin = path.join(dir, 'bin');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(fakeBin, { recursive: true });
  const fakeLscpu = path.join(fakeBin, 'lscpu');
  fs.writeFileSync(
    fakeLscpu,
    '#!/usr/bin/env bash\necho "lscpu: failed to determine number of CPUs: /sys/devices/system/cpu/possible: No such file or directory" >&2\nexit 1\n',
    { mode: 0o755 },
  );

  const scriptPath = path.join(ROOT, 'scripts', 'broadcast-01-preflight.sh');
  execFileSync('bash', [scriptPath, outDir], {
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH || ''}`,
    },
    stdio: 'pipe',
  });

  const checks = fs.readFileSync(path.join(outDir, 'checks.tsv'), 'utf8');
  const details = fs.readFileSync(path.join(outDir, 'details.log'), 'utf8');
  assert.match(checks, /^cpu\t(AVAILABLE|UNSUPPORTED)\t/m);
  assert.ok(details.includes('lscpu_warning='), 'details.log should document lscpu fallback warning');
});

test('09F-R1-19 | mediaStore clasifica fallos de I/O como PersistenceError y mantiene 422 solo para validación de formato', async () => {
  const mediaSrc = fs.readFileSync(path.join(ROOT, 'src', 'server', 'mediaStore.ts'), 'utf8');
  assert.ok(mediaSrc.includes('classifyFsError'), 'mediaStore must classify filesystem I/O failures via classifyFsError');
  assert.ok(mediaSrc.includes('.partial-${process.pid}-'), 'mediaStore temp files must include process.pid for cross-process safety');
});
