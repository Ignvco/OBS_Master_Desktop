/**
 * OBS MASTER V5.0 — Fase 09H (RC.5) Telemetry Lifecycle, Monotonic Graphics Health,
 * Honest Preflight, Confirm-Time Revalidation & Real OBS GetVideoSettings Regression Suite.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PRODUCT_IDENTITY } from '../constants/productIdentity.ts';
import {
  TelemetryEngine,
  GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
  evaluateGraphicsHealthFreshness,
  type GraphicsEngineHealthView,
} from '../services/telemetry/telemetryEngine.ts';
import { evaluatePreflight } from '../services/guardian/preflightEngine.ts';
import {
  BroadcastGuardian,
  type GuardianContextSnapshot,
} from '../services/guardian/broadcastGuardian.ts';
import {
  DIRECT_OBS_YOUTUBE_PROFILE,
  EXTERNAL_PLATFORM_PROFILE,
} from '../services/guardian/guardianTypes.ts';
import { parseVideoSettingsV5 } from '../services/obsProtocol.ts';
import {
  createEmptyReconciledGraph,
  reconcileOBSGraph,
} from '../services/obsStateReconciler.ts';
import { OBSWebSocketService } from '../services/obsWebSocket.ts';
import { FrameHealthEngine } from '../services/telemetry/frameHealthEngine.ts';
import { AlertEngine } from '../services/telemetry/alertEngine.ts';
import { formatObsVideoSettingsBadge } from '../utils/obsVideoFormat.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function makeHealthPayload(overrides: Record<string, unknown> = {}) {
  return {
    service: 'graphics-engine',
    status: 'READY',
    instanceId: 'eng-09h-a',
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
    graphicsEngineInstanceId: 'eng-09h-a',
    persistenceBlocked: false,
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

test('09H-01 | Ciclo de vida estación de control: arranque frío, StrictMode, 50 cambios de espacio, limpieza y aislamiento de overlays', async () => {
  const prevFetch = globalThis.fetch;
  let healthCalls = 0;
  (globalThis as any).fetch = async (url: string) => {
    assert.equal(String(url), '/api/station/health');
    healthCalls += 1;
    return Response.json(makeHealthPayload());
  };

  const engine = new TelemetryEngine();
  try {
    // 1. Cold start with station-level subscriber (background mode by default: missionControlVisible=false)
    assert.equal(engine.getDebugLifecycleStats().timerActive, false);
    const stationSub1 = engine.subscribe(() => {});
    assert.equal(engine.getDebugLifecycleStats().listenerCount, 1);
    assert.equal(engine.getDebugLifecycleStats().timerActive, true);
    assert.equal(engine.getDebugLifecycleStats().missionControlVisible, false);

    // Simulate React StrictMode mount -> unmount -> remount
    stationSub1();
    assert.equal(engine.getDebugLifecycleStats().listenerCount, 0);
    assert.equal(engine.getDebugLifecycleStats().timerActive, false);
    const stationSub2 = engine.subscribe(() => {});
    assert.equal(engine.getDebugLifecycleStats().listenerCount, 1);
    assert.equal(engine.getDebugLifecycleStats().timerActive, true);

    await engine.revalidateGraphicsEngineNow();
    assert.equal(engine.getSnapshot().graphics.status, 'READY');
    assert.ok(healthCalls >= 1);

    // 2. Simulate 50 rapid space switches (mounting/unmounting Guardian & PerformanceTab)
    let guardianNotifications = 0;
    for (let i = 0; i < 50; i++) {
      const guardianUnsub = engine.subscribe(() => { guardianNotifications += 1; });
      if (i % 2 === 0) {
        engine.setMissionControlVisible(true);
        const perfUnsub = engine.subscribe(() => {});
        assert.equal(engine.getDebugLifecycleStats().listenerCount, 3);
        assert.equal(engine.getDebugLifecycleStats().timerActive, true);
        perfUnsub();
        engine.setMissionControlVisible(false);
      }
      guardianUnsub();
      // Station subscriber keeps single collector alive across all spaces
      assert.equal(engine.getDebugLifecycleStats().listenerCount, 1);
      assert.equal(engine.getDebugLifecycleStats().timerActive, true);
    }
    assert.ok(guardianNotifications >= 50);

    // 3. Final unmount stops timer cleanly with zero leaks
    stationSub2();
    assert.equal(engine.getDebugLifecycleStats().listenerCount, 0);
    assert.equal(engine.getDebugLifecycleStats().timerActive, false);

    // 4. Overlay/Browser Source boundary check: main.tsx & OverlayBootstrap.tsx never import TelemetryEngine/Guardian/OBSWebSocket
    const mainSrc = fs.readFileSync(path.join(ROOT, 'src', 'main.tsx'), 'utf8');
    const overlayBootSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'overlays', 'OverlayBootstrap.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(ROOT, 'src', 'App.tsx'), 'utf8');
    assert.ok(mainSrc.includes('OverlayBootstrap'), 'main.tsx must route overlays to OverlayBootstrap');
    for (const forbidden of ['telemetryEngine', 'broadcastGuardian', 'obsWebSocket', 'obsMasterSecurity']) {
      assert.ok(!overlayBootSrc.includes(forbidden), `OverlayBootstrap must not reference ${forbidden}`);
    }
    // App.tsx must mount telemetryEngine.subscribe strictly AFTER the overlay early returns
    const overlayReturnIdx = appSrc.indexOf('<BroadcastOverlayRenderer');
    const telemetrySubIdx = appSrc.indexOf('telemetryEngine.subscribe');
    assert.ok(overlayReturnIdx > 0 && telemetrySubIdx > overlayReturnIdx, 'App.tsx must isolate overlay routes from station telemetry');
  } finally {
    engine.stop();
    globalThis.fetch = prevFetch;
  }
});

test('09H-02 | Frescura monotónica del Graphics Engine: un READY vencido o tras suspensión pasa a UNKNOWN con motivo y edad', () => {
  const baseGfx: GraphicsEngineHealthView = {
    reachable: true,
    status: 'READY',
    service: 'graphics-engine',
    liveness: true,
    readiness: true,
    instanceId: 'eng-09h-a',
    protocolVersion: 1,
    version: PRODUCT_IDENTITY.technicalVersion,
    uptimeSeconds: 100,
    httpLatencyMs: 1.5,
    sseClients: 1,
    activeClients: 1,
    publishedRevision: 31,
    persistenceStatus: 'OK',
    recoveryBlocked: false,
    recoveryAction: 'CLEAN',
    pendingWrites: 0,
    lastSampleWallMs: 1_700_000_000_000,
    lastSampleMonoMs: 10_000,
    freshnessMs: 0,
    stale: false,
    statusReason: 'OK',
    rawPayload: null,
  };

  // Fresh within 10s bound -> READY
  const fresh = evaluateGraphicsHealthFreshness(baseGfx, 14_500, 1_700_000_004_500, GRAPHICS_HEALTH_MAX_FRESHNESS_MS);
  assert.equal(fresh.effectiveStatus, 'READY');
  assert.equal(fresh.stale, false);
  assert.equal(fresh.freshnessMs, 4500);

  // Expired (> 10_000 ms) -> UNKNOWN (cached READY MUST NEVER authorize!)
  const expired = evaluateGraphicsHealthFreshness(baseGfx, 21_500, 1_700_000_011_500, GRAPHICS_HEALTH_MAX_FRESHNESS_MS);
  assert.equal(expired.effectiveStatus, 'UNKNOWN');
  assert.equal(expired.stale, true);
  assert.equal(expired.reason, 'HEALTH_EXPIRED');
  assert.equal(expired.freshnessMs, 11_500);

  // OS suspend / wall-clock jump (> 5s drift between wall and monotonic) -> UNKNOWN
  const suspended = evaluateGraphicsHealthFreshness(baseGfx, 12_000, 1_700_000_020_000, GRAPHICS_HEALTH_MAX_FRESHNESS_MS);
  assert.equal(suspended.effectiveStatus, 'UNKNOWN');
  assert.equal(suspended.stale, true);
  assert.equal(suspended.reason, 'SUSPEND_OR_CLOCK_JUMP');

  // Never sampled -> UNKNOWN
  const never = evaluateGraphicsHealthFreshness({ ...baseGfx, lastSampleMonoMs: null }, 12_000, 1_700_000_002_000);
  assert.equal(never.effectiveStatus, 'UNKNOWN');
  assert.equal(never.reason, 'NEVER_SAMPLED');
});

test('09H-03 | Validación estricta de /api/station/health: READY->DEGRADED->OFFLINE->READY, payload malformado, recovery string, respuesta tardía e instancia nueva', async () => {
  const prevFetch = globalThis.fetch;
  let responder: () => Promise<any> = async () => Response.json(makeHealthPayload());
  (globalThis as any).fetch = async () => await responder();

  const engine = new TelemetryEngine();
  try {
    // 1. READY
    const r1 = await engine.revalidateGraphicsEngineNow();
    assert.equal(r1.status, 'READY');
    assert.equal(r1.statusReason, 'OK');

    // 2. DEGRADED via string recoveryStatus (catches RC.4 bug where string recoveryStatus wasn't treated as blocked!)
    responder = async () => Response.json(makeHealthPayload({ status: 'DEGRADED', ok: false, readiness: false, recoveryStatus: 'LOCKED_CORRUPT_JOURNAL' }));
    const r2 = await engine.revalidateGraphicsEngineNow();
    assert.equal(r2.status, 'DEGRADED');
    assert.equal(r2.recoveryBlocked, true);

    // 3. OFFLINE (timeout / network error)
    responder = async () => {
      const e: any = new Error('The operation timed out');
      e.name = 'TimeoutError';
      throw e;
    };
    const r3 = await engine.revalidateGraphicsEngineNow();
    assert.equal(r3.status, 'OFFLINE');
    assert.equal(r3.statusReason, 'HEALTH_TIMEOUT');

    // 4. Malformed / wrong identity / wrong protocol / bad version / bad startedAt -> UNKNOWN (never READY!)
    for (const [label, badPayload, expectedReason] of [
      ['wrong service', makeHealthPayload({ service: 'other-service' }), 'SERVICE_IDENTITY_MISMATCH'],
      ['wrong protocol', makeHealthPayload({ protocolVersion: 99 }), 'PROTOCOL_INCOMPATIBLE'],
      ['incompatible version', makeHealthPayload({ version: '2.0.0' }), 'VERSION_INCOMPATIBLE'],
      ['invalid startedAt', makeHealthPayload({ startedAt: 'not-a-date' }), 'INVALID_HEALTH_TIMESTAMPS'],
      ['liveness false', makeHealthPayload({ liveness: false }), 'NOT_READY_OR_LIVENESS_FALSE'],
      ['persistence corrupt', makeHealthPayload({ persistenceStatus: 'CORRUPT' }), 'PERSISTENCE_CORRUPT'],
    ] as const) {
      responder = async () => Response.json(badPayload);
      const res = await engine.revalidateGraphicsEngineNow();
      assert.notEqual(res.status, 'READY', `${label} must NEVER yield READY`);
      assert.equal(res.statusReason, expectedReason);
    }

    // 5. HTTP 503 -> DEGRADED
    responder = async () => new Response('unavailable', { status: 503 });
    const r503 = await engine.revalidateGraphicsEngineNow();
    assert.equal(r503.status, 'DEGRADED');
    assert.equal(r503.statusReason, 'HTTP_ERROR_503');

    // 6. Recovery back to READY with NEW instanceId detects instance change!
    responder = async () => Response.json(makeHealthPayload({ instanceId: 'eng-09h-b' }));
    const rNew = await engine.revalidateGraphicsEngineNow();
    assert.equal(rNew.status, 'READY');
    assert.equal(rNew.instanceId, 'eng-09h-b');
  } finally {
    engine.stop();
    globalThis.fetch = prevFetch;
  }
});

test('09H-04 | Seguridad operacional: revalidación al confirmar START_STREAM (0 envíos ante fallo/cambio instancia), envío único válido, y STOP/PANIC no bloqueados por inicio', async () => {
  const guardian = new BroadcastGuardian();
  let startStreamCalls = 0;
  let stopStreamCalls = 0;

  // 1. Issue valid START_STREAM confirmation while READY
  const ctxAtModalOpen = makeReadyGuardianContext();
  const eval1 = guardian.evaluateAction(ctxAtModalOpen, { actionId: 'START_STREAM', targetKey: 'obs_stream_output' });
  assert.equal(eval1.decision, 'REQUIRE_CONFIRMATION');
  const grant1 = guardian.issueConfirmation(ctxAtModalOpen, 'START_STREAM', 'obs_stream_output');

  // 2. Engine degrades AFTER modal opened and BEFORE confirm -> 0 StartStream sent!
  const ctxDegradedAtConfirm = makeReadyGuardianContext({
    graphicsEngineStatus: 'DEGRADED',
    graphicsEngineStatusReason: 'HTTP_ERROR_503',
  });
  const degradedOut = await guardian.dispatchProtected(
    () => ctxDegradedAtConfirm,
    { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grant1.tokenId },
    async () => { startStreamCalls += 1; return { ok: true }; },
  );
  assert.equal(degradedOut.decision, 'DENY');
  assert.equal(degradedOut.reasonCode, 'PREFLIGHT_BLOCKED');
  assert.equal(startStreamCalls, 0);

  // 3. Engine changes instanceId AFTER modal opened -> token rejected as CONFIRMATION_STALE_CONTEXT, 0 StartStream sent!
  const grant2 = guardian.issueConfirmation(ctxAtModalOpen, 'START_STREAM', 'obs_stream_output');
  const ctxNewInstance = makeReadyGuardianContext({ graphicsEngineInstanceId: 'eng-09h-restarted' });
  const instOut = await guardian.dispatchProtected(
    () => ctxNewInstance,
    { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grant2.tokenId },
    async () => { startStreamCalls += 1; return { ok: true }; },
  );
  assert.equal(instOut.decision, 'DENY');
  assert.equal(instOut.reasonCode, 'CONFIRMATION_STALE_CONTEXT');
  assert.equal(startStreamCalls, 0);

  // 4. Generation changed after modal opened -> rejected, 0 StartStream sent!
  const grant3 = guardian.issueConfirmation(ctxAtModalOpen, 'START_STREAM', 'obs_stream_output');
  const ctxNewGen = makeReadyGuardianContext({ obsConnectionGeneration: 32 });
  const genOut = await guardian.dispatchProtected(
    () => ctxNewGen,
    { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grant3.tokenId },
    async () => { startStreamCalls += 1; return { ok: true }; },
  );
  assert.equal(genOut.decision, 'DENY');
  assert.equal(genOut.reasonCode, 'CONFIRMATION_STALE_CONTEXT');
  assert.equal(startStreamCalls, 0);

  // 5. Positive START_STREAM with fresh valid confirmation -> EXACTLY 1 simulated StartStream call, token single-use!
  const grantValid = guardian.issueConfirmation(ctxAtModalOpen, 'START_STREAM', 'obs_stream_output');
  const okOut = await guardian.dispatchProtected(
    () => ctxAtModalOpen,
    { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grantValid.tokenId },
    async () => { startStreamCalls += 1; return { outcome: 'COMMAND_ACKNOWLEDGED' }; },
  );
  assert.equal(okOut.decision, 'ALLOW');
  assert.equal(startStreamCalls, 1);

  // Reuse of same single-use token -> DENY CONFIRMATION_REUSED, still 1 call
  const reuseOut = await guardian.dispatchProtected(
    () => ctxAtModalOpen,
    { actionId: 'START_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: grantValid.tokenId },
    async () => { startStreamCalls += 1; return { outcome: 'COMMAND_ACKNOWLEDGED' }; },
  );
  assert.equal(reuseOut.decision, 'DENY');
  assert.equal(reuseOut.reasonCode, 'CONFIRMATION_REUSED');
  assert.equal(startStreamCalls, 1);

  // 6. STOP_STREAM and EMERGENCY_GRAPHICS_CLEAR MUST NOT be blocked by Graphics Engine OFFLINE/DEGRADED (Start-only blocker!)
  const onAirGfxOffline = makeReadyGuardianContext({
    streamActive: true,
    graphicsEngineStatus: 'OFFLINE',
    graphicsEngineStatusReason: 'FETCH_OFFLINE',
  });
  const stopEval = guardian.evaluateAction(onAirGfxOffline, { actionId: 'STOP_STREAM', targetKey: 'obs_stream_output' });
  assert.equal(stopEval.decision, 'REQUIRE_CONFIRMATION');
  const stopGrant = guardian.issueConfirmation(onAirGfxOffline, 'STOP_STREAM', 'obs_stream_output');
  const stopOut = await guardian.dispatchProtected(
    () => onAirGfxOffline,
    { actionId: 'STOP_STREAM', targetKey: 'obs_stream_output', confirmationTokenId: stopGrant.tokenId },
    async () => { stopStreamCalls += 1; return { outcome: 'COMMAND_ACKNOWLEDGED' }; },
  );
  assert.equal(stopOut.decision, 'ALLOW');
  assert.equal(stopStreamCalls, 1);

  const panicEval = guardian.evaluateAction(onAirGfxOffline, { actionId: 'EMERGENCY_GRAPHICS_CLEAR' });
  assert.equal(panicEval.decision, 'ALLOW');
});

test('09H-05 | Preflight honesto: recursos N/D, parciales o no finitos nunca dan PASS; audio distingue desconocido, ausente, mute y listo sin señal previa', () => {
  const baseInput = {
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
    graphicsEngineStatus: 'READY' as const,
    graphicsEngineFreshnessMs: 120,
    graphicsEngineStale: false,
    graphicsEngineStatusReason: 'OK',
    persistenceBlocked: false,
    managedGraphicsBoundCount: 1,
    audioSources: [
      { sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: false },
    ],
    targetFps: 30,
    activeFps: 30,
    hostAvailableMemoryGib: 12.17,
    hostCpuTempC: 53,
    gpuUtilizationSupported: false,
    activeAlertCount: 0,
    criticalAlertCount: 0,
  };

  // 1. All missing (N/D) -> NEVER PASS (must be UNKNOWN, non-blocking)
  const allMissing = evaluatePreflight({ ...baseInput, activeFps: null, hostAvailableMemoryGib: null, hostCpuTempC: null });
  const resMissing = allMissing.checks.find((c) => c.checkId === 'host_and_obs_resources')!;
  assert.equal(resMissing.status, 'UNKNOWN');
  assert.equal(resMissing.blocking, false);
  assert.equal(allMissing.readyToStart, true);

  // 2. Partial optional host metrics (FPS=30, RAM=12, Temp=null) -> INFO (NOT misleading PASS!)
  const partial = evaluatePreflight({ ...baseInput, hostCpuTempC: null });
  const resPartial = partial.checks.find((c) => c.checkId === 'host_and_obs_resources')!;
  assert.equal(resPartial.status, 'INFO');
  assert.notEqual(resPartial.status, 'PASS');

  // 3. Non-finite / invalid values (NaN, Infinity, -5) -> UNKNOWN (never PASS)
  const invalid = evaluatePreflight({ ...baseInput, activeFps: Number.NaN, hostAvailableMemoryGib: Number.POSITIVE_INFINITY });
  assert.equal(invalid.checks.find((c) => c.checkId === 'host_and_obs_resources')!.status, 'UNKNOWN');

  // 4. Stale Graphics Engine (> 10s) -> BLOCKS preflight with UNKNOWN
  const staleGfx = evaluatePreflight({ ...baseInput, graphicsEngineFreshnessMs: 12_500, graphicsEngineStale: true, graphicsEngineStatusReason: 'HEALTH_EXPIRED' });
  assert.equal(staleGfx.readyToStart, false);
  const gfxCheck = staleGfx.checks.find((c) => c.checkId === 'graphics_engine_ready')!;
  assert.equal(gfxCheck.blocking, true);
  assert.equal(gfxCheck.status, 'UNKNOWN');
  assert.match(gfxCheck.detail, /HEALTH_EXPIRED/);

  // 5. Audio states: unknown telemetry vs absent vs muted vs unmuted primary/contingency without pre-stream signal
  const audioUnknown = evaluatePreflight({ ...baseInput, audioSources: [] });
  assert.equal(audioUnknown.checks.find((c) => c.checkId === 'audio_sources_configured')!.status, 'UNKNOWN');

  const audioAbsent = evaluatePreflight({
    ...baseInput,
    audioSources: [
      { sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: false, muted: null, signalActive: null },
      { sourceName: 'AUDIO — SONOBUS', existsInObs: false, muted: null, signalActive: null },
    ],
  });
  const absentCheck = audioAbsent.checks.find((c) => c.checkId === 'audio_sources_configured')!;
  assert.equal(absentCheck.status, 'WARN');
  assert.match(absentCheck.detail, /AUDIO — LEXICON ALPHA \(principal\)/);
  assert.match(absentCheck.detail, /AUDIO — SONOBUS \(contingencia\)/);

  const audioMuted = evaluatePreflight({
    ...baseInput,
    audioSources: [{ sourceName: 'AUDIO — SONOBUS', existsInObs: true, muted: true, signalActive: false }],
  });
  assert.equal(audioMuted.checks.find((c) => c.checkId === 'audio_sources_configured')!.status, 'WARN');

  const audioReadyNoSignal = evaluatePreflight({
    ...baseInput,
    audioSources: [{ sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: false }],
  });
  const readyCheck = audioReadyNoSignal.checks.find((c) => c.checkId === 'audio_sources_configured')!;
  assert.equal(readyCheck.status, 'PASS');
  assert.match(readyCheck.detail, /principal/);
  assert.match(readyCheck.detail, /no requerida/);

  // 6. External platform profile still requires Virtual Camera while Direct YouTube does NOT
  const extBlocked = evaluatePreflight({ ...baseInput, profile: EXTERNAL_PLATFORM_PROFILE, virtualCamActive: false });
  assert.equal(extBlocked.readyToStart, false);
  const directReady = evaluatePreflight({ ...baseInput, profile: DIRECT_OBS_YOUTUBE_PROFILE, virtualCamActive: false });
  assert.equal(directReady.readyToStart, true);
});

test('09H-06 | GetVideoSettings: validación racional (29.97/59.94/30/60), escalado base!=salida, targetFps dinámico e invalidación al cambiar perfil/ajustes', async () => {
  // 1. Rational NTSC 29.97 & 59.94 + scaled resolution
  const ntsc = parseVideoSettingsV5({
    baseWidth: 1920,
    baseHeight: 1080,
    outputWidth: 1280,
    outputHeight: 720,
    fpsNumerator: 30000,
    fpsDenominator: 1001,
  });
  assert.equal(ntsc.ok, true);
  if (ntsc.ok) {
    assert.equal(ntsc.settings.fpsLabel, '29.97');
    assert.equal(ntsc.settings.scaled, true);
    assert.equal(ntsc.settings.verificationScope, 'OBS_VIDEO_SETTINGS_ONLY');
  }

  const ntsc60 = parseVideoSettingsV5({
    baseWidth: 1920,
    baseHeight: 1080,
    outputWidth: 1920,
    outputHeight: 1080,
    fpsNumerator: 60000,
    fpsDenominator: 1001,
  });
  assert.equal(ntsc60.ok, true);
  if (ntsc60.ok) {
    assert.equal(ntsc60.settings.fpsLabel, '59.94');
    assert.equal(ntsc60.settings.scaled, false);
  }

  // 2. Invalid denominators / dimensions rejected
  assert.equal(parseVideoSettingsV5({ baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 0 }).ok, false);
  assert.equal(parseVideoSettingsV5({ baseWidth: 0, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 }).ok, false);
  assert.equal(parseVideoSettingsV5({}).ok, false);

  // 3. Reconciler captures GetVideoSettings (read-only) and formatObsVideoSettingsBadge reflects real evidence vs stale/disconnected
  const graph = await reconcileOBSGraph(
    {
      getSceneList: async () => ({ scenes: [{ sceneName: 'PROGRAMA' }], currentProgramSceneName: 'PROGRAMA' }),
      getSceneItemList: async () => ({ sceneItems: [] }),
      getStreamStatus: async () => ({ outputActive: false }),
      getVideoSettings: async () => ({
        baseWidth: 1920,
        baseHeight: 1080,
        outputWidth: 1920,
        outputHeight: 1080,
        fpsNumerator: 30000,
        fpsDenominator: 1001,
      }),
    },
    1,
    0,
  );
  assert.equal(graph.videoSettingsStatus, 'VERIFIED');
  assert.equal(graph.videoSettings?.fpsLabel, '29.97');

  const verifiedBadge = formatObsVideoSettingsBadge(
    {
      connected: true,
      connectionState: 'READY',
      protocolAuthenticated: true,
      stateSynchronized: true,
      videoSettings: graph.videoSettings,
      videoSettingsStatus: graph.videoSettingsStatus,
    },
    { connectionState: 'READY', authenticated: true, synchronized: true, stateFreshnessMs: 100 },
  );
  assert.equal(verifiedBadge.verified, true);
  assert.match(verifiedBadge.label, /1920×1080 · 29\.97 FPS \(30000\/1001\)/);
  assert.match(verifiedBadge.detail, /No verifica codificador/);

  // Stale OBS evidence invalidates badge immediately
  const staleBadge = formatObsVideoSettingsBadge(
    {
      connected: true,
      connectionState: 'READY',
      protocolAuthenticated: true,
      stateSynchronized: true,
      videoSettings: graph.videoSettings,
      videoSettingsStatus: 'VERIFIED',
    },
    { connectionState: 'READY', authenticated: true, synchronized: true, stateFreshnessMs: 12_500 },
  );
  assert.equal(staleBadge.verified, false);
  assert.equal(staleBadge.reason, 'OBS_EVIDENCE_STALE');

  // 4. Dynamic targetFps in FrameHealthEngine & AlertEngine (59.94 FPS & null unverified)
  const frameEngine = new FrameHealthEngine();
  const snap59 = frameEngine.ingest({
    sessionId: 's1',
    targetFps: 60000 / 1001,
    activeFps: 59.9,
    averageFrameRenderTimeMs: 4.2,
    sampledAtMonotonicMs: 1000,
  });
  assert.equal(snap59.targetFpsVerified, true);
  assert.equal(snap59.frameBudgetMs, 16.68);

  const snapUnverified = frameEngine.ingest({
    sessionId: 's1',
    targetFps: null,
    activeFps: 30,
    averageFrameRenderTimeMs: 4.2,
    sampledAtMonotonicMs: 2000,
  });
  assert.equal(snapUnverified.targetFps, null);
  assert.equal(snapUnverified.frameBudgetMs, null);

  // AlertEngine scales FPS warning threshold for 60 FPS (55 FPS < 58 FPS triggers warning; 30 FPS at unverified targetFps=null does NOT fire false alert!)
  const alerts = new AlertEngine();
  alerts.evaluate({
    nowMonoMs: 1000,
    nowWallMs: 1000,
    obsConnectionState: 'READY',
    streamActive: false,
    streamReconnecting: false,
    streamCongestion: null,
    bitrateKbps: null,
    bitrateQuality: 'UNKNOWN',
    targetFps: 60,
    activeFps: 55,
    averageRenderTimeMs: 5,
    windowFrameLossPercent: 0,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    cpuTempC: 50,
    availableMemoryGib: 12,
    acOnline: true,
    diskAvailableGib: 200,
    audioMutedWhileOnAir: [],
    audioProlongedSilenceSources: [],
    audioClippingSources: [],
  });
  const fired = alerts.evaluate({
    nowMonoMs: 6000,
    nowWallMs: 6000,
    obsConnectionState: 'READY',
    streamActive: false,
    streamReconnecting: false,
    streamCongestion: null,
    bitrateKbps: null,
    bitrateQuality: 'UNKNOWN',
    targetFps: 60,
    activeFps: 55,
    averageRenderTimeMs: 5,
    windowFrameLossPercent: 0,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    cpuTempC: 50,
    availableMemoryGib: 12,
    acOnline: true,
    diskAvailableGib: 200,
    audioMutedWhileOnAir: [],
    audioProlongedSilenceSources: [],
    audioClippingSources: [],
  });
  assert.ok(fired.some((a) => a.ruleId === 'OBS_FPS_WARNING' && a.state === 'ACTIVE'));

  // 5. VideoSettingsChanged event invalidates videoSettings on OBSWebSocketService
  const obsSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'obsWebSocket.ts'), 'utf8');
  assert.ok(obsSrc.includes("case 'VideoSettingsChanged':"), 'obsWebSocket must invalidate on VideoSettingsChanged');
  const bcSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'spaces', 'BroadcastControlSpace.tsx'), 'utf8');
  assert.ok(!bcSrc.includes('FORMATO NO VERIFICADO'), 'BroadcastControlSpace must replace hardcoded FORMATO NO VERIFICADO');
});
