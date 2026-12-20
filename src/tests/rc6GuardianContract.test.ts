/**
 * OBS MASTER V5.0 — Fase 09H-R1 (RC.6) Strict Desktop v1 Health Contract,
 * RECOVERY_LOCKED Separation, Data Profile Coherence, Confirm-Time Live OBS
 * Revalidation & Direct RC.4 -> RC.6 Upgrade Compatibility Suite.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { PRODUCT_IDENTITY } from '../constants/productIdentity.ts';
import {
  TelemetryEngine,
  GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
} from '../services/telemetry/telemetryEngine.ts';
import { evaluatePreflight } from '../services/guardian/preflightEngine.ts';
import {
  BroadcastGuardian,
  type GuardianContextSnapshot,
} from '../services/guardian/broadcastGuardian.ts';
import { DIRECT_OBS_YOUTUBE_PROFILE } from '../services/guardian/guardianTypes.ts';
import { createEmptyReconciledGraph } from '../services/obsStateReconciler.ts';
import { OBSWebSocketService } from '../services/obsWebSocket.ts';
import { AlertEngine } from '../services/telemetry/alertEngine.ts';
import { computePayloadChecksum } from '../server/persistenceSchema.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stdq-09hr1-suite-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeHealthPayload(overrides: Record<string, unknown> = {}) {
  return {
    service: 'graphics-engine',
    status: 'READY',
    instanceId: 'eng-09hr1-a',
    dataDirHash: 'a1b2c3d4e5f60718',
    epoch: 'epoch-09hr1-001',
    mode: 'desktop',
    ok: true,
    version: PRODUCT_IDENTITY.technicalVersion,
    protocolVersion: 1,
    readiness: true,
    liveness: true,
    uptime: 42.5,
    startedAt: '2026-12-18T22:00:00.000Z',
    persistenceStatus: 'OK',
    recoveryStatus: 'CLEAN',
    pendingWrites: 0,
    publishedRevision: 31,
    sseClients: 1,
    ...overrides,
  };
}

function makeReadyGuardianContext(overrides?: Partial<GuardianContextSnapshot>): GuardianContextSnapshot {
  const graph = createEmptyReconciledGraph(31);
  graph.currentProgramScene = 'GRAPHICS TEST';
  graph.currentPreviewScene = 'PREVIEW';
  graph.graphComplete = true;
  graph.synchronized = true;
  graph.stale = false;
  graph.revision = 5;
  graph.syncedAt = Date.now();
  graph.programSourcesVerifiedAt = graph.syncedAt;
  graph.streamActive = false;
  graph.videoSettings = {
    baseWidth: 1920,
    baseHeight: 1080,
    outputWidth: 1920,
    outputHeight: 1080,
    fpsNumerator: 30,
    fpsDenominator: 1,
    fps: 30,
    fpsLabel: '30',
    scaled: false,
    verificationScope: 'OBS_VIDEO_SETTINGS_ONLY',
  };
  graph.videoSettingsStatus = 'VERIFIED';
  graph.scenes = [
    {
      id: 'scene-1',
      name: 'GRAPHICS TEST',
      sources: [{ id: '1', name: 'OBS_MASTER_LOWER_THIRD', type: 'browser_source', enabled: false, locked: false }],
    },
  ];
  graph.detailedByScene = {
    'GRAPHICS TEST': [
      {
        id: '1',
        sceneItemId: 1,
        name: 'OBS_MASTER_LOWER_THIRD',
        sourceType: 'OBS_SOURCE_TYPE_INPUT',
        type: 'browser_source',
        enabled: false,
        locked: false,
        effectiveEnabled: false,
        isGroup: false,
        containerPath: ['GRAPHICS TEST'],
      },
    ],
  };

  return {
    obsConnectionState: 'READY',
    obsConnectionGeneration: 31,
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraph: graph,
    obsStateFreshnessMs: 120,
    streamActive: false,
    streamReconnecting: false,
    recordingActive: false,
    virtualCamActive: false,
    studioMode: false,
    sceneCollectionName: 'default',
    sceneCollectionKnown: true,
    graphicsEngineStatus: 'READY',
    graphicsEngineFreshnessMs: 150,
    graphicsEngineStale: false,
    graphicsEngineStatusReason: 'OK',
    graphicsEngineInstanceId: 'eng-09hr1-a',
    graphicsEngineDataDirHash: 'a1b2c3d4e5f60718',
    persistenceBlocked: false,
    persistenceStatus: 'OK',
    recoveryStatus: 'CLEAN',
    publishedMediaUrls: new Set<string>(),
    publishedGraphicStates: {},
    stationRevision: 31,
    audioSources: [
      { sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: false },
    ],
    targetFps: 30,
    activeFps: 30,
    hostAvailableMemoryGib: 12.17,
    hostCpuTempC: 53,
    activeAlertCount: 0,
    criticalAlertCount: 0,
    ...overrides,
  };
}

// ============================================================================
// 09H-R1-01 .. 09H-R1-18 — Independent desktop v1 StartStream contract matrix
// Preserves one isolated TelemetryEngine + BroadcastGuardian instance per case,
// derives valid version from PRODUCT_IDENTITY, keeps positive controls & all
// negative rejections (including previous RC releases & obsolete recovery object),
// and verifies unknown/malformed recovery NEVER declares RECOVERY_LOCKED.
// ============================================================================
const PREV_RELEASE = '4.2.0-rc.5';
const CONTRACT_CASES: ReadonlyArray<
  readonly [
    id: string,
    label: string,
    changes: Record<string, unknown>,
    expectedCalls: number,
    expectRecoveryBlocked: boolean,
  ]
> = [
  ['09H-R1-01', `previous release (${PREV_RELEASE} rejected)`, { version: PREV_RELEASE }, 0, false],
  ['10B-01', 'reject RC.6 engine during RC.7 confirmation', { version: '4.2.0-rc.6' }, 0, false],
  ['09H-R1-02', 'missing uptime', { uptime: undefined }, 0, false],
  ['09H-R1-03', 'missing startedAt', { startedAt: undefined }, 0, false],
  ['09H-R1-04', 'wrong mode', { mode: 'unrelated' }, 0, false],
  ['09H-R1-05', 'missing mode', { mode: undefined }, 0, false],
  ['09H-R1-06', 'valid recovered', { recoveryStatus: 'RECOVERED' }, 1, false],
  ['09H-R1-07', 'control (valid desktop v1 CLEAN)', {}, 1, false],
  ['09H-R1-08', 'version absent', { version: undefined }, 0, false],
  ['09H-R1-09', 'version malformed', { version: '4.broken' }, 0, false],
  ['09H-R1-10', 'missing recovery (blocks start without RECOVERY_LOCKED)', { recoveryStatus: undefined }, 0, false],
  ['09H-R1-11', 'null recovery (blocks start without RECOVERY_LOCKED)', { recoveryStatus: null }, 0, false],
  ['09H-R1-12', 'unrecognized recovery object (obsolete object rejected without RECOVERY_LOCKED)', { recoveryStatus: {} }, 0, false],
  ['09H-R1-13', 'contradictory recovery object (rejected without RECOVERY_LOCKED)', { recoveryStatus: { action: 'LOCKED', blocked: false } }, 0, false],
  ['09H-R1-14', 'missing ok', { ok: undefined }, 0, false],
  ['09H-R1-15', 'invalid ok string "false"', { ok: 'false' }, 0, false],
  ['09H-R1-16', 'wrong service', { service: 'other' }, 0, false],
  ['09H-R1-17', 'not ready', { readiness: false }, 0, false],
  ['09H-R1-18', 'degraded', { status: 'DEGRADED' }, 0, false],
];

for (const [caseId, label, changes, expectedCalls, expectRecoveryBlocked] of CONTRACT_CASES) {
  test(`${caseId} | Desktop v1 StartStream confirm contract: ${label}`, async () => {
    const originalFetch = globalThis.fetch;
    const engine = new TelemetryEngine();
    const guard = new BroadcastGuardian();
    const base = makeHealthPayload({ version: PRODUCT_IDENTITY.technicalVersion });
    let payload: Record<string, unknown> = base;
    globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;

    try {
      const buildCtx = async () => {
        await engine.revalidateGraphicsEngineNow();
        const g = engine.getSnapshot().graphics;
        return makeReadyGuardianContext({
          graphicsEngineStatus: g.status,
          graphicsEngineFreshnessMs: g.freshnessMs,
          graphicsEngineStale: g.stale,
          graphicsEngineStatusReason: g.statusReason,
          graphicsEngineInstanceId: g.instanceId,
          graphicsEngineDataDirHash: g.dataDirHash ?? null,
          persistenceBlocked: g.recoveryBlocked,
          persistenceStatus: g.persistenceStatus,
          recoveryStatus: g.recoveryAction,
        });
      };

      const first = await buildCtx();
      const req = { actionId: 'START_STREAM' as const, targetKey: 'obs_stream_output' };
      assert.equal(guard.evaluateAction(first, req).decision, 'REQUIRE_CONFIRMATION');
      const grant = guard.issueConfirmation(first, req.actionId, req.targetKey);

      payload = { ...base, ...changes };
      const fresh = await buildCtx();
      assert.equal(
        fresh.persistenceBlocked,
        expectRecoveryBlocked,
        `${caseId} must NOT declare RECOVERY_LOCKED without explicit storage lockout evidence`,
      );

      if (expectedCalls === 0 && !expectRecoveryBlocked) {
        // Confirm AlertEngine does NOT raise a false PERSISTENCE_RECOVERY_LOCKED alert
        const alertEngine = new AlertEngine();
        const alerts = alertEngine.evaluate({
          nowMonoMs: performance.now(),
          nowWallMs: Date.now(),
          obsConnectionState: 'READY',
          streamActive: false,
          streamReconnecting: false,
          streamCongestion: 0,
          bitrateKbps: null,
          bitrateQuality: 'UNAVAILABLE',
          targetFps: 30,
          activeFps: 30,
          averageRenderTimeMs: 3,
          windowFrameLossPercent: 0,
          graphicsEngineStatus: fresh.graphicsEngineStatus,
          persistenceBlocked: fresh.persistenceBlocked,
          cpuTempC: 52,
          availableMemoryGib: 12,
          acOnline: true,
          diskAvailableGib: 400,
          audioMutedWhileOnAir: [],
          audioProlongedSilenceSources: [],
          audioClippingSources: [],
        });
        assert.equal(
          alerts.some((a) => a.ruleId === 'PERSISTENCE_RECOVERY_LOCKED'),
          false,
          `${caseId} must not raise false PERSISTENCE_RECOVERY_LOCKED alert`,
        );
      }

      let mockCalls = 0;
      const result = await guard.dispatchProtected(
        () => fresh,
        { ...req, confirmationTokenId: grant.tokenId },
        async () => {
          mockCalls += 1;
          return { ok: true };
        },
      );
      assert.equal(mockCalls, expectedCalls, `${caseId} expected mockCalls=${expectedCalls}, got ${mockCalls}`);
      assert.equal(result.decision, expectedCalls === 1 ? 'ALLOW' : 'DENY');
    } finally {
      engine.stop();
      globalThis.fetch = originalFetch;
    }
  });
}

test('09H-R1-19 | Separación estricta: RECOVERY_LOCKED real vs estado de recuperación/persistencia desconocido', async () => {
  const originalFetch = globalThis.fetch;
  let payload: Record<string, unknown> = makeHealthPayload();
  globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;

  const engine = new TelemetryEngine();
  try {
    // 1. Missing/unknown recovery or persistence -> UNKNOWN, recoveryBlocked=false, preflight blocks WITHOUT saying RECOVERY_LOCKED
    for (const [label, patch] of [
      ['missing recoveryStatus', { recoveryStatus: undefined }],
      ['unknown persistenceStatus', { persistenceStatus: 'UNKNOWN' }],
      ['contradictory recoveryBlocked boolean', { recoveryBlocked: true, recoveryStatus: 'CLEAN' }],
      ['non-boolean recoveryBlocked', { recoveryBlocked: 'yes' }],
    ] as const) {
      payload = makeHealthPayload(patch);
      const g = await engine.revalidateGraphicsEngineNow();
      assert.equal(g.status, 'UNKNOWN', `${label} -> UNKNOWN`);
      assert.equal(g.recoveryBlocked, false, `${label} must NOT set recoveryBlocked=true`);
      const preflight = evaluatePreflight({
        profile: DIRECT_OBS_YOUTUBE_PROFILE,
        obsConnectionState: 'READY',
        obsAuthenticated: true,
        obsSynchronized: true,
        obsGraphComplete: true,
        obsStateFreshnessMs: 120,
        currentProgramScene: 'GRAPHICS TEST',
        sceneCollectionKnown: true,
        streamActive: false,
        recordingActive: false,
        virtualCamActive: false,
        graphicsEngineStatus: g.status,
        graphicsEngineFreshnessMs: g.freshnessMs,
        maxGraphicsFreshnessMs: GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
        graphicsEngineStale: g.stale,
        graphicsEngineStatusReason: g.statusReason,
        persistenceBlocked: g.recoveryBlocked,
        persistenceStatus: g.persistenceStatus,
        recoveryStatus: g.recoveryAction,
        managedGraphicsBoundCount: 1,
        audioSources: [{ sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: false }],
        targetFps: 30,
        activeFps: 30,
        hostAvailableMemoryGib: 12,
        hostCpuTempC: 52,
        gpuUtilizationSupported: false,
        activeAlertCount: 0,
        criticalAlertCount: 0,
      });
      assert.equal(preflight.readyToStart, false, `${label} must block start`);
      const persCheck = preflight.checks.find((c) => c.checkId === 'persistence_unlocked')!;
      assert.doesNotMatch(persCheck.detail, /RECOVERY_LOCKED activo/, `${label} must not falsely declare active RECOVERY_LOCKED`);
    }

    // 2. Explicit real storage lockout -> recoveryBlocked=true, DEGRADED, preflight FAIL with RECOVERY_LOCKED
    payload = makeHealthPayload({
      ok: false,
      status: 'DEGRADED',
      readiness: false,
      persistenceStatus: 'RECOVERY_LOCKED',
      recoveryStatus: 'LOCKED_CORRUPT_JOURNAL',
    });
    const locked = await engine.revalidateGraphicsEngineNow();
    assert.equal(locked.status, 'DEGRADED');
    assert.equal(locked.recoveryBlocked, true);
    const preflightLocked = evaluatePreflight({
      profile: DIRECT_OBS_YOUTUBE_PROFILE,
      obsConnectionState: 'READY',
      obsAuthenticated: true,
      obsSynchronized: true,
      obsGraphComplete: true,
      obsStateFreshnessMs: 120,
      currentProgramScene: 'GRAPHICS TEST',
      sceneCollectionKnown: true,
      streamActive: false,
      recordingActive: false,
      virtualCamActive: false,
      graphicsEngineStatus: locked.status,
      graphicsEngineFreshnessMs: locked.freshnessMs,
      maxGraphicsFreshnessMs: GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
      graphicsEngineStale: locked.stale,
      graphicsEngineStatusReason: locked.statusReason,
      persistenceBlocked: locked.recoveryBlocked,
      persistenceStatus: locked.persistenceStatus,
      recoveryStatus: locked.recoveryAction,
      managedGraphicsBoundCount: 1,
      audioSources: [{ sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: false }],
      targetFps: 30,
      activeFps: 30,
      hostAvailableMemoryGib: 12,
      hostCpuTempC: 52,
      gpuUtilizationSupported: false,
      activeAlertCount: 0,
      criticalAlertCount: 0,
    });
    assert.equal(preflightLocked.readyToStart, false);
    const lockedCheck = preflightLocked.checks.find((c) => c.checkId === 'persistence_unlocked')!;
    assert.equal(lockedCheck.status, 'FAIL');
    assert.match(lockedCheck.detail, /RECOVERY_LOCKED activo/);
  } finally {
    engine.stop();
    globalThis.fetch = originalFetch;
  }
});

test('09H-R1-20 | Coherencia de perfil de datos (dataDirHash/epoch) + validación contra motor real desktop v1 en loopback', async () => {
  const originalFetch = globalThis.fetch;

  // Part A: Coherent vs contradictory dataDirHash & epoch
  let payload: Record<string, unknown> = makeHealthPayload();
  globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;
  const engine = new TelemetryEngine();
  const guard = new BroadcastGuardian();
  try {
    const g0 = await engine.revalidateGraphicsEngineNow();
    assert.equal(g0.status, 'READY');
    assert.equal(g0.dataDirHash, 'a1b2c3d4e5f60718');

    // Grant bound to initial dataDirHash
    const ctx0 = makeReadyGuardianContext({
      graphicsEngineInstanceId: g0.instanceId,
      graphicsEngineDataDirHash: g0.dataDirHash ?? null,
    });
    const grant = guard.issueConfirmation(ctx0, 'START_STREAM', 'obs_stream_output');

    // Same instanceId but changed dataDirHash -> impossible contradiction -> UNKNOWN & confirmation invalidated
    payload = makeHealthPayload({ dataDirHash: 'ffffffffffffffff' });
    const gDrift = await engine.revalidateGraphicsEngineNow();
    assert.equal(gDrift.status, 'UNKNOWN');
    assert.equal(gDrift.statusReason, 'DATA_DIR_SESSION_CONTRADICTION');

    // Invalid epoch / negative pendingWrites rejected
    payload = makeHealthPayload({ instanceId: 'eng-09hr1-b', dataDirHash: 'b1b2c3d4e5f60718', epoch: '' });
    assert.equal((await engine.revalidateGraphicsEngineNow()).status, 'UNKNOWN');

    payload = makeHealthPayload({ instanceId: 'eng-09hr1-b', dataDirHash: 'b1b2c3d4e5f60718', pendingWrites: -1 });
    assert.equal((await engine.revalidateGraphicsEngineNow()).status, 'UNKNOWN');

    // New valid engine with different dataDirHash cannot reuse old grant (CONFIRMATION_STALE_CONTEXT)
    payload = makeHealthPayload({ instanceId: 'eng-09hr1-a', dataDirHash: 'c1c2c3d4e5f60718' });
    const ctxNewProfile = makeReadyGuardianContext({
      graphicsEngineInstanceId: 'eng-09hr1-a',
      graphicsEngineDataDirHash: 'c1c2c3d4e5f60718',
    });
    const evalStale = guard.evaluateAction(ctxNewProfile, {
      actionId: 'START_STREAM',
      targetKey: 'obs_stream_output',
      confirmationTokenId: grant.tokenId,
    });
    assert.equal(evalStale.decision, 'DENY');
    assert.equal(evalStale.reasonCode, 'CONFIRMATION_STALE_CONTEXT');
  } finally {
    engine.stop();
    globalThis.fetch = originalFetch;
  }

  // Part B: Real spawned desktop v1 Graphics Engine on ephemeral loopback port (mirrors real.mjs)
  const dataDir = fs.mkdtempSync(path.join(tmpRoot, 'live-engine-'));
  const child = spawn(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'desktop-app', 'graphicsEngine.ts')], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '',
      HOME: dataDir,
      STDQ_DATA_DIR: dataDir,
      STDQ_STATIC_DIR: dataDir,
      OBS_MASTER_ENGINE_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const liveEngine = new TelemetryEngine();
  try {
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const timeout = setTimeout(() => rejectPort(new Error('Graphics Engine startup timeout')), 10_000);
      const rl = createInterface({ input: child.stdout! });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg?.event === 'ready' && Number.isSafeInteger(msg.port)) {
            clearTimeout(timeout);
            rl.close();
            resolvePort(msg.port);
          }
        } catch { /* ignore non-JSON lines */ }
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        rejectPort(new Error(`Engine exited early (${code})`));
      });
    });

    globalThis.fetch = ((url: string | URL | Request, opts?: RequestInit) => {
      assert.equal(String(url), '/api/station/health');
      return originalFetch(`http://127.0.0.1:${port}/api/station/health`, { ...opts, redirect: 'error' });
    }) as typeof fetch;

    const health = await liveEngine.revalidateGraphicsEngineNow();
    assert.equal(health.status, 'READY');
    assert.equal(health.mode, 'desktop');
    assert.equal(health.version, PRODUCT_IDENTITY.technicalVersion);
    assert.equal(health.persistenceStatus, 'OK');
    assert.equal(health.recoveryAction, 'CLEAN');
    assert.equal(health.recoveryBlocked, false);
    assert.ok(health.dataDirHash && health.dataDirHash.length >= 8);
  } finally {
    liveEngine.stop();
    globalThis.fetch = originalFetch;
    child.kill('SIGTERM');
    await new Promise<void>((r) => child.once('exit', () => r()));
  }
});

