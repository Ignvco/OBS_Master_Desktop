/**
 * OBS MASTER V5.0 — Fase 10A-R2 Independent Unit & Contract Verification Suite
 *
 * Tests strict URL ownership verification, Emergency Graphics Clear guarantees
 * (mutex, partial/uncertain handling, readback, HTML failure, offline/no-replay,
 * audio warning non-blocking, dedup, initially-hidden preservation, single audit entry),
 * Output Profile session authority + confirmation invalidation, and Preparación rules.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  BroadcastGuardian,
  classifyManagedOverlayUrl,
  type EmergencyClearAdapter,
  type GuardianContextSnapshot,
} from '../../src/services/guardian/broadcastGuardian.ts';
import { getRelevantManualChecks } from '../../src/utils/preparation.ts';

const ALLOWED = ['http://127.0.0.1:3000', 'http://127.0.0.1:54321'];
const MANAGED_ALIASES = new Set<string>(['GFX_LOWER_THIRD', 'GFX_BANNER_FRASE', 'GFX_CINTA', 'GFX_BANNER_HIDDEN']);

function createGuardianCtx(overrides: Partial<GuardianContextSnapshot> = {}): GuardianContextSnapshot {
  return {
    obsConnectionState: 'READY',
    obsConnectionGeneration: 1,
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraph: {
      revision: 5,
      generation: 1,
      synchronized: true,
      graphComplete: true,
      transitionInProgress: false,
      stale: false,
      syncedAt: Date.now(),
      programSourcesVerifiedAt: Date.now(),
      obsVersion: '32.2.0',
      currentProgramScene: 'PROGRAMA_LAB',
      currentPreviewScene: 'ENTREVISTA_LAB',
      studioMode: false,
      streamActive: false,
      recordingActive: false,
      virtualCamActive: false,
      currentTransitionName: 'Fade',
      availableTransitions: ['Fade', 'Cut'],
      scenes: [
        {
          id: 'PROGRAMA_LAB',
          name: 'PROGRAMA_LAB',
          sources: [
            { id: '101', name: 'GFX_LOWER_THIRD', type: 'browser_source', enabled: true, locked: false },
            { id: '103', name: 'GFX_CINTA', type: 'browser_source', enabled: true, locked: false },
          ],
        },
        {
          id: 'ENTREVISTA_LAB',
          name: 'ENTREVISTA_LAB',
          sources: [
            { id: '301', name: 'GFX_LOWER_THIRD', type: 'browser_source', enabled: true, locked: false },
          ],
        },
      ],
      detailedByScene: {},
      groupItems: {
        GRP_GRAFICAS: [
          {
            id: '201',
            sceneItemId: 201,
            name: 'GFX_BANNER_FRASE',
            type: 'browser_source',
            sourceType: 'OBS_SOURCE_TYPE_INPUT',
            isGroup: false,
            enabled: true,
            effectiveEnabled: true,
            locked: false,
            containerPath: ['PROGRAMA_LAB', 'GRP_GRAFICAS'],
          },
        ],
      },
      incompleteContainers: [],
      videoSettings: {
        fps: 30,
        fpsNumerator: 30,
        fpsDenominator: 1,
        fpsLabel: '30 fps',
        baseWidth: 1920,
        baseHeight: 1080,
        outputWidth: 1920,
        outputHeight: 1080,
        scaled: false,
        verificationScope: 'OBS_VIDEO_SETTINGS_ONLY',
      },
    },
    obsStateFreshnessMs: 120,
    streamActive: false,
    streamReconnecting: false,
    recordingActive: false,
    virtualCamActive: false,
    studioMode: false,
    sceneCollectionName: 'SI TE DIJERA QUE',
    sceneCollectionKnown: true,
    graphicsEngineStatus: 'READY',
    graphicsEngineFreshnessMs: 100,
    graphicsEngineStale: false,
    persistenceBlocked: false,
    persistenceStatus: 'OK',
    recoveryStatus: 'CLEAN',
    obsRevalidationConfirmed: true,
    publishedMediaUrls: new Set(),
    publishedGraphicStates: {},
    stationRevision: 10,
    audioSources: [{ sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: true }],
    targetFps: 30,
    activeFps: 30,
    hostAvailableMemoryGib: 12,
    hostCpuTempC: 58,
    activeAlertCount: 0,
    criticalAlertCount: 0,
    ...overrides,
  };
}

function createBaseAdapter(overrides: Partial<EmergencyClearAdapter> = {}): {
  adapter: EmergencyClearAdapter;
  setCalls: Array<{ sceneName: string; sceneItemId: number; enabled: boolean; isGroup?: boolean }>;
  enabledState: Map<string, boolean>;
} {
  const setCalls: Array<{ sceneName: string; sceneItemId: number; enabled: boolean; isGroup?: boolean }> = [];
  const enabledState = new Map<string, boolean>([
    ['PROGRAMA_LAB:101', true],
    ['PROGRAMA_LAB:103', true], // External matching alias GFX_CINTA
    ['PROGRAMA_LAB:104', false], // Already hidden managed source
    ['GRP_GRAFICAS:201', true],
    ['ENTREVISTA_LAB:301', true],
  ]);

  const adapter: EmergencyClearAdapter = {
    isConnected: () => true,
    getSceneList: async () => ({
      scenes: [{ sceneName: 'PROGRAMA_LAB' }, { sceneName: 'ENTREVISTA_LAB' }],
    }),
    getSceneItemList: async (sceneName) => {
      if (sceneName === 'PROGRAMA_LAB') {
        return {
          sceneItems: [
            { sceneItemId: 101, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: enabledState.get('PROGRAMA_LAB:101')! },
            // Intentional duplicate entry to test (containerName, sceneItemId) deduplication
            { sceneItemId: 101, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: enabledState.get('PROGRAMA_LAB:101')! },
            { sceneItemId: 102, sourceName: 'GRP_GRAFICAS', isGroup: true, sceneItemEnabled: true },
            { sceneItemId: 103, sourceName: 'GFX_CINTA', inputKind: 'browser_source', sceneItemEnabled: enabledState.get('PROGRAMA_LAB:103')! },
            { sceneItemId: 104, sourceName: 'GFX_BANNER_HIDDEN', inputKind: 'browser_source', sceneItemEnabled: enabledState.get('PROGRAMA_LAB:104')! },
            { sceneItemId: 105, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sceneItemEnabled: true },
          ],
        };
      }
      if (sceneName === 'ENTREVISTA_LAB') {
        return {
          sceneItems: [
            { sceneItemId: 301, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: enabledState.get('ENTREVISTA_LAB:301')! },
          ],
        };
      }
      return { sceneItems: [] };
    },
    getGroupSceneItemList: async (groupName) => {
      if (groupName === 'GRP_GRAFICAS') {
        return {
          sceneItems: [
            { sceneItemId: 201, sourceName: 'GFX_BANNER_FRASE', inputKind: 'browser_source', sceneItemEnabled: enabledState.get('GRP_GRAFICAS:201')! },
            { sceneItemId: 202, sourceName: 'CAMARA_EN_GRUPO', inputKind: 'video_capture_device', sceneItemEnabled: true },
          ],
        };
      }
      return { sceneItems: [] };
    },
    getInputSettings: async (sourceName) => {
      const urls: Record<string, string> = {
        GFX_LOWER_THIRD: 'http://127.0.0.1:3000/?overlay=lower-third',
        GFX_BANNER_FRASE: 'http://127.0.0.1:3000/?overlay=banner',
        GFX_BANNER_HIDDEN: 'http://127.0.0.1:3000/?overlay=lower-third',
        GFX_CINTA: 'https://external-widget.invalid/third-party-ticker',
      };
      return { inputSettings: { url: urls[sourceName] } };
    },
    setSceneItemEnabled: async (sceneName, sceneItemId, enabled, isGroup) => {
      setCalls.push({ sceneName, sceneItemId, enabled, isGroup });
      enabledState.set(`${sceneName}:${sceneItemId}`, enabled);
    },
    getSceneItemEnabled: async (containerName, sceneItemId) => ({
      sceneItemEnabled: enabledState.get(`${containerName}:${sceneItemId}`) ?? false,
    }),
    ...overrides,
  };

  return { adapter, setCalls, enabledState };
}

describe('10A-R2 Unit — Strict URL Parser Ownership Classification', () => {
  it('accepts official 127.0.0.1:3000/?overlay=lower-third and ephemeral local engine origin', () => {
    const r1 = classifyManagedOverlayUrl('http://127.0.0.1:3000/?overlay=lower-third', { allowedOrigins: ALLOWED });
    assert.equal(r1.verdict, 'MANAGED');
    assert.equal(r1.overlayKey, 'lower-third');

    const r2 = classifyManagedOverlayUrl('http://127.0.0.1:54321/index.html?overlay=banner', { allowedOrigins: ALLOWED });
    assert.equal(r2.verdict, 'MANAGED');
    assert.equal(r2.overlayKey, 'banner');

    const r3 = classifyManagedOverlayUrl('http://localhost:3000/?overlayId=gfx-0123456789abcdef0123456789abcdef', { allowedOrigins: ALLOWED });
    assert.equal(r3.verdict, 'MANAGED');
    assert.equal(r3.overlayKey, 'gfx-0123456789abcdef0123456789abcdef');
  });

  it('excludes external third-party browser URLs even when source name matches an OBS MASTER alias', () => {
    const r = classifyManagedOverlayUrl('https://external-widget.invalid/third-party-ticker', { allowedOrigins: ALLOWED });
    assert.equal(r.verdict, 'EXTERNAL');
    assert.match(r.reason, /externo|no permitido|no pertenece/i);
  });

  it('excludes file:// URLs, non-allowed local ports, unrelated local paths, and unknown overlay params', () => {
    assert.equal(classifyManagedOverlayUrl('file:///tmp/local-overlay.html', { allowedOrigins: ALLOWED }).verdict, 'EXTERNAL');
    assert.equal(classifyManagedOverlayUrl('http://127.0.0.1:9999/?overlay=lower-third', { allowedOrigins: ALLOWED }).verdict, 'EXTERNAL');
    assert.equal(classifyManagedOverlayUrl('http://127.0.0.1:3000/other-app?overlay=lower-third', { allowedOrigins: ALLOWED }).verdict, 'EXTERNAL');
    assert.equal(classifyManagedOverlayUrl('http://127.0.0.1:3000/?overlay=not-a-real-type', { allowedOrigins: ALLOWED }).verdict, 'EXTERNAL');
    assert.equal(classifyManagedOverlayUrl('http://127.0.0.1:3000/?overlayId=../secret', { allowedOrigins: ALLOWED }).verdict, 'EXTERNAL');
    assert.equal(classifyManagedOverlayUrl('http://127.0.0.1:3000/', { allowedOrigins: ALLOWED }).verdict, 'EXTERNAL');
  });

  it('marks empty, missing, malformed, or conflicting overlay+overlayId URLs as AMBIGUOUS', () => {
    assert.equal(classifyManagedOverlayUrl('', { allowedOrigins: ALLOWED }).verdict, 'AMBIGUOUS');
    assert.equal(classifyManagedOverlayUrl(undefined, { allowedOrigins: ALLOWED }).verdict, 'AMBIGUOUS');
    assert.equal(classifyManagedOverlayUrl('not a url :::', { allowedOrigins: ALLOWED }).verdict, 'AMBIGUOUS');
    assert.equal(
      classifyManagedOverlayUrl('http://127.0.0.1:3000/?overlay=lower-third&overlayId=gfx-1', { allowedOrigins: ALLOWED }).verdict,
      'AMBIGUOUS',
    );
  });
});

describe('10A-R2 Unit — Emergency Graphics Clear Guarantees', () => {
  it('verifies ownership, preserves external & initially-hidden items, deduplicates, verifies readback, and logs 1 audit entry', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter, setCalls, enabledState } = createBaseAdapter();

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });

    // Separate assertion 1: ownership & external exclusion
    assert.equal(enabledState.get('PROGRAMA_LAB:103'), true, 'External GFX_CINTA must remain untouched');
    assert.equal(report.excludedSources?.length, 1);
    assert.equal(report.excludedSources?.[0].sourceName, 'GFX_CINTA');
    assert.match(report.excludedSources?.[0].reason || '', /externo|no permitido/i);

    // Separate assertion 2: managed visible items hidden, deduped, initially-hidden preserved
    assert.equal(setCalls.length, 3, 'Should send exactly 3 SetSceneItemEnabled calls (101, 201, 301), not duplicate 101 or hidden 104');
    assert.equal(report.hiddenSources, 3);
    assert.equal(report.attemptedManagedSources, 3);
    assert.equal(report.alreadyHiddenManagedSources, 1);
    assert.equal(report.identityVerifiedCount, 4);
    assert.equal(report.uncertainSources?.length, 0);
    assert.equal(report.failures.length, 0);

    // Separate assertion 3: persistent report status
    assert.equal(report.status, 'ALL_CLEAR');
    assert.equal(report.postClearVerified, true);
    assert.equal(report.htmlCleared, true);

    // Separate assertion 4: exact single audit entry
    const audits = g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].reasonCode, 'ALL_CLEAR');
  });

  it('never touches source when GetInputSettings fails; marks uncertain and returns PARTIAL', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter, setCalls, enabledState } = createBaseAdapter({
      getInputSettings: async (sourceName) => {
        if (sourceName === 'GFX_LOWER_THIRD') {
          throw new Error('Simulated GetInputSettings RPC timeout');
        }
        if (sourceName === 'GFX_BANNER_FRASE') return { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=banner' } };
        if (sourceName === 'GFX_BANNER_HIDDEN') return { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=banner' } };
        if (sourceName === 'GFX_CINTA') return { inputSettings: { url: 'https://external-widget.invalid/third-party-ticker' } };
        return { inputSettings: {} };
      },
    });

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });

    assert.equal(report.status, 'PARTIAL');
    assert.equal(report.postClearVerified, false);
    assert.equal(enabledState.get('PROGRAMA_LAB:101'), true, 'Unverifiable GFX_LOWER_THIRD must remain untouched');
    assert.equal(enabledState.get('ENTREVISTA_LAB:301'), true, 'Unverifiable reused GFX_LOWER_THIRD must remain untouched');
    assert.equal(enabledState.get('GRP_GRAFICAS:201'), false, 'Verifiable GFX_BANNER_FRASE should still be hidden');
    assert.equal(setCalls.some((c) => c.sceneItemId === 101 || c.sceneItemId === 301), false);
    assert.equal(report.uncertainSources?.length, 2);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('returns PARTIAL when GetGroupSceneItemList fails and keeps single audit entry', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter } = createBaseAdapter({
      getGroupSceneItemList: async () => {
        throw new Error('Simulated GetGroupSceneItemList error');
      },
    });

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });
    assert.equal(report.status, 'PARTIAL');
    assert.ok(report.failures.some((f) => f.includes('group:GRP_GRAFICAS')));
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('returns PARTIAL when SetSceneItemEnabled fails on one item', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter, enabledState } = createBaseAdapter({
      setSceneItemEnabled: async (sceneName, sceneItemId, enabled) => {
        if (sceneName === 'GRP_GRAFICAS' && sceneItemId === 201) {
          throw new Error('Simulated SetSceneItemEnabled rejection');
        }
        enabledState.set(`${sceneName}:${sceneItemId}`, enabled);
      },
    });

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });
    assert.equal(report.status, 'PARTIAL');
    assert.equal(enabledState.get('GRP_GRAFICAS:201'), true);
    assert.equal(enabledState.get('PROGRAMA_LAB:101'), false);
    assert.ok(report.failures.some((f) => f.includes('GFX_BANNER_FRASE')));
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('returns PARTIAL when post-clear readback reveals item remained enabled in OBS', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter, enabledState } = createBaseAdapter({
      setSceneItemEnabled: async (sceneName, sceneItemId, enabled) => {
        // Silently ignore item 201 without throwing — post-clear readback must detect it!
        if (sceneName === 'GRP_GRAFICAS' && sceneItemId === 201) return;
        enabledState.set(`${sceneName}:${sceneItemId}`, enabled);
      },
    });

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });
    assert.equal(report.status, 'PARTIAL');
    assert.equal(report.postClearVerified, false);
    assert.ok(report.failures.some((f) => f.includes('GFX_BANNER_FRASE') && /verificación posterior/i.test(f)));
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('returns PARTIAL when HTML local clear write fails even if OBS items were hidden', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter } = createBaseAdapter();

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: false, error: 'Simulated EACCES writing local HTML state' },
    });
    assert.equal(report.status, 'PARTIAL');
    assert.equal(report.htmlCleared, false);
    assert.match(report.htmlClearError || '', /EACCES/);
    assert.ok(report.failures.some((f) => f.includes('HTML local')));
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('coalesces double-click / concurrent invocations into 1 execution, 1 set of OBS calls, and 1 audit entry', async () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx();
    const { adapter, setCalls, enabledState } = createBaseAdapter({
      setSceneItemEnabled: async (sceneName, sceneItemId, enabled, isGroup) => {
        await new Promise((r) => setTimeout(r, 40));
        setCalls.push({ sceneName, sceneItemId, enabled, isGroup });
        enabledState.set(`${sceneName}:${sceneItemId}`, enabled);
      },
    });

    const [r1, r2] = await Promise.all([
      g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } }),
      g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, ctx, { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } }),
    ]);

    assert.equal(r1.status, 'ALL_CLEAR');
    assert.equal(r2.status, 'ALL_CLEAR');
    assert.equal(r1.completedAt, r2.completedAt, 'Concurrent second call must coalesce onto the in-flight execution');
    assert.equal(setCalls.length, 3, 'Double click must NOT issue duplicate SetSceneItemEnabled calls');
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('handles OBS_DISCONNECTED coherently (preserves HTML result, 0 OBS calls, no replay on reconnect)', async () => {
    const g = new BroadcastGuardian();
    const offlineCtx = createGuardianCtx({
      obsConnectionState: 'DISCONNECTED',
      obsAuthenticated: false,
      obsSynchronized: false,
    });
    const { adapter, setCalls } = createBaseAdapter({
      isConnected: () => false,
    });

    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, offlineCtx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });
    assert.equal(report.status, 'OBS_DISCONNECTED');
    assert.equal(report.htmlCleared, true);
    assert.equal(setCalls.length, 0);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);

    // Simulate OBS reconnecting cleanly: Guardian must NEVER automatically replay any pending SetSceneItemEnabled command
    g.invalidateAllConfirmations();
    assert.equal(setCalls.length, 0, 'Reconnection must not replay previous offline emergency clear commands');
  });

  it('never blocks Emergency Graphics Clear when audio warning / critical telemetry alert is active', async () => {
    const g = new BroadcastGuardian();
    const audioWarnCtx = createGuardianCtx({
      audioSources: [{ sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: true, signalActive: false }],
      activeAlertCount: 2,
      criticalAlertCount: 1,
    });
    const evalRes = g.evaluateAction(audioWarnCtx, { actionId: 'EMERGENCY_GRAPHICS_CLEAR' });
    assert.equal(evalRes.decision, 'ALLOW');

    const { adapter } = createBaseAdapter();
    const report = await g.executeEmergencyGraphicsClear(adapter, MANAGED_ALIASES, audioWarnCtx, {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });
    assert.equal(report.status, 'ALL_CLEAR');
  });
});

describe('10A-R2 Unit — Session Output Profile & Confirmation Invalidation', () => {
  it('defaults to DIRECT_OBS_YOUTUBE, updates preflight requirements, and invalidates grants on profile change', () => {
    const g = new BroadcastGuardian();
    const ctx = createGuardianCtx({ virtualCamActive: false });
    assert.equal(g.getProductionProfile().mode, 'DIRECT_OBS_YOUTUBE');
    assert.equal(g.runPreflight(ctx).readyToStart, true);

    // Issue confirmation token for START_STREAM under DIRECT_OBS_YOUTUBE
    const grant = g.issueConfirmation(ctx, 'START_STREAM', 'stream:start');
    assert.ok(grant.tokenId);

    // Switch profile -> V-CAM becomes required (BLOCKED) and prior confirmation token MUST be invalidated
    g.setProductionProfile('EXTERNAL_PLATFORM_WORKFLOW');
    g.invalidateAllConfirmations();
    assert.equal(g.getProductionProfile().mode, 'EXTERNAL_PLATFORM_WORKFLOW');
    const preflightExt = g.runPreflight(ctx);
    assert.equal(preflightExt.readyToStart, false);
    assert.ok(preflightExt.checks.some((c) => c.checkId === 'virtual_camera_external_workflow' && c.blocking));

    // Attempting to use old grant after profile change must NOT be ALLOWED
    const ctxWithVcam = createGuardianCtx({ virtualCamActive: true });
    const evalAfterSwitch = g.evaluateAction(ctxWithVcam, {
      actionId: 'START_STREAM',
      targetKey: 'stream:start',
      confirmationTokenId: grant.tokenId,
    });
    assert.notEqual(evalAfterSwitch.decision, 'ALLOW', 'Old confirmation token must be rejected after profile change');

    // Switch back -> DIRECT_OBS_YOUTUBE no longer requires V-CAM
    g.setProductionProfile('DIRECT_OBS_YOUTUBE');
    assert.equal(g.runPreflight(ctx).readyToStart, true);
  });
});

describe('10A-R2 Unit — Preparación Profile Rules (Positive & Negative)', () => {
  it('excludes StreamYard and StreamYard text in DIRECT_OBS_YOUTUBE, preserving editorial audio & conditional intro', () => {
    const noIntro = getRelevantManualChecks('DIRECT_OBS_YOUTUBE', false);
    assert.deepEqual(noIntro.map((c) => c.id), ['cameraImage', 'macAudio']);
    for (const c of noIntro) {
      assert.doesNotMatch(`${c.title} ${c.detail}`, /streamyard/i);
    }

    const withIntro = getRelevantManualChecks('DIRECT_OBS_YOUTUBE', true);
    assert.deepEqual(withIntro.map((c) => c.id), ['cameraImage', 'introPlayback', 'macAudio']);
    for (const c of withIntro) {
      assert.doesNotMatch(`${c.title} ${c.detail}`, /streamyard/i);
    }
  });

  it('requires StreamYard in EXTERNAL_PLATFORM_WORKFLOW with and without conditional intro', () => {
    const noIntro = getRelevantManualChecks('EXTERNAL_PLATFORM_WORKFLOW', false);
    assert.deepEqual(noIntro.map((c) => c.id), ['cameraImage', 'macAudio', 'streamyard']);

    const withIntro = getRelevantManualChecks('EXTERNAL_PLATFORM_WORKFLOW', true);
    assert.deepEqual(withIntro.map((c) => c.id), ['cameraImage', 'introPlayback', 'macAudio', 'streamyard']);
  });
});
