/**
 * OBS MASTER V5.0 — Fase 06 Broadcast Guardian & Operational Safety Regression Suite
 * Covers Checkpoints 06.1–06.23 and Fault Injection Lab F06-01..F06-40.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  BroadcastGuardian,
  deriveOperationalState,
  evaluateGraphicProtectionState,
  type GuardianContextSnapshot,
} from '../services/guardian/broadcastGuardian.ts';
import {
  DIRECT_OBS_YOUTUBE_PROFILE,
  EXTERNAL_PLATFORM_PROFILE,
  OPERATION_CLASSIFICATION,
} from '../services/guardian/guardianTypes.ts';
import { evaluatePreflight } from '../services/guardian/preflightEngine.ts';
import { createEmptyReconciledGraph } from '../services/obsStateReconciler.ts';
import { buildSanitizedIncidentBundle } from '../services/telemetry/telemetryHistory.ts';
import { buildSyntheticLabSnapshot } from '../services/telemetry/telemetryEngine.ts';
import { AlertEngine } from '../services/telemetry/alertEngine.ts';
import { createBackup } from '../server/recovery.ts';
import { TEMPLATE } from './fixtures/bannerTemplate.ts';

// Isolate stationBridge storage into an ephemeral per-process temp directory before importing it
// (explicitly setting STDQ_DATA_DIR so parallel runs with an outer STDQ_DATA_DIR never collide).
const prevCwd = process.cwd();
const bridgeTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-master-06-bypass-'));
process.env.STDQ_DATA_DIR = path.join(bridgeTempDir, '.stdq-runtime');
process.chdir(bridgeTempDir);
const { stationBridge, reloadStateAfterRestore } = await import('../server/stationBridge.ts');
process.chdir(prevCwd);

function makeHealthyContext(overrides?: Partial<GuardianContextSnapshot>): GuardianContextSnapshot {
  const graph = createEmptyReconciledGraph(4);
  graph.currentProgramScene = 'CAM_PRINCIPAL';
  graph.currentPreviewScene = 'ENTREVISTA';
  graph.graphComplete = true;
  graph.synchronized = true;
  graph.stale = false;
  graph.revision = 10;
  graph.scenes = [
    {
      id: 'scene-1',
      name: 'CAM_PRINCIPAL',
      sources: [
        { id: '1', name: 'CAM_SONY', type: 'v4l2_input', enabled: true, locked: false },
        { id: '2', name: 'OBS_MASTER_LOWER_THIRD', type: 'browser_source', enabled: false, locked: false },
      ],
    },
    {
      id: 'scene-2',
      name: 'ENTREVISTA',
      sources: [
        { id: '3', name: 'OBS_MASTER_BANNER', type: 'browser_source', enabled: false, locked: false },
      ],
    },
  ];
  graph.detailedByScene = {
    CAM_PRINCIPAL: [
      {
        id: '1',
        sceneItemId: 1,
        name: 'CAM_SONY',
        sourceType: 'OBS_SOURCE_TYPE_INPUT',
        type: 'v4l2_input',
        enabled: true,
        locked: false,
        effectiveEnabled: true,
        isGroup: false,
        containerPath: ['CAM_PRINCIPAL'],
      },
      {
        id: '2',
        sceneItemId: 2,
        name: 'OBS_MASTER_LOWER_THIRD',
        sourceType: 'OBS_SOURCE_TYPE_INPUT',
        type: 'browser_source',
        enabled: false,
        locked: false,
        effectiveEnabled: false,
        isGroup: false,
        containerPath: ['CAM_PRINCIPAL'],
      },
    ],
    ENTREVISTA: [
      {
        id: '3',
        sceneItemId: 3,
        name: 'OBS_MASTER_BANNER',
        sourceType: 'OBS_SOURCE_TYPE_INPUT',
        type: 'browser_source',
        enabled: false,
        locked: false,
        effectiveEnabled: false,
        isGroup: false,
        containerPath: ['ENTREVISTA'],
      },
    ],
  };

  return {
    obsConnectionState: 'READY',
    obsConnectionGeneration: 4,
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraph: graph,
    obsStateFreshnessMs: 120,
    streamActive: false,
    streamReconnecting: false,
    recordingActive: false,
    virtualCamActive: false,
    studioMode: true,
    sceneCollectionName: 'STDQ_DIRECTO',
    sceneCollectionKnown: true,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    publishedMediaUrls: new Set<string>(),
    publishedGraphicStates: {
      'lower-third': {
        visibleInOBS: false,
        obsVisibilityState: 'OBS_VISIBILITY_CONFIRMED',
        linkedSourceName: 'OBS_MASTER_LOWER_THIRD',
      },
    },
    stationRevision: 5,
    audioSources: [
      { sourceName: 'AUDIO — SONOBUS', existsInObs: true, muted: false, signalActive: false },
    ],
    activeFps: 30,
    hostAvailableMemoryGib: 11.4,
    hostCpuTempC: 61.0,
    activeAlertCount: 0,
    criticalAlertCount: 0,
    ...overrides,
  };
}

test('06 policy classification, operational state derivation, and offline draft isolation (F06-01..F06-04, F06-21, F06-24, F06-39)', () => {
  const guardian = new BroadcastGuardian();
  assert.equal(OPERATION_CLASSIFICATION.OBSERVE_STATUS, 'A_OBSERVATION');
  assert.equal(OPERATION_CLASSIFICATION.EDIT_DRAFT, 'B_EDITORIAL');
  assert.equal(OPERATION_CLASSIFICATION.PUBLISH_GRAPHIC, 'C_AUDIOVISUAL');
  assert.equal(OPERATION_CLASSIFICATION.START_STREAM, 'D_CRITICAL');
  assert.equal(OPERATION_CLASSIFICATION.STOP_STREAM, 'D_CRITICAL');
  assert.equal(OPERATION_CLASSIFICATION.EMERGENCY_GRAPHICS_CLEAR, 'E_EMERGENCY');

  // F06-01: Disconnected OBS NEVER maps to OFF_AIR_CONFIRMED
  const offlineCtx = makeHealthyContext({ obsConnectionState: 'DISCONNECTED', obsAuthenticated: false, obsSynchronized: false, streamActive: null });
  assert.equal(deriveOperationalState(offlineCtx), 'OBS_DISCONNECTED');
  const startOffline = guardian.evaluateAction(offlineCtx, { actionId: 'START_STREAM' });
  assert.equal(startOffline.decision, 'STATE_UNKNOWN');

  // F06-02 / F06-03: Stale or incomplete graph maps to STATE_UNKNOWN
  const staleCtx = makeHealthyContext({ obsStateFreshnessMs: 25_000 });
  assert.equal(deriveOperationalState(staleCtx), 'STATE_UNKNOWN');
  assert.equal(guardian.evaluateAction(staleCtx, { actionId: 'START_STREAM' }).decision, 'STATE_UNKNOWN');

  const incompleteGraph = makeHealthyContext();
  incompleteGraph.obsGraph.graphComplete = false;
  assert.equal(deriveOperationalState(incompleteGraph), 'STATE_UNKNOWN');

  // F06-04 / F06-21 / F06-24: Offline draft editing (Class B) remains ALLOWED when OBS is disconnected
  const draftOffline = guardian.evaluateAction(offlineCtx, { actionId: 'EDIT_DRAFT', targetGraphicId: 'lower-third', isDraftOnly: true });
  assert.equal(draftOffline.decision, 'ALLOW');

  // F06-39: RECOVERY_LOCKED blocks writes even for drafts
  const lockedCtx = makeHealthyContext({ persistenceBlocked: true });
  const draftLocked = guardian.evaluateAction(lockedCtx, { actionId: 'EDIT_DRAFT' });
  assert.equal(draftLocked.decision, 'DENY');
  assert.equal(draftLocked.reasonCode, 'PERSISTENCE_RECOVERY_LOCKED');
});

test('06 Direct YouTube production profile and preflight engine honesty (06.8, 06.9, F06-22)', () => {
  const guardian = new BroadcastGuardian();
  assert.equal(guardian.getProductionProfile().mode, 'DIRECT_OBS_YOUTUBE');
  assert.equal(guardian.getProductionProfile().virtualCameraRequired, false);
  assert.equal(guardian.getProductionProfile().multistreamEnabled, false);

  // Switchable to EXTERNAL_PLATFORM_WORKFLOW without deleting historical workflow
  const ext = guardian.setProductionProfile('EXTERNAL_PLATFORM_WORKFLOW');
  assert.equal(ext.mode, 'EXTERNAL_PLATFORM_WORKFLOW');
  assert.equal(ext.virtualCameraRequired, true);
  guardian.setProductionProfile('DIRECT_OBS_YOUTUBE');

  // F06-22: Unsupported GPU telemetry & silent pre-stream audio NEVER block StartStream preflight
  const ctx = makeHealthyContext();
  const report = guardian.runPreflight(ctx);
  assert.equal(report.readyToStart, true);
  assert.equal(report.blockingCount, 0);

  const gpuCheck = report.checks.find((c) => c.checkId === 'gpu_telemetry_capability');
  assert.ok(gpuCheck);
  assert.equal(gpuCheck.severity, 'UNSUPPORTED');
  assert.equal(gpuCheck.blocking, false);

  const ytCheck = report.checks.find((c) => c.checkId === 'youtube_ingest_independent');
  assert.ok(ytCheck);
  assert.equal(ytCheck.severity, 'UNKNOWN');
  assert.equal(ytCheck.status, 'UNKNOWN');
  assert.equal(ytCheck.blocking, false);

  // Offline OBS blocks preflight cleanly
  const blocked = evaluatePreflight({
    profile: DIRECT_OBS_YOUTUBE_PROFILE,
    obsConnectionState: 'DISCONNECTED',
    obsAuthenticated: false,
    obsSynchronized: false,
    obsGraphComplete: false,
    obsStateFreshnessMs: null,
    currentProgramScene: '',
    sceneCollectionKnown: false,
    streamActive: null,
    recordingActive: null,
    virtualCamActive: null,
    graphicsEngineStatus: 'OFFLINE',
    persistenceBlocked: true,
    managedGraphicsBoundCount: 0,
    audioSources: [],
    activeFps: null,
    hostAvailableMemoryGib: null,
    hostCpuTempC: null,
    gpuUtilizationSupported: false,
    activeAlertCount: 1,
    criticalAlertCount: 1,
  });
  assert.equal(blocked.readyToStart, false);
  assert.ok(blocked.blockingCount >= 4);
  assert.equal(EXTERNAL_PLATFORM_PROFILE.streamingOwner, 'EXTERNAL_PLATFORM');
});

test('06 TOCTOU confirmation binding, expiry, single-use, invalidation, double-click mutex, and OUTCOME_UNKNOWN (F06-05..F06-15)', async () => {
  const guardian = new BroadcastGuardian({ confirmationTtlMs: 1000 });
  const ctx = makeHealthyContext();

  // First call without confirmation token yields REQUIRE_CONFIRMATION + bound grant
  let executedCount = 0;
  const first = await guardian.dispatchProtected(
    () => ctx,
    { actionId: 'START_STREAM', targetKey: 'stream', nowMonoMs: 10_000 },
    async () => { executedCount++; return 'started'; },
  );
  assert.equal(first.lifecycleState, 'CONFIRMATION_REQUIRED');
  assert.equal(first.decision, 'REQUIRE_CONFIRMATION');
  assert.ok(first.confirmationGrant);
  assert.equal(executedCount, 0);

  const token = first.confirmationGrant.tokenId;

  // F06-05: Expired confirmation rejected
  const expired = await guardian.dispatchProtected(
    () => ctx,
    { actionId: 'START_STREAM', targetKey: 'stream', confirmationTokenId: token, nowMonoMs: 12_000 },
    async () => { executedCount++; return 'started'; },
  );
  assert.equal(expired.lifecycleState, 'REJECTED');
  assert.equal(expired.reasonCode, 'CONFIRMATION_EXPIRED');
  assert.equal(executedCount, 0);

  // Issue fresh token for mismatch & context-change tests
  const grant2 = guardian.issueConfirmation(ctx, 'START_STREAM', 'stream', 20_000);

  // F06-07: Wrong action or target rejected
  const onAirCtx = makeHealthyContext({ streamActive: true });
  const mismatchOnAir = guardian.evaluateAction(onAirCtx, {
    actionId: 'STOP_STREAM',
    targetKey: 'stream',
    confirmationTokenId: grant2.tokenId,
    nowMonoMs: 20_100,
  });
  assert.equal(mismatchOnAir.decision, 'DENY');
  assert.equal(mismatchOnAir.reasonCode, 'CONFIRMATION_SCOPE_MISMATCH');

  // F06-08: OBS generation change invalidates grant
  const nextGenCtx = makeHealthyContext({ obsConnectionGeneration: 5 });
  const staleGen = guardian.evaluateAction(nextGenCtx, {
    actionId: 'START_STREAM',
    targetKey: 'stream',
    confirmationTokenId: grant2.tokenId,
    nowMonoMs: 20_100,
  });
  assert.equal(staleGen.decision, 'DENY');
  assert.equal(staleGen.reasonCode, 'CONFIRMATION_STALE_CONTEXT');

  // F06-09: Program scene change invalidates grant
  const changedProgramCtx = makeHealthyContext();
  changedProgramCtx.obsGraph.currentProgramScene = 'ENTREVISTA';
  const staleProg = guardian.evaluateAction(changedProgramCtx, {
    actionId: 'START_STREAM',
    targetKey: 'stream',
    confirmationTokenId: grant2.tokenId,
    nowMonoMs: 20_100,
  });
  assert.equal(staleProg.decision, 'DENY');
  assert.equal(staleProg.reasonCode, 'CONFIRMATION_STALE_CONTEXT');

  // F06-10: Scene collection change invalidates grant
  const changedColCtx = makeHealthyContext({ sceneCollectionName: 'OTRA_COLECCION' });
  const staleCol = guardian.evaluateAction(changedColCtx, {
    actionId: 'START_STREAM',
    targetKey: 'stream',
    confirmationTokenId: grant2.tokenId,
    nowMonoMs: 20_100,
  });
  assert.equal(staleCol.decision, 'DENY');
  assert.equal(staleCol.reasonCode, 'CONFIRMATION_STALE_CONTEXT');

  // F06-11: Transition in progress blocks START_STREAM
  const transCtx = makeHealthyContext();
  transCtx.obsGraph.transitionInProgress = true;
  assert.equal(deriveOperationalState(transCtx), 'TRANSITION_IN_PROGRESS');
  assert.equal(guardian.evaluateAction(transCtx, { actionId: 'START_STREAM' }).decision, 'DENY');

  // Valid dispatch consumes grant once
  const okDispatch = await guardian.dispatchProtected(
    () => ctx,
    { actionId: 'START_STREAM', targetKey: 'stream', confirmationTokenId: grant2.tokenId, nowMonoMs: 20_200 },
    async () => { executedCount++; return 'started'; },
  );
  assert.equal(okDispatch.lifecycleState, 'CONFIRMED');
  assert.equal(executedCount, 1);

  // F06-06: Reusing consumed grant is DENIED
  const reused = await guardian.dispatchProtected(
    () => ctx,
    { actionId: 'START_STREAM', targetKey: 'stream', confirmationTokenId: grant2.tokenId, nowMonoMs: 20_300 },
    async () => { executedCount++; return 'started'; },
  );
  assert.equal(reused.lifecycleState, 'REJECTED');
  assert.equal(reused.reasonCode, 'CONFIRMATION_REUSED');
  assert.equal(executedCount, 1);

  // F06-12: Double-click mutex blocks concurrent duplicate dispatch
  const grantA = guardian.issueConfirmation(onAirCtx, 'STOP_STREAM', 'stream', 30_000);
  const grantB = guardian.issueConfirmation(onAirCtx, 'STOP_STREAM', 'stream', 30_000);
  let releaseFirst!: () => void;
  const firstInFlight = guardian.dispatchProtected(
    () => onAirCtx,
    { actionId: 'STOP_STREAM', targetKey: 'stream', confirmationTokenId: grantA.tokenId, nowMonoMs: 30_100 },
    () => new Promise<string>((resolve) => { releaseFirst = () => resolve('stopped'); }),
  );
  const secondDup = await guardian.dispatchProtected(
    () => onAirCtx,
    { actionId: 'STOP_STREAM', targetKey: 'stream', confirmationTokenId: grantB.tokenId, nowMonoMs: 30_100 },
    async () => 'should-not-run',
  );
  assert.equal(secondDup.lifecycleState, 'REJECTED');
  assert.equal(secondDup.reasonCode, 'DUPLICATE_IN_FLIGHT');
  releaseFirst();
  assert.equal((await firstInFlight).lifecycleState, 'CONFIRMED');

  // F06-13 / F06-14 / F06-15: Timeout/disconnect triggers OUTCOME_UNKNOWN with ZERO auto-retry and blocks repeat until reconciled
  const grantC = guardian.issueConfirmation(onAirCtx, 'STOP_STREAM', 'stream', 40_000);
  let timeoutCalls = 0;
  const unknownOutcome = await guardian.dispatchProtected(
    () => onAirCtx,
    { actionId: 'STOP_STREAM', targetKey: 'stream', confirmationTokenId: grantC.tokenId, nowMonoMs: 40_100 },
    async () => {
      timeoutCalls += 1;
      throw new Error('Timeout esperando respuesta OBS (OUTCOME_UNKNOWN)');
    },
  );
  assert.equal(unknownOutcome.lifecycleState, 'OUTCOME_UNKNOWN');
  assert.equal(timeoutCalls, 1);

  const blockedUntilReconcile = guardian.evaluateAction(onAirCtx, { actionId: 'STOP_STREAM' });
  assert.equal(blockedUntilReconcile.decision, 'STATE_UNKNOWN');
  assert.equal(blockedUntilReconcile.reasonCode, 'PREVIOUS_OUTCOME_UNKNOWN');

  // After authoritative reconciliation, STOP_STREAM can be evaluated again (still requiring fresh confirmation)
  guardian.markStateReconciled();
  assert.equal(guardian.evaluateAction(onAirCtx, { actionId: 'STOP_STREAM' }).decision, 'REQUIRE_CONFIRMATION');
});

test('06 scene, transition, source, and live graphic protection policies (F06-16..F06-20, F06-23, F06-25..F06-27)', () => {
  const guardian = new BroadcastGuardian();
  const offAir = makeHealthyContext({ streamActive: false });
  const onAirNoStudio = makeHealthyContext({ streamActive: true, studioMode: false });

  // Routine Preview switch & OFF AIR Program switch -> ALLOW without friction
  assert.equal(guardian.evaluateAction(offAir, { actionId: 'SET_PREVIEW_SCENE', targetSceneName: 'ENTREVISTA' }).decision, 'ALLOW');
  assert.equal(guardian.evaluateAction(offAir, { actionId: 'SET_PROGRAM_SCENE', targetSceneName: 'ENTREVISTA' }).decision, 'ALLOW');

  // F06-16: Direct Program switch ON AIR without Studio Mode requires confirmation
  assert.equal(guardian.evaluateAction(onAirNoStudio, { actionId: 'SET_PROGRAM_SCENE', targetSceneName: 'ENTREVISTA' }).decision, 'REQUIRE_CONFIRMATION');

  // F06-17: Missing scene denied
  assert.equal(guardian.evaluateAction(offAir, { actionId: 'SET_PROGRAM_SCENE', targetSceneName: 'INEXISTENTE' }).reasonCode, 'SCENE_NOT_FOUND');

  // F06-18: Transition without Studio Mode denied
  assert.equal(guardian.evaluateAction(onAirNoStudio, { actionId: 'TRIGGER_TRANSITION' }).reasonCode, 'STUDIO_MODE_DISABLED');

  // F06-19 / F06-20: Missing source denied; shared/nested source requires confirmation
  assert.equal(guardian.evaluateAction(offAir, { actionId: 'TOGGLE_SOURCE_VISIBILITY', targetSceneName: 'CAM_PRINCIPAL', targetSourceName: 'NO_EXISTE' }).reasonCode, 'SOURCE_NOT_FOUND');
  assert.equal(guardian.evaluateAction(offAir, { actionId: 'TOGGLE_SOURCE_VISIBILITY', targetSceneName: 'CAM_PRINCIPAL', targetSourceName: 'OBS_MASTER_LOWER_THIRD', sharedAcrossScenes: true }).decision, 'REQUIRE_CONFIRMATION');

  // F06-23 / F06-25: Visible graphic DENIES publish (fail-closed); UNKNOWN visibility yields STATE_UNKNOWN; hidden graphic requires confirmation
  const visibleCtx = makeHealthyContext({
    publishedGraphicStates: {
      'lower-third': { visibleInOBS: true, obsVisibilityState: 'OBS_VISIBILITY_CONFIRMED', linkedSourceName: 'OBS_MASTER_LOWER_THIRD' },
    },
  });
  assert.equal(evaluateGraphicProtectionState(visibleCtx, 'lower-third'), 'POTENTIALLY_VISIBLE');
  assert.equal(guardian.evaluateAction(visibleCtx, { actionId: 'PUBLISH_GRAPHIC', targetGraphicId: 'lower-third' }).decision, 'DENY');
  assert.equal(guardian.evaluateAction(visibleCtx, { actionId: 'PUBLISH_GRAPHIC', targetGraphicId: 'lower-third' }).reasonCode, 'PUBLISHED_GRAPHIC_POTENTIALLY_VISIBLE');

  const unknownVisCtx = makeHealthyContext({
    publishedGraphicStates: {
      'lower-third': { visibleInOBS: false, obsVisibilityState: 'OBS_VISIBILITY_UNKNOWN' },
    },
  });
  assert.equal(evaluateGraphicProtectionState(unknownVisCtx, 'lower-third'), 'UNKNOWN');
  assert.equal(guardian.evaluateAction(unknownVisCtx, { actionId: 'PUBLISH_GRAPHIC', targetGraphicId: 'lower-third' }).decision, 'STATE_UNKNOWN');

  // Confirmed not visible still requires explicit confirmation to publish
  assert.equal(guardian.evaluateAction(offAir, { actionId: 'PUBLISH_GRAPHIC', targetGraphicId: 'lower-third' }).decision, 'REQUIRE_CONFIRMATION');

  // F06-26: Stale station revision blocks publish
  const staleRev = guardian.evaluateAction(offAir, { actionId: 'PUBLISH_GRAPHIC', targetGraphicId: 'lower-third', expectedStationRevision: 2 });
  assert.equal(staleRev.decision, 'DENY');
  assert.equal(staleRev.reasonCode, 'STALE_EDITORIAL_REVISION');

  // F06-27: Published media deletion blocked by Guardian policy
  const mediaCtx = makeHealthyContext({ publishedMediaUrls: new Set(['/api/station/media/logo-live.png']) });
  const delRes = guardian.evaluateAction(mediaCtx, { actionId: 'DELETE_MEDIA_ASSET', targetMediaUrl: '/api/station/media/logo-live.png' });
  assert.equal(delRes.decision, 'DENY');
  assert.equal(delRes.reasonCode, 'MEDIA_IN_USE_PUBLISHED');
});

test('06 server-side HTTP bypass protection blocks published media deletion and unknown-visibility restore (F06-27, F06-28, F06-37)', async () => {
  const plugin = stationBridge();
  let handler: (req: any, res: any, next: () => void) => void = () => {};
  (plugin.configureServer as Function)({ middlewares: { use(fn: typeof handler) { handler = fn; } } });
  const server = http.createServer((req, res) => handler(req, res, () => { res.statusCode = 404; res.end(); }));

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const originHeaders = { origin: baseUrl, host: `127.0.0.1:${port}` };

  try {
    // 1. Upload a valid minimal 1x1 PNG asset
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const upRes = await fetch(`${baseUrl}/api/station/media`, {
      method: 'POST',
      headers: {
        ...originHeaders,
        'content-type': 'image/png',
        'x-media-name': 'broadcast-bug.png',
      },
      body: pngBytes,
    });
    assert.equal(upRes.status, 201);
    const { asset } = await upRes.json() as { asset: { id: string; url: string } };
    assert.ok(asset?.id && asset?.url);

    // 2. Publish station state referencing the uploaded asset URL + OBS_VISIBILITY_UNKNOWN
    const pubRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { ...originHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        components: {
          banner: {
            ...TEMPLATE,
            visibleInOBS: false,
            obsVisibilityState: 'OBS_VISIBILITY_UNKNOWN',
            customLogoUrl: asset.url,
          },
        },
      }),
    });
    assert.equal(pubRes.status, 200);

    // 3. F06-27 / F06-37: Direct HTTP media-delete bypassing UI MUST fail with 409 MEDIA_IN_USE_PUBLISHED!
    const delRes = await fetch(`${baseUrl}/api/station/media-delete`, {
      method: 'POST',
      headers: { ...originHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ id: asset.id }),
    });
    assert.equal(delRes.status, 409);
    const delBody = await delRes.json() as { code?: string };
    assert.equal(delBody.code, 'MEDIA_IN_USE_PUBLISHED');

    // Verify media file is still intact and readable via GET!
    const mediaStillThere = await fetch(`${baseUrl}${asset.url}`, { headers: originHeaders });
    assert.equal(mediaStillThere.status, 200);

    // 4. Create a valid backup, then simulate cold reload with a graphic that was on-air before restart
    // (neutralizeLiveVisibilityOnBoot marks OBS_VISIBILITY_UNKNOWN without confirming it is off-air in OBS)
    const dataDir = path.join(bridgeTempDir, '.stdq-runtime');
    const backup = await createBackup(dataDir);
    const onAirPatch = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { ...originHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        components: {
          banner: {
            ...TEMPLATE,
            visibleInOBS: true,
            customLogoUrl: asset.url,
          },
        },
      }),
    });
    assert.equal(onAirPatch.status, 200);
    // Simulate process restart / cold load from disk -> visibleInOBS neutralized, obsVisibilityState = OBS_VISIBILITY_UNKNOWN
    reloadStateAfterRestore();

    const restoreBlocked = await fetch(`${baseUrl}/api/station/recovery`, {
      method: 'POST',
      headers: { ...originHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'restore', id: backup.id, confirm: 'RESTAURAR' }),
    });
    assert.equal(restoreBlocked.status, 409);
    const restoreBody = await restoreBlocked.json() as { code?: string };
    assert.equal(restoreBody.code, 'GRAPHICS_VISIBILITY_UNKNOWN');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('06 Emergency Graphics Clear traverses scenes & groups, preserves camera/audio/stream, and reports ALL_CLEAR / PARTIAL / OBS_DISCONNECTED (F06-29..F06-33)', async () => {
  const guardian = new BroadcastGuardian();
  const ctx = makeHealthyContext({ streamActive: true });
  const mutated: Array<{ container: string; itemId: number; enabled: boolean }> = [];

  const mockAdapter = (failItemId?: number, connected = true) => ({
    isConnected: () => connected,
    getSceneList: async () => ({ scenes: [{ sceneName: 'CAM_PRINCIPAL' }, { sceneName: 'ENTREVISTA' }] }),
    getSceneItemList: async (sceneName: string) => {
      if (sceneName === 'CAM_PRINCIPAL') {
        return {
          sceneItems: [
            { sceneItemId: 1, sourceName: 'CAM_SONY', inputKind: 'v4l2_input', sceneItemEnabled: true },
            { sceneItemId: 2, sourceName: 'AUDIO — SONOBUS', inputKind: 'pulse_input_capture', sceneItemEnabled: true },
            { sceneItemId: 3, sourceName: 'OBS_MASTER_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: true },
            { sceneItemId: 4, sourceName: 'EXTERNAL_CHAT_WIDGET', inputKind: 'browser_source', sceneItemEnabled: true },
            { sceneItemId: 5, sourceName: 'GRP_OVERLAYS', isGroup: true, sceneItemEnabled: true },
          ],
        };
      }
      return {
        sceneItems: [
          { sceneItemId: 10, sourceName: 'OBS_MASTER_TICKER', inputKind: 'browser_source', sceneItemEnabled: true },
        ],
      };
    },
    getGroupSceneItemList: async () => ({
      sceneItems: [
        { sceneItemId: 21, sourceName: 'OBS_MASTER_BANNER', inputKind: 'browser_source', sceneItemEnabled: true },
        { sceneItemId: 22, sourceName: 'CAM_B_ANGLE', inputKind: 'v4l2_input', sceneItemEnabled: true },
      ],
    }),
    setSceneItemEnabled: async (container: string, itemId: number, enabled: boolean) => {
      if (failItemId === itemId) throw new Error('OBS item busy');
      mutated.push({ container, itemId, enabled });
    },
  });

  const aliases = new Set(['OBS_MASTER_LOWER_THIRD', 'OBS_MASTER_BANNER', 'OBS_MASTER_TICKER']);

  // F06-29 / F06-32 / F06-33: ALL_CLEAR hides 3 managed sources (including group member), leaves camera/audio/external browser untouched
  const allClear = await guardian.executeEmergencyGraphicsClear(mockAdapter(), aliases, ctx);
  assert.equal(allClear.status, 'ALL_CLEAR');
  assert.equal(allClear.attemptedManagedSources, 3);
  assert.equal(allClear.hiddenSources, 3);
  assert.equal(allClear.failures.length, 0);
  assert.equal(allClear.untouchedNonManagedSources, 4);
  assert.equal(allClear.cameraTouched, false);
  assert.equal(allClear.audioTouched, false);
  assert.equal(allClear.streamTouched, false);
  assert.equal(allClear.recordingTouched, false);
  assert.equal(allClear.publishedContentPreserved, true);
  assert.deepEqual(mutated.map((m) => m.itemId).sort((a, b) => a - b), [3, 10, 21]);

  // F06-30: One failure yields PARTIAL (never falsely reports ALL_CLEAR)
  mutated.length = 0;
  const partial = await guardian.executeEmergencyGraphicsClear(mockAdapter(21), aliases, ctx);
  assert.equal(partial.status, 'PARTIAL');
  assert.equal(partial.hiddenSources, 2);
  assert.equal(partial.failures.length, 1);

  // F06-31: Disconnected OBS yields OBS_DISCONNECTED (never ALL_CLEAR)
  const offline = await guardian.executeEmergencyGraphicsClear(mockAdapter(undefined, false), aliases, ctx);
  assert.equal(offline.status, 'OBS_DISCONNECTED');
  assert.equal(offline.hiddenSources, 0);
});

test('06 alerts never trigger automatic OBS stream/scene/audio mutations (F06-34)', () => {
  const alerts = new AlertEngine();
  const baseInput = {
    nowMonoMs: 100_000,
    nowWallMs: Date.now(),
    obsConnectionState: 'READY',
    streamActive: true,
    streamReconnecting: true,
    streamCongestion: 0.92,
    bitrateKbps: 400,
    bitrateQuality: 'VALID',
    activeFps: 14,
    averageRenderTimeMs: 28,
    windowFrameLossPercent: 18,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    cpuTempC: 94,
    availableMemoryGib: 0.9,
    acOnline: false,
    diskAvailableGib: 1.0,
    audioMutedWhileOnAir: ['AUDIO — SONOBUS'],
    audioProlongedSilenceSources: ['AUDIO — SONOBUS'],
    audioClippingSources: [],
  };
  alerts.evaluate(baseInput);
  alerts.evaluate({ ...baseInput, nowMonoMs: 160_000, nowWallMs: baseInput.nowWallMs + 60_000 });
  const active = alerts.getActiveAlerts();
  assert.ok(active.length > 0);
  // AlertEngine is strictly observational — exposes zero OBS mutation methods
  assert.equal(typeof (alerts as any).stopStream, 'undefined');
  assert.equal(typeof (alerts as any).startStream, 'undefined');
  assert.equal(typeof (alerts as any).setScene, 'undefined');
});

test('06 keyboard safety guard, IPC bypass boundary, and bounded sanitized operator audit export (F06-35, F06-36, F06-38, F06-40)', async () => {
  // F06-35: Keyboard guard logic verification in BroadcastGuardianBar.tsx
  const barSource = fs.readFileSync(path.resolve('src/components/guardian/BroadcastGuardianBar.tsx'), 'utf8');
  assert.match(barSource, /if\s*\(event\.repeat\)\s*return\s*true/);
  assert.match(barSource, /tag\s*===\s*'INPUT'\s*\|\|\s*tag\s*===\s*'TEXTAREA'\s*\|\|\s*tag\s*===\s*'SELECT'/);
  assert.match(barSource, /isContentEditable/);

  // F06-36: IPC preload/main boundary check — zero generic OBS command execution or arbitrary dispatch channels
  const preloadSrc = fs.readFileSync(path.resolve('desktop-app/preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.resolve('desktop-app/main.cjs'), 'utf8');
  for (const forbidden of [/obs:sendRequest/, /obs:dispatch/, /obs:execute/, /ToggleStream/, /StartStream/, /StopStream/]) {
    assert.doesNotMatch(preloadSrc, forbidden);
    assert.doesNotMatch(mainSrc, forbidden);
  }

  // F06-38 & F06-40: Bounded 500-entry audit buffer + sanitized incident bundle export with verified SHA256SUMS
  const guardian = new BroadcastGuardian();
  const ctx = makeHealthyContext();
  for (let i = 0; i < 620; i++) {
    await guardian.dispatchProtected(
      () => ctx,
      { actionId: 'SET_PREVIEW_SCENE', targetSceneName: 'ENTREVISTA' },
      async () => 'ok',
    );
  }
  const trail = guardian.getAuditTrail();
  assert.equal(trail.length, 500);
  assert.ok(guardian.getEstimatedAuditMemoryBytes() < 256 * 1024);

  // Inject synthetic secret fields onto raw audit object copy and verify allowlist strips them 100%
  const secretToken = 'SYNTH_SUPER_SECRET_PASSWORD_9911';
  const syntheticStreamKey = 'yt-live-synth-key-884422';
  const pollutedAudit = trail.slice(0, 5).map((e) => ({
    ...e,
    password: secretToken,
    streamKey: syntheticStreamKey,
    controlToken: 'tok-synthetic-7733',
  }));

  const snap = buildSyntheticLabSnapshot('on-air-healthy')!;
  const bundle = await buildSanitizedIncidentBundle({
    appVersion: '4.2.0-rc.1',
    health: snap.health,
    rawSamples: [],
    aggregatedBuckets: [],
    alerts: [],
    incidents: [],
    communicationDiagnostics: { connectionState: 'READY', password: secretToken, streamKey: syntheticStreamKey },
    graphicsHealth: { status: 'READY', controlToken: 'tok-synthetic-7733' },
    systemHealth: { platform: 'linux', arch: 'x64' },
    operatorAuditTrail: pollutedAudit as unknown as Array<Record<string, unknown>>,
  });

  assert.ok(bundle.files['operator-audit-trail.json']);
  for (const [name, content] of Object.entries(bundle.files)) {
    assert.ok(!content.includes(secretToken), `Secret leaked in ${name}`);
    assert.ok(!content.includes(syntheticStreamKey), `Stream key leaked in ${name}`);
    assert.ok(!content.includes('tok-synthetic-7733'), `Control token leaked in ${name}`);
  }

  // Verify SHA256SUMS matches every exported file
  for (const line of bundle.sha256Sums.trim().split('\n')) {
    const [expectedHash, fileName] = line.split(/\s+/);
    const actualHash = crypto.createHash('sha256').update(bundle.files[fileName]).digest('hex');
    assert.equal(actualHash, expectedHash, `SHA256 mismatch for ${fileName}`);
  }
});

test.after(() => {
  fs.rmSync(bridgeTempDir, { recursive: true, force: true });
});