test('09H-R1-21 | Revalidación OBS en vivo al confirmar: cambio silencioso de emisión sin evento, confirmación legítima sin invalidación refleja, fallo RPC con 0 envíos, y STOP/Emergencia operativos', async () => {
  const SCENE = 'GRAPHICS TEST';
  let mockStreamActive = false;
  let streamStatusMode: 'ok' | 'malformed' | 'reject' = 'ok';
  let getStreamStatusCount = 0;
  let startStreamCount = 0;
  let stopStreamCount = 0;
  let hiddenSourcesCount = 0;

  class MockOBSWebSocket {
    public static OPEN = 1;
    public readyState = 1;
    public onopen: (() => void) | null = null;
    public onmessage: ((ev: { data: string }) => void) | null = null;
    public onclose: ((ev: { code: number; reason: string }) => void) | null = null;
    public onerror: (() => void) | null = null;

    constructor(_url: string) {
      queueMicrotask(() => {
        this.onopen?.();
        this.onmessage?.({
          data: JSON.stringify({
            op: 0,
            d: { obsStudioVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 },
          }),
        });
      });
    }

    send(raw: string) {
      const msg = JSON.parse(raw);
      if (msg.op === 1) {
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }) });
        });
        return;
      }
      if (msg.op === 6) {
        const { requestType, requestId, requestData } = msg.d;
        const reply = (ok: boolean, responseData?: Record<string, unknown>, comment?: string) => {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                op: 7,
                d: {
                  requestType,
                  requestId,
                  requestStatus: { result: ok, code: ok ? 100 : 500, ...(comment ? { comment } : {}) },
                  ...(responseData ? { responseData } : {}),
                },
              }),
            });
          });
        };

        switch (requestType) {
          case 'GetVersion':
            return reply(true, { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 });
          case 'GetSceneList':
            return reply(true, { currentProgramSceneName: SCENE, currentPreviewSceneName: SCENE, scenes: [{ sceneName: SCENE }] });
          case 'GetCurrentProgramScene':
            return reply(true, { currentProgramSceneName: SCENE });
          case 'GetSceneItemList':
            return reply(true, {
              sceneItems: [
                { sceneItemId: 1, sourceName: 'OBS_MASTER_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
                { sceneItemId: 2, sourceName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
              ],
            });
          case 'GetInputSettings':
            return reply(true, { inputKind: 'browser_source', inputSettings: { url: 'http://127.0.0.1:3000/?overlay=lower-third' } });
          case 'GetSceneTransitionList':
            return reply(true, { currentSceneTransitionName: 'Fade', transitions: [{ transitionName: 'Fade' }] });
          case 'GetStudioModeEnabled':
            return reply(true, { studioModeEnabled: false });
          case 'GetStreamStatus':
            getStreamStatusCount += 1;
            if (streamStatusMode === 'reject') return reply(false, undefined, 'Simulated RPC error');
            if (streamStatusMode === 'malformed') return reply(true, { outputActive: 'invalid-string' });
            return reply(true, {
              outputActive: mockStreamActive,
              outputReconnecting: false,
              outputBytes: 0,
              outputDuration: 0,
              outputCongestion: 0,
              outputSkippedFrames: 0,
              outputTotalFrames: 0,
            });
          case 'GetRecordStatus':
            return reply(true, { outputActive: false });
          case 'GetVirtualCamStatus':
            return reply(true, { outputActive: false });
          case 'GetVideoSettings':
            return reply(true, { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 });
          case 'GetStats':
            return reply(true, { cpuUsage: 8.1, memoryUsage: 420, activeFps: 30, averageFrameRenderTime: 2.8, renderSkippedFrames: 0, renderTotalFrames: 100, outputSkippedFrames: 0, outputTotalFrames: 100 });
          case 'GetInputMute':
            return reply(true, { inputMuted: false });
          case 'GetInputVolume':
            return reply(true, { inputVolumeMul: 1, inputVolumeDb: 0 });
          case 'StartStream':
            startStreamCount += 1;
            mockStreamActive = true;
            return reply(true, {});
          case 'StopStream':
            stopStreamCount += 1;
            mockStreamActive = false;
            return reply(true, {});
          case 'SetSceneItemEnabled':
            if (requestData?.sceneItemEnabled === false) hiddenSourcesCount += 1;
            return reply(true, {});
          default:
            return reply(true, {});
        }
      }
    }

    close() {
      this.readyState = 3;
      this.onclose?.({ code: 1000, reason: 'closed' });
    }
  }

  const origWebSocket = globalThis.WebSocket;
  (globalThis as any).WebSocket = MockOBSWebSocket;
  const obs = new OBSWebSocketService({
    statsPollIntervalMs: 60_000,
    autoConnectOnInit: false,
  });
  const guardian = new BroadcastGuardian();

  const buildCtxFromObs = (opts?: {
    obsRevalidationConfirmed?: boolean;
    graphicsStatus?: GuardianContextSnapshot['graphicsEngineStatus'];
    persistenceBlocked?: boolean;
  }): GuardianContextSnapshot => {
    const diag = obs.getDiagnostics();
    const graph = obs.getReconciledGraph();
    return makeReadyGuardianContext({
      obsConnectionState: diag.connectionState,
      obsConnectionGeneration: diag.connectionGeneration,
      obsAuthenticated: diag.authenticated,
      obsSynchronized: diag.synchronized,
      obsGraph: graph,
      obsStateFreshnessMs: opts?.obsRevalidationConfirmed === false ? null : diag.stateFreshnessMs,
      obsRevalidationConfirmed: opts?.obsRevalidationConfirmed,
      streamActive: graph.streamActive,
      graphicsEngineStatus: opts?.graphicsStatus ?? 'READY',
      persistenceBlocked: opts?.persistenceBlocked ?? false,
    });
  };

  try {
    const connected = await obs.connect({ host: '127.0.0.1', port: 4455, password: '', autoConnect: false, useSsl: false });
    assert.equal(connected, true);
    const syncOutcome = await obs.syncWithOBS();
    assert.equal(syncOutcome.ok, true);
    assert.equal(obs.getDiagnostics().connectionState, 'READY');
    assert.ok((obs.getDiagnostics().stateFreshnessMs ?? 99_999) < 2000, 'freshness starts well inside 10s TTL');

    // CASE A: Silent stream start in OBS during confirmation modal WITHOUT any WebSocket event, STILL inside 10s TTL!
    const ctxOpenA = buildCtxFromObs();
    const grantA = guardian.issueConfirmation(ctxOpenA, 'START_STREAM', 'obs_stream_output');
    const callsBeforeA = getStreamStatusCount;
    mockStreamActive = true; // Silent external start in OBS — NO StreamStateChanged event!

    const revalA = await obs.revalidateCriticalEvidence({ force: true });
    assert.equal(revalA, true);
    assert.ok(getStreamStatusCount > callsBeforeA, 'force: true MUST send real GetStreamStatus even within 10s TTL');
    assert.equal(obs.getReconciledGraph().streamActive, true, 'silent stream activation detected before dispatch');

    const ctxConfirmA = buildCtxFromObs({ obsRevalidationConfirmed: revalA });
    const resA = await guardian.dispatchProtected(
      () => ctxConfirmA,
      { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grantA.tokenId },
      async () => await obs.startStream(),
    );
    assert.equal(resA.decision, 'DENY');
    assert.equal(resA.reasonCode, 'STREAM_ALREADY_ACTIVE');
    assert.equal(startStreamCount, 0, '0 StartStream commands sent when OBS went ON AIR silently');

    // CASE B: Failed / malformed OBS revalidation during confirmation modal (within 10s TTL) -> 0 commands & grant revoked
    mockStreamActive = false;
    await obs.revalidateCriticalEvidence({ force: true });
    const ctxOpenB = buildCtxFromObs();
    const grantB = guardian.issueConfirmation(ctxOpenB, 'START_STREAM', 'obs_stream_output');

    streamStatusMode = 'malformed';
    const revalB = await obs.revalidateCriticalEvidence({ force: true });
    assert.equal(revalB, false, 'malformed GetStreamStatus must return false');
    const ctxConfirmB = buildCtxFromObs({ obsRevalidationConfirmed: revalB });
    const resB = await guardian.dispatchProtected(
      () => ctxConfirmB,
      { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grantB.tokenId },
      async () => await obs.startStream(),
    );
    assert.equal(resB.decision, 'STATE_UNKNOWN');
    assert.equal(resB.reasonCode, 'OBS_CONFIRM_REVALIDATION_FAILED');
    assert.equal(startStreamCount, 0);

    // Grant B was revoked -> reusing it after OBS recovers MUST fail with CONFIRMATION_INVALID (requires new confirmation!)
    streamStatusMode = 'ok';
    assert.equal(await obs.revalidateCriticalEvidence({ force: true }), true);
    const resBReuse = await guardian.dispatchProtected(
      () => buildCtxFromObs({ obsRevalidationConfirmed: true }),
      { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grantB.tokenId },
      async () => await obs.startStream(),
    );
    assert.equal(resBReuse.decision, 'DENY');
    assert.equal(resBReuse.reasonCode, 'CONFIRMATION_INVALID');
    assert.equal(startStreamCount, 0);

    // CASE C: Legitimate confirmation with unchanged OBS -> force revalidation succeeds WITHOUT invalidating grant -> 1 send!
    const ctxOpenC = buildCtxFromObs();
    const revBeforeC = ctxOpenC.obsGraph.revision;
    const grantC = guardian.issueConfirmation(ctxOpenC, 'START_STREAM', 'obs_stream_output');
    const callsBeforeC = getStreamStatusCount;
    const revalC = await obs.revalidateCriticalEvidence({ force: true });
    assert.equal(revalC, true);
    assert.ok(getStreamStatusCount > callsBeforeC);
    assert.equal(obs.getReconciledGraph().revision, revBeforeC, 'unchanged live revalidation must NOT reflexively bump revision');

    const resC = await guardian.dispatchProtected(
      () => buildCtxFromObs({ obsRevalidationConfirmed: revalC }),
      { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grantC.tokenId },
      async () => await obs.startStream(),
    );
    assert.equal(resC.decision, 'ALLOW');
    assert.equal(startStreamCount, 1, 'exactly 1 StartStream sent on legitimate confirmed dispatch');

    // CASE D: Under Start-only failure (Graphics Engine UNKNOWN + RECOVERY_LOCKED), STOP_STREAM and EMERGENCY_GRAPHICS_CLEAR stay operational!
    await obs.revalidateCriticalEvidence({ force: true });
    const ctxStopOpen = buildCtxFromObs({ graphicsStatus: 'UNKNOWN', persistenceBlocked: true });
    const stopGrant = guardian.issueConfirmation(ctxStopOpen, 'STOP_STREAM', 'obs_stream_output');
    const revalStop = await obs.revalidateCriticalEvidence({ force: true });
    assert.equal(revalStop, true);
    const resStop = await guardian.dispatchProtected(
      () => buildCtxFromObs({ obsRevalidationConfirmed: revalStop, graphicsStatus: 'UNKNOWN', persistenceBlocked: true }),
      { actionId: 'STOP_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: stopGrant.tokenId },
      async () => await obs.stopStream(),
    );
    assert.equal(resStop.decision, 'ALLOW');
    assert.equal(stopStreamCount, 1, 'STOP_STREAM remains operational despite Start-only Graphics Engine failure');

    const panicEval = guardian.evaluateAction(
      buildCtxFromObs({ graphicsStatus: 'OFFLINE', persistenceBlocked: true }),
      { actionId: 'EMERGENCY_GRAPHICS_CLEAR', targetKey: 'managed_browser_sources' },
    );
    assert.equal(panicEval.decision, 'ALLOW', 'EMERGENCY_GRAPHICS_CLEAR remains operational despite Graphics Engine failure');
    const panicReport = await obs.hideOverlaySources({ 'lower-third': { name: 'OBS_MASTER_LOWER_THIRD' } });
    assert.equal(panicReport.hidden, 1);
    assert.equal(hiddenSourcesCount, 1);
  } finally {
    obs.disconnect();
    globalThis.WebSocket = origWebSocket;
  }
});

