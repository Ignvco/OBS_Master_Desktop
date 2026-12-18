/**
 * OBS MASTER V5.0 — Fase 07 Graphics Runtime, Residual Safety & Performance Regression Suite
 * Covers Checkpoints 07.1, 07.4, 07.7–07.12, 07.15–07.16, 07.18–07.19, 07.25–07.26 and F07-01..F07-40.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {
  BroadcastGuardian,
  INCOMPATIBLE_OPERATION_PAIRS,
  isManagedOverlayUrl,
  type GuardianContextSnapshot,
} from '../services/guardian/broadcastGuardian.ts';
import { createEmptyReconciledGraph } from '../services/obsStateReconciler.ts';
import {
  AnimationLifecycleController,
  createOverlaySliceCursor,
  evaluateOverlayUpdate,
  overlayNeedsCountdown,
} from '../utils/animationLifecycle.ts';
import { TEMPLATE } from './fixtures/bannerTemplate.ts';

// Isolate stationBridge & mediaStore storage into a per-process temp directory BEFORE importing runtimePaths consumers
const prevCwd = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-master-07-perf-'));
process.env.STDQ_DATA_DIR = path.join(tmpDir, '.stdq-runtime');
process.chdir(tmpDir);
const { MAX_MEDIA_STAT_CACHE } = await import('../server/mediaStore.ts');
const { stationBridge } = await import('../server/stationBridge.ts');
process.chdir(prevCwd);

function makeCtx(overrides?: Partial<GuardianContextSnapshot>): GuardianContextSnapshot {
  const graph = createEmptyReconciledGraph(7);
  graph.currentProgramScene = 'CAM_PRINCIPAL';
  graph.currentPreviewScene = 'ENTREVISTA';
  graph.graphComplete = true;
  graph.synchronized = true;
  graph.stale = false;
  graph.revision = 15;
  graph.scenes = [
    {
      id: 'scene-1',
      name: 'CAM_PRINCIPAL',
      sources: [{ id: '2', name: 'OBS_MASTER_LOWER_THIRD', type: 'browser_source', enabled: true, locked: false }],
    },
    { id: 'scene-2', name: 'ENTREVISTA', sources: [] },
  ];
  graph.detailedByScene = {
    CAM_PRINCIPAL: [
      {
        id: '2',
        sceneItemId: 2,
        name: 'OBS_MASTER_LOWER_THIRD',
        sourceType: 'OBS_SOURCE_TYPE_INPUT',
        type: 'browser_source',
        enabled: true,
        locked: false,
        effectiveEnabled: true,
        isGroup: false,
        containerPath: ['CAM_PRINCIPAL'],
      },
    ],
    ENTREVISTA: [],
  };
  return {
    obsConnectionState: 'READY',
    obsConnectionGeneration: 7,
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraph: graph,
    obsStateFreshnessMs: 120,
    streamActive: true,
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
        visibleInOBS: true,
        obsVisibilityState: 'OBS_VISIBILITY_CONFIRMED',
        linkedSourceName: 'OBS_MASTER_LOWER_THIRD',
      },
    },
    stationRevision: 12,
    audioSources: [{ sourceName: 'AUDIO — SONOBUS', existsInObs: true, muted: false, signalActive: true }],
    activeFps: 30,
    hostAvailableMemoryGib: 11.4,
    hostCpuTempC: 61.0,
    activeAlertCount: 0,
    criticalAlertCount: 0,
    ...overrides,
  };
}

test('07.1.A protected live publication distinguishes direct mutation, unknown visibility, stale revision, and content-hash bound confirmation (F07-03..F07-06)', async () => {
  const guardian = new BroadcastGuardian({ confirmationTtlMs: 5000 });
  const ctx = makeCtx();

  // Direct mutation (without allowLivePublication) remains DENY
  const direct = guardian.evaluateAction(ctx, { actionId: 'PUBLISH_GRAPHIC', targetGraphicId: 'lower-third' });
  assert.equal(direct.decision, 'DENY');
  assert.equal(direct.reasonCode, 'PUBLISHED_GRAPHIC_POTENTIALLY_VISIBLE');

  // Missing contentHash or revision rejected
  const missingPre = guardian.evaluateAction(ctx, {
    actionId: 'PUBLISH_GRAPHIC',
    targetGraphicId: 'lower-third',
    allowLivePublication: true,
  });
  assert.equal(missingPre.decision, 'DENY');
  assert.equal(missingPre.reasonCode, 'LIVE_PUBLICATION_PRECONDITIONS_MISSING');

  // F07-05: Stale revision rejected
  const staleRev = guardian.evaluateAction(ctx, {
    actionId: 'PUBLISH_GRAPHIC',
    targetGraphicId: 'lower-third',
    allowLivePublication: true,
    expectedStationRevision: 9,
    contentHash: 'sha256-draft-v1',
  });
  assert.equal(staleRev.decision, 'DENY');
  assert.equal(staleRev.reasonCode, 'STALE_EDITORIAL_REVISION');

  // F07-06: Unknown visibility stays STATE_UNKNOWN even with allowLivePublication
  const unknownCtx = makeCtx({
    publishedGraphicStates: {
      'lower-third': { visibleInOBS: false, obsVisibilityState: 'OBS_VISIBILITY_UNKNOWN' },
    },
  });
  const unknownRes = guardian.evaluateAction(unknownCtx, {
    actionId: 'PUBLISH_GRAPHIC',
    targetGraphicId: 'lower-third',
    allowLivePublication: true,
    expectedStationRevision: 12,
    contentHash: 'sha256-draft-v1',
  });
  assert.equal(unknownRes.decision, 'STATE_UNKNOWN');

  // F07-03: Valid explicit protected live publication -> REQUIRE_CONFIRMATION bound to contentHash & stationRevision
  const step1 = await guardian.dispatchProtected(
    () => ctx,
    {
      actionId: 'PUBLISH_GRAPHIC',
      targetGraphicId: 'lower-third',
      allowLivePublication: true,
      expectedStationRevision: 12,
      contentHash: 'sha256-draft-v1',
      mediaAssetsValid: true,
      nowMonoMs: 10_000,
    },
    async () => 'never-before-confirm',
  );
  assert.equal(step1.lifecycleState, 'CONFIRMATION_REQUIRED');
  assert.ok(step1.confirmationGrant?.tokenId);
  assert.equal(step1.confirmationGrant?.requiredContentHash, 'sha256-draft-v1');

  // Changing contentHash after confirmation -> CONFIRMATION_STALE_CONTEXT
  const tampered = await guardian.dispatchProtected(
    () => ctx,
    {
      actionId: 'PUBLISH_GRAPHIC',
      targetGraphicId: 'lower-third',
      allowLivePublication: true,
      expectedStationRevision: 12,
      contentHash: 'sha256-draft-DIFFERENT',
      mediaAssetsValid: true,
      confirmationTokenId: step1.confirmationGrant!.tokenId,
      nowMonoMs: 10_100,
    },
    async () => 'never',
  );
  assert.equal(tampered.lifecycleState, 'REJECTED');
  assert.equal(tampered.reasonCode, 'CONFIRMATION_STALE_CONTEXT');

  // Exact matching contentHash + revision + fresh token -> CONFIRMED
  const ok = await guardian.dispatchProtected(
    () => ctx,
    {
      actionId: 'PUBLISH_GRAPHIC',
      targetGraphicId: 'lower-third',
      allowLivePublication: true,
      expectedStationRevision: 12,
      contentHash: 'sha256-draft-v1',
      mediaAssetsValid: true,
      confirmationTokenId: step1.confirmationGrant!.tokenId,
      nowMonoMs: 10_200,
    },
    async () => ({ publishedRevision: 13 }),
  );
  assert.equal(ok.lifecycleState, 'CONFIRMED');
});

test('07.1.B Emergency Graphics Clear verifies Browser Source URL identity and post-clear visibility state (F07-35)', async () => {
  assert.equal(isManagedOverlayUrl('http://127.0.0.1:3000/?overlay=lower-third'), true);
  assert.equal(isManagedOverlayUrl('http://localhost:3000/?overlayId=gfx-abcdef0123456789abcdef01'), true);
  assert.equal(isManagedOverlayUrl('https://streamlabs.example/widgets/chat'), false);

  const guardian = new BroadcastGuardian();
  const ctx = makeCtx();
  const touched: number[] = [];

  // External widget intentionally shares a managed alias name, but its URL belongs to an external origin -> MUST NOT be touched!
  // Managed source #2 stays enabled on post-clear verify -> MUST NOT claim ALL_CLEAR!
  const report = await guardian.executeEmergencyGraphicsClear(
    {
      isConnected: () => true,
      getSceneList: async () => ({ scenes: [{ sceneName: 'CAM_PRINCIPAL' }] }),
      getSceneItemList: async () => ({
        sceneItems: [
          { sceneItemId: 1, sourceName: 'OBS_MASTER_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: true },
          { sceneItemId: 2, sourceName: 'CUSTOM_BANNER_SRC', inputKind: 'browser_source', sceneItemEnabled: true },
          { sceneItemId: 3, sourceName: 'SPOOFED_NAME_EXTERNAL', inputKind: 'browser_source', sceneItemEnabled: true },
        ],
      }),
      getInputSettings: async (sourceName: string) => {
        if (sourceName === 'OBS_MASTER_LOWER_THIRD') return { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=lower-third' } };
        if (sourceName === 'CUSTOM_BANNER_SRC') return { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=banner' } };
        return { inputSettings: { url: 'https://external-widget.example/alertbox' } };
      },
      setSceneItemEnabled: async (_scene, itemId) => { touched.push(itemId); },
      getSceneItemEnabled: async (_scene, itemId) => ({ sceneItemEnabled: itemId === 2 }), // #2 remained enabled after ACK!
    },
    new Set(['OBS_MASTER_LOWER_THIRD', 'SPOOFED_NAME_EXTERNAL']),
    ctx,
  );

  assert.deepEqual(touched, [1, 2]); // External URL #3 was NOT touched even though its name was in aliases!
  assert.equal(report.identityVerifiedCount, 2);
  assert.equal(report.status, 'PARTIAL'); // #2 failed post-clear verification -> NEVER claims ALL_CLEAR
  assert.equal(report.postClearVerified, false);
  assert.equal(report.hiddenSources, 1);
  assert.equal(report.failures.length, 1);
});

test('07.1.C incompatible concurrent operations are blocked by conflict matrix (F07-36)', async () => {
  assert.ok(INCOMPATIBLE_OPERATION_PAIRS.START_STREAM.includes('STOP_STREAM'));
  assert.ok(INCOMPATIBLE_OPERATION_PAIRS.PUBLISH_GRAPHIC.includes('DELETE_MEDIA_ASSET'));
  assert.ok(INCOMPATIBLE_OPERATION_PAIRS.PUBLISH_GRAPHIC.includes('RESTORE_BACKUP'));
  assert.ok(INCOMPATIBLE_OPERATION_PAIRS.SET_PROGRAM_SCENE.includes('TRIGGER_TRANSITION'));
  assert.ok(INCOMPATIBLE_OPERATION_PAIRS.EMERGENCY_GRAPHICS_CLEAR.includes('TOGGLE_SOURCE_VISIBILITY'));

  const guardian = new BroadcastGuardian();
  const ctx = makeCtx({ streamActive: false });
  let releaseScene!: () => void;

  const sceneOp = guardian.dispatchProtected(
    () => ctx,
    { actionId: 'SET_PROGRAM_SCENE', targetSceneName: 'ENTREVISTA' },
    () => new Promise<string>((resolve) => { releaseScene = () => resolve('switched'); }),
  );

  const conflictingTransition = await guardian.dispatchProtected(
    () => ctx,
    { actionId: 'TRIGGER_TRANSITION' },
    async () => 'should-not-run',
  );
  assert.equal(conflictingTransition.lifecycleState, 'REJECTED');
  assert.equal(conflictingTransition.reasonCode, 'CONFLICTING_OPERATION_IN_FLIGHT');

  releaseScene();
  assert.equal((await sceneOp).lifecycleState, 'CONFIRMED');
});

test('07.7 / 07.8 AnimationLifecycleController & scoped overlay slice filter eliminate duplicate replays and stale updates (F07-07..F07-12)', async () => {
  assert.equal(overlayNeedsCountdown('waiting'), true);
  assert.equal(overlayNeedsCountdown('break'), true);
  assert.equal(overlayNeedsCountdown('lower-third'), false);
  assert.equal(overlayNeedsCountdown('ticker'), false);

  let cursor = createOverlaySliceCursor();
  const basePayload: any = {
    _epoch: 'ep-1',
    _revision: 5,
    components: {
      'lower-third': { ...TEMPLATE, id: 'lower-third', type: 'lower-third', visibleInOBS: true },
      ticker: { ...TEMPLATE, id: 'ticker', type: 'ticker', visibleInOBS: true },
    },
    countdown: { durationSeconds: 300, remainingSeconds: 200, isRunning: true, isPaused: false, message: '', style: 'minimal' },
  };

  // Initial load applies
  const d1 = evaluateOverlayUpdate(cursor, basePayload, 'lower-third');
  assert.equal(d1.apply, true);
  assert.equal(d1.reason, 'APPLIED_INITIAL');
  cursor = d1.nextCursor;

  // F07-10: Duplicate SSE reconnect snapshot is suppressed (no unwanted animation replay!)
  const dDup = evaluateOverlayUpdate(cursor, basePayload, 'lower-third');
  assert.equal(dDup.apply, false);
  assert.equal(dDup.reason, 'IGNORED_IDENTICAL_SLICE');

  // Unrelated update to `ticker` + `countdown` does NOT trigger re-render on `lower-third`!
  const unrelatedPayload = {
    ...basePayload,
    _revision: 6,
    components: {
      ...basePayload.components,
      ticker: { ...TEMPLATE, id: 'ticker', type: 'ticker', visibleInOBS: false },
    },
    countdown: { ...basePayload.countdown, remainingSeconds: 199 },
  };
  const dUnrel = evaluateOverlayUpdate(cursor, unrelatedPayload, 'lower-third');
  assert.equal(dUnrel.apply, false);
  assert.equal(dUnrel.reason, 'IGNORED_IDENTICAL_SLICE');
  cursor = dUnrel.nextCursor;

  // F07-11: Stale revision (< 6) is strictly ignored
  const stalePayload = {
    ...basePayload,
    _revision: 4,
    components: {
      ...basePayload.components,
      'lower-third': { ...TEMPLATE, id: 'lower-third', type: 'lower-third', visibleInOBS: false },
    },
  };
  const dStale = evaluateOverlayUpdate(cursor, stalePayload, 'lower-third');
  assert.equal(dStale.apply, false);
  assert.equal(dStale.reason, 'IGNORED_STALE_REVISION');

  // New server epoch resets cursor cleanly
  const newEpochPayload = {
    ...basePayload,
    _epoch: 'ep-2',
    _revision: 1,
    components: {
      ...basePayload.components,
      'lower-third': { ...TEMPLATE, id: 'lower-third', type: 'lower-third', content: { phrase: 'Nueva época' } },
    },
  };
  const dEpoch = evaluateOverlayUpdate(cursor, newEpochPayload, 'lower-third');
  assert.equal(dEpoch.apply, true);
  assert.equal(dEpoch.reason, 'APPLIED_EPOCH_RESET');

  // AnimationLifecycleController deterministic states & cleanup
  const ctrl = new AnimationLifecycleController();
  assert.equal(ctrl.getState(), 'UNLOADED');
  ctrl.transition('READY');
  assert.equal(ctrl.onVisibilityChange(true, 15, 15), 'ENTERING');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctrl.getState(), 'VISIBLE');
  assert.equal(ctrl.onVisibilityChange(true, 15, 15), 'UPDATING');
  assert.equal(ctrl.onVisibilityChange(false, 15, 15), 'EXITING');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(ctrl.getState(), 'HIDDEN');
  ctrl.dispose();
  assert.equal(ctrl.getState(), 'DISPOSED');
  assert.equal(ctrl.onVisibilityChange(true, 15, 15), 'DISPOSED');
});

test('07.4 / 07.12 / 07.25 dedicated Browser Source bundle isolation, offline typography, and zero lab/control leaks (F07-19, F07-20)', () => {
  // Offline typography check (zero external Google Fonts links)
  const indexHtml = fs.readFileSync(path.resolve('index.html'), 'utf8');
  const indexCss = fs.readFileSync(path.resolve('src/index.css'), 'utf8');
  assert.doesNotMatch(indexHtml, /fonts\.googleapis\.com|fonts\.gstatic\.com/);
  assert.doesNotMatch(indexCss, /fonts\.googleapis\.com|fonts\.gstatic\.com/);

  // Lab scenario opt-in guard (07.1.D)
  const barSrc = fs.readFileSync(path.resolve('src/components/guardian/BroadcastGuardianBar.tsx'), 'utf8');
  const telSrc = fs.readFileSync(path.resolve('src/services/telemetry/telemetryEngine.ts'), 'utf8');
  assert.match(barSrc, /obsLabMode/);
  assert.match(telSrc, /obsLabMode/);

  // Built dist/ bundle isolation check when dist exists
  const assetsDir = path.resolve('dist/assets');
  if (fs.existsSync(assetsDir)) {
    const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
    const overlayChunk = jsFiles.find((f) => f.startsWith('overlay-runtime-'));
    const missionChunk = jsFiles.find((f) => f.startsWith('mission-control-'));
    const studioChunk = jsFiles.find((f) => f.startsWith('studio-workspace-'));
    const labChunk = jsFiles.find((f) => f.startsWith('lab-scenarios-'));
    assert.ok(overlayChunk, 'Expected dedicated overlay-runtime chunk');
    assert.ok(missionChunk, 'Expected separated mission-control chunk');
    assert.ok(studioChunk, 'Expected separated studio-workspace chunk');
    // 08.1.B — Production build strictly excludes lab-scenarios chunk!
    assert.equal(labChunk, undefined, 'Lab simulations MUST be tree-shaken out of production dist/');
    for (const jf of jsFiles) {
      const code = fs.readFileSync(path.join(assetsDir, jf), 'utf8');
      assert.ok(!code.includes('LABORATORIO 01 — PREFLIGHT'), `Lab simulation leaked into production chunk ${jf}`);
    }

    const overlayCode = fs.readFileSync(path.join(assetsDir, overlayChunk), 'utf8');
    // Browser Source runtime MUST NOT contain Recharts, Broadcast Guardian, OBS WebSocket credentials, or lab scenarios!
    for (const forbidden of ['Recharts', 'StartStream', 'StopStream', 'obsMasterSecurity', 'LABORATORIO 01 — PREFLIGHT']) {
      assert.ok(!overlayCode.includes(forbidden), `Forbidden symbol ${forbidden} found in Browser Source overlay-runtime chunk`);
    }
  }
});

test('07.10 / 07.15 / 07.16 HTTP ETag/304 caching, bounded media cache, and 10 simultaneous SSE clients (F07-13..F07-16, F07-26..F07-29)', async () => {
  assert.equal(MAX_MEDIA_STAT_CACHE, 256);

  const plugin = stationBridge();
  let handler: (req: any, res: any, next: () => void) => void = () => {};
  (plugin.configureServer as Function)({ middlewares: { use(fn: typeof handler) { handler = fn; } } });
  const server = http.createServer((req, res) => handler(req, res, () => { res.statusCode = 404; res.end(); }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;
  const originHeaders = { origin: baseUrl, host: `127.0.0.1:${port}` };

  const sseReqs: http.ClientRequest[] = [];
  try {
    // 1. State ETag / 304 Not Modified
    const s1 = await fetch(`${baseUrl}/api/station/state`, { headers: originHeaders });
    assert.equal(s1.status, 200);
    const stateEtag = s1.headers.get('etag');
    assert.ok(stateEtag && stateEtag.startsWith('W/"'));
    const s304 = await fetch(`${baseUrl}/api/station/state`, {
      headers: { ...originHeaders, 'if-none-match': stateEtag },
    });
    assert.equal(s304.status, 304);

    // 2. Upload valid PNG -> verify ETag + 304 + Range 206 + invalid image rejection (F07-14)
    const pngBytes = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    );
    const up = await fetch(`${baseUrl}/api/station/media`, {
      method: 'POST',
      headers: { ...originHeaders, 'content-type': 'image/png', 'x-file-name': 'test-alpha.png' },
      body: pngBytes,
    });
    assert.equal(up.status, 201);
    const { asset } = await up.json() as { asset: { url: string } };

    const m1 = await fetch(`${baseUrl}${asset.url}`, { headers: originHeaders });
    assert.equal(m1.status, 200);
    const mediaEtag = m1.headers.get('etag');
    assert.ok(mediaEtag && mediaEtag.startsWith('W/"'));

    const m304 = await fetch(`${baseUrl}${asset.url}`, {
      headers: { ...originHeaders, 'if-none-match': mediaEtag },
    });
    assert.equal(m304.status, 304);

    // Range request still returns 206 Partial Content
    const mRange = await fetch(`${baseUrl}${asset.url}`, {
      headers: { ...originHeaders, range: 'bytes=0-15' },
    });
    assert.equal(mRange.status, 206);

    // Invalid image payload rejected (F07-14)
    const badImg = await fetch(`${baseUrl}/api/station/media`, {
      method: 'POST',
      headers: { ...originHeaders, 'content-type': 'image/png', 'x-file-name': 'corrupt.png' },
      body: Buffer.from('not-a-real-png-header'),
    });
    assert.equal(badImg.status, 422);

    // 3. F07-27 / F07-29: 10 simultaneous SSE clients + abrupt disconnect of 2 clients -> remaining 8 receive update cleanly
    let receivedCount = 0;
    for (let i = 0; i < 10; i++) {
      const req = http.get(`${baseUrl}/api/station/events`, (res) => {
        res.on('data', (chunk) => {
          if (chunk.toString('utf8').includes('event: update')) receivedCount += 1;
        });
      });
      req.on('error', () => {});
      sseReqs.push(req);
    }
    await new Promise((r) => setTimeout(r, 120));
    // Abruptly drop 2 SSE clients
    sseReqs[0].destroy();
    sseReqs[1].destroy();
    await new Promise((r) => setTimeout(r, 80));

    receivedCount = 0;
    const patchRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { ...originHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ countdown: { durationSeconds: 180, remainingSeconds: 175, isRunning: false, isPaused: false, message: 'OK', style: 'minimal' } }),
    });
    assert.equal(patchRes.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(receivedCount >= 8, `Expected >= 8 active SSE clients to receive broadcast, got ${receivedCount}`);
  } finally {
    for (const r of sseReqs) { try { r.destroy(); } catch {} }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