test('09H-R1-22 | Compatibilidad directa de actualización RC.4 -> RC.7 sin pasos intermedios', async () => {
  const originalFetch = globalThis.fetch;
  const rc4DataDir = fs.mkdtempSync(path.join(tmpRoot, 'rc4-upgrade-'));
  const publishedComponents = {
    'lower-third': {
      id: 'lower-third',
      type: 'lower-third',
      name: 'Lower Third RC4',
      visibleInOBS: true, // Stale ON AIR flag from RC.4 MUST be neutralized safely on cold load
      content: { title: 'Titular RC4', subtitle: 'Subtítulo RC4' },
      updatedAt: '2026-12-18T19:00:00.000Z',
    },
  };
  const payloadBase = {
    components: publishedComponents,
    draftComponents: publishedComponents,
    customComponents: {},
    draftCustomComponents: {},
    episode: { number: '42', title: 'Programa RC4 Direct Upgrade', date: '2026-12-18', sections: [] },
    countdown: { durationSeconds: 300, remainingSeconds: 300, isRunning: false, isPaused: false },
  };
  const rc4Doc = {
    ...payloadBase,
    _persistence: {
      schemaVersion: 2,
      revision: 28,
      epoch: 'rc4-epoch-direct-upgrade',
      transactionId: 'tx-rc4-28',
      createdAt: '2026-12-18T18:00:00.000Z',
      updatedAt: '2026-12-18T19:00:00.000Z',
      checksum: computePayloadChecksum(payloadBase),
      liveStateStatus: 'OBS_CONFIRMED',
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
    },
  };
  fs.writeFileSync(path.join(rc4DataDir, 'station.json'), JSON.stringify(rc4Doc, null, 2), 'utf8');

  const child = spawn(process.execPath, ['--experimental-strip-types', path.join(ROOT, 'desktop-app', 'graphicsEngine.ts')], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH || '',
      HOME: rc4DataDir,
      STDQ_DATA_DIR: rc4DataDir,
      STDQ_STATIC_DIR: rc4DataDir,
      OBS_MASTER_ENGINE_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const engine = new TelemetryEngine();
  try {
    const port = await new Promise<number>((resolvePort, rejectPort) => {
      const timeout = setTimeout(() => rejectPort(new Error('RC.7 engine startup timeout')), 10_000);
      const rl = createInterface({ input: child.stdout! });
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg?.event === 'ready' && Number.isSafeInteger(msg.port)) {
            clearTimeout(timeout);
            rl.close();
            resolvePort(msg.port);
          }
        } catch { /* ignore */ }
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        rejectPort(new Error(`Engine exited (${code})`));
      });
    });

    // Verify health contract via TelemetryEngine
    globalThis.fetch = ((url: string | URL | Request, opts?: RequestInit) => {
      return originalFetch(`http://127.0.0.1:${port}${String(url)}`, { ...opts, redirect: 'error' });
    }) as typeof fetch;
    const health = await engine.revalidateGraphicsEngineNow();
    assert.equal(health.status, 'READY');
    assert.equal(health.version, PRODUCT_IDENTITY.technicalVersion);
    assert.equal(health.persistenceStatus, 'OK');
    assert.equal(health.recoveryAction, 'CLEAN');
    assert.equal(health.publishedRevision, 28);
    assert.equal(health.epoch, 'rc4-epoch-direct-upgrade');

    // Verify RC.4 station data preserved and stale visibleInOBS neutralized
    const stateRes = await originalFetch(`http://127.0.0.1:${port}/api/station/state`);
    assert.equal(stateRes.status, 200);
    const stateBody = await stateRes.json() as any;
    const state = stateBody.state ?? stateBody;
    assert.equal(state.episode.title, 'Programa RC4 Direct Upgrade');
    assert.equal(state.components['lower-third'].name, 'Lower Third RC4');
    assert.equal(state.components['lower-third'].visibleInOBS, false, 'stale RC.4 visibleInOBS must be neutralized on cold load');
    assert.equal(state._persistence.revision, 28);
  } finally {
    engine.stop();
    globalThis.fetch = originalFetch;
    child.kill('SIGTERM');
    await new Promise<void>((r) => child.once('exit', () => r()));
  }
});
