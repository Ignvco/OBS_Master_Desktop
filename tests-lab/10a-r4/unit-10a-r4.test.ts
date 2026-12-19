/**
 * OBS MASTER V5.0 — Fase 10A-R4 Unit, Revalidation, Fault & Real-Adapter Verification Suite
 *
 * Tests Option B (Explicit Auditable Confirmation for Protected Studio Mode Transitions):
 * - Rejects unknown/disconnected/incomplete/stale/expired/invalid contexts (0 writes)
 * - 15 s TTL expiry & telemetry renewal without graphRevision drift (does NOT invalidate)
 * - Permanent invalidation on Preview change + return to same name, Profile, Collection, Session, Generation, Mode, Duration
 * - Emergency Graphics Clear immediately cancels pending confirmation
 * - Authorized transitions: already-selected (0 SetCurrentSceneTransition, 1 Trigger) & different transition (Set + revalidate + Trigger)
 * - Partial effect after SetCurrentSceneTransition when context drifts or RPC fails before Trigger
 * - Lost ACK -> OUTCOME_UNKNOWN + read-only reconcile, 0 retries, 0 queue on reconnect
 * - Bare ACK with unexpected final Program -> PARTIAL (never CONFIRMED)
 * - Double-click trigger & concurrent confirm mutex -> max 1 Trigger & exact 1 correlated audit entry per intent
 * - Real OBSWebSocketService.createProtectedTransitionAdapter over live loopback OBS v5 socket
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  BroadcastGuardian,
  PROTECTED_TRANSITION_TTL_MS,
  type ProtectedTransitionAdapter,
  type ProtectedTransitionContextSnapshot,
  type ProtectedTransitionLiveState,
} from '../../src/services/guardian/broadcastGuardian.ts';
import { OBSWebSocketService } from '../../src/services/obsWebSocket.ts';

function makeCtx(overrides: Partial<ProtectedTransitionContextSnapshot> = {}): ProtectedTransitionContextSnapshot {
  return {
    connected: true,
    authenticated: true,
    synchronized: true,
    graphComplete: true,
    stale: false,
    stateFreshnessMs: 120,
    clientSessionId: 'sess-r4-001',
    obsConnectionGeneration: 3,
    obsGraphRevision: 10,
    sceneCollectionName: 'SI TE DIJERA QUE',
    sceneNames: ['PROGRAMA_LAB', 'ENTREVISTA_LAB', 'ESCENA_EXTERNA'],
    programScene: 'PROGRAMA_LAB',
    programSceneId: 'PROGRAMA_LAB',
    previewScene: 'ENTREVISTA_LAB',
    previewSceneId: 'ENTREVISTA_LAB',
    transitionName: 'Fade',
    activeObsTransitionName: 'Fade',
    transitionDurationMs: 350,
    availableTransitions: ['Fade', 'Cut'],
    transitionInProgress: false,
    studioMode: true,
    isProtectedMode: true,
    productionProfile: 'DIRECT_OBS_YOUTUBE',
    ...overrides,
  };
}

function makeAdapter(overrides: Partial<ProtectedTransitionAdapter> = {}) {
  const calls: string[] = [];
  let currentTransition = 'Fade';
  let currentProgram = 'PROGRAMA_LAB';
  let currentPreview = 'ENTREVISTA_LAB';
  let graphRev = 10;
  let reconciledCount = 0;

  const adapter: ProtectedTransitionAdapter = {
    isConnected: () => true,
    getSessionState: () => ({
      clientSessionId: 'sess-r4-001',
      obsConnectionGeneration: 3,
      obsGraphRevision: graphRev,
      studioMode: true,
      currentProgramScene: currentProgram,
      currentPreviewScene: currentPreview,
      currentTransitionName: currentTransition,
      currentTransitionDurationMs: 350,
      sceneCollectionName: 'SI TE DIJERA QUE',
      transitionInProgress: false,
    }),
    revalidateLiveState: async (): Promise<ProtectedTransitionLiveState> => {
      calls.push('revalidateLiveState');
      return {
        clientSessionId: 'sess-r4-001',
        obsConnectionGeneration: 3,
        obsGraphRevision: graphRev,
        studioModeEnabled: true,
        currentProgramSceneName: currentProgram,
        currentPreviewSceneName: currentPreview,
        scenes: ['PROGRAMA_LAB', 'ENTREVISTA_LAB', 'ESCENA_EXTERNA'],
        currentTransitionName: currentTransition,
        availableTransitions: ['Fade', 'Cut'],
        currentTransitionDurationMs: 350,
        sceneCollectionName: 'SI TE DIJERA QUE',
      };
    },
    setCurrentSceneTransition: async (name) => {
      calls.push(`SetCurrentSceneTransition:${name}`);
      currentTransition = name;
      graphRev += 1; // Expected self-initiated graph revision evolution
    },
    triggerStudioModeTransition: async () => {
      calls.push('TriggerStudioModeTransition');
      const prev = currentProgram;
      currentProgram = currentPreview;
      currentPreview = prev;
      return { acked: true };
    },
    verifyEffectiveProgramScene: async (expected) => {
      calls.push(`verifyEffectiveProgramScene:${expected}`);
      if (currentProgram === expected) {
        return { verdict: 'CONFIRMED', effectiveProgramScene: currentProgram };
      }
      return { verdict: 'UNEXPECTED_PROGRAM', effectiveProgramScene: currentProgram, reason: 'Mismatch' };
    },
    reconcileReadOnly: async () => {
      reconciledCount += 1;
      calls.push('reconcileReadOnly');
    },
    ...overrides,
  };

  return { adapter, calls, getReconciledCount: () => reconciledCount, setCurrentProgram: (s: string) => { currentProgram = s; }, setCurrentPreview: (s: string) => { currentPreview = s; } };
}

describe('10A-R4 Unit — Ephemeral Intent Creation, TTL, Telemetry Renewal & Permanent Invalidation', () => {
  it('rejects unknown/disconnected/incomplete/stale/studio-off states with 0 OBS writes and 1 audit entry', () => {
    for (const [label, patch, expectedCode] of [
      ['disconnected', { connected: false }, 'OBS_DISCONNECTED'],
      ['incomplete', { graphComplete: false }, 'OBS_STATE_INCOMPLETE_OR_STALE'],
      ['stale', { stale: true }, 'OBS_STATE_INCOMPLETE_OR_STALE'],
      ['expired freshness', { stateFreshnessMs: 12_000 }, 'OBS_STATE_EXPIRED'],
      ['studio off', { studioMode: false }, 'STUDIO_MODE_DISABLED'],
      ['transition in progress', { transitionInProgress: true }, 'TRANSITION_IN_PROGRESS'],
      ['unavailable transition', { transitionName: 'NonExistent' }, 'TRANSITION_UNAVAILABLE'],
    ] as Array<[string, Partial<ProtectedTransitionContextSnapshot>, string]>) {
      const g = new BroadcastGuardian();
      const res = g.prepareProtectedTransitionIntent(makeCtx(patch), 1000);
      assert.equal(res.ok, false, `Expected prepare rejection for ${label}`);
      assert.equal(res.reasonCode, expectedCode);
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    }
  });

  it('keeps intent valid on telemetry freshness renewal without graphRevision change and expires at 15 s', () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ stateFreshnessMs: 250 }), 1000);
    assert.equal(prep.ok, true);
    assert.equal(prep.intent!.ttlMs, PROTECTED_TRANSITION_TTL_MS);

    // Simple telemetry renewal (stateFreshnessMs refreshes 250 -> 40 -> 180, same obsGraphRevision=10) -> STILL VALID!
    const v1 = g.validateProtectedTransitionIntent(makeCtx({ stateFreshnessMs: 40 }), 5000);
    assert.equal(v1.valid, true);
    const v2 = g.validateProtectedTransitionIntent(makeCtx({ stateFreshnessMs: 180 }), 15_999);
    assert.equal(v2.valid, true);

    // Double-click trigger while dialog is open reuses existing intent without confirming or duplicating audit
    const dbl = g.prepareProtectedTransitionIntent(makeCtx({ stateFreshnessMs: 180 }), 15_999);
    assert.equal(dbl.ok, true);
    assert.equal(dbl.reusedExisting, true);
    assert.equal(dbl.intent!.intentId, prep.intent!.intentId);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 0);

    // At 1000 + 15000 = 16000 ms -> EXPIRED permanently with 1 correlated audit entry
    const vExp = g.validateProtectedTransitionIntent(makeCtx({ stateFreshnessMs: 50 }), 16_000);
    assert.equal(vExp.valid, false);
    assert.equal(vExp.reasonCode, 'TRANSITION_CONFIRMATION_EXPIRED');
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });

  it('permanently invalidates when Preview changes and returns to the same scene name (never revives)', () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ previewScene: 'ENTREVISTA_LAB', obsGraphRevision: 10 }), 1000);
    assert.equal(prep.ok, true);

    // Preview switches to ESCENA_EXTERNA (rev 11) -> permanently invalidated
    const inv = g.validateProtectedTransitionIntent(makeCtx({ previewScene: 'ESCENA_EXTERNA', obsGraphRevision: 11 }), 2000);
    assert.equal(inv.valid, false);
    assert.equal(inv.reasonCode, 'PREVIEW_SCENE_CHANGED');

    // Preview returns to ENTREVISTA_LAB (rev 12) -> old intent MUST NOT revive!
    const afterReturn = g.validateProtectedTransitionIntent(makeCtx({ previewScene: 'ENTREVISTA_LAB', obsGraphRevision: 12 }), 3000);
    assert.equal(afterReturn.valid, false);
    assert.equal(afterReturn.reasonCode, 'NO_ACTIVE_INTENT');
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });

  it('invalidates on profile, collection, generation, session, duration, or mode change, and cancels on Emergency Clear', async () => {
    for (const [patch, expectedCode] of [
      [{ productionProfile: 'EXTERNAL_PLATFORM_WORKFLOW' }, 'PROFILE_CHANGED'],
      [{ sceneCollectionName: 'OTRA_COLECCION' }, 'SCENE_COLLECTION_CHANGED'],
      [{ obsConnectionGeneration: 4 }, 'GENERATION_CHANGED'],
      [{ clientSessionId: 'sess-other' }, 'SESSION_CHANGED'],
      [{ transitionDurationMs: 600 }, 'TRANSITION_DURATION_CHANGED'],
      [{ isProtectedMode: false }, 'PROTECTED_MODE_DISABLED'],
      [{ studioMode: false }, 'STUDIO_MODE_DISABLED'],
    ] as Array<[Partial<ProtectedTransitionContextSnapshot>, string]>) {
      const g = new BroadcastGuardian();
      g.prepareProtectedTransitionIntent(makeCtx(), 1000);
      const res = g.validateProtectedTransitionIntent(makeCtx(patch), 1500);
      assert.equal(res.valid, false);
      assert.equal(res.reasonCode, expectedCode);
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    }

    // Emergency Clear cancels pending protected transition immediately without being blocked
    const gClear = new BroadcastGuardian();
    gClear.prepareProtectedTransitionIntent(makeCtx(), 1000);
    assert.ok(gClear.getActiveProtectedTransitionIntent());
    const clearReport = await gClear.executeEmergencyGraphicsClear(
      {
        isConnected: () => true,
        getSceneList: async () => ({ scenes: [] }),
        getSceneItemList: async () => ({ sceneItems: [] }),
        setSceneItemEnabled: async () => {},
      },
      new Set(),
      {
        obsConnectionState: 'READY',
        obsConnectionGeneration: 3,
        obsAuthenticated: true,
        obsSynchronized: true,
        obsGraph: { revision: 10, generation: 3, synchronized: true, graphComplete: true, transitionInProgress: false, stale: false, syncedAt: Date.now(), obsVersion: '32.2.0', currentProgramScene: 'PROGRAMA_LAB', currentPreviewScene: 'ENTREVISTA_LAB', studioMode: true, streamActive: false, recordingActive: false, virtualCamActive: false, currentTransitionName: 'Fade', availableTransitions: ['Fade'], scenes: [], detailedByScene: {}, groupItems: {}, incompleteContainers: [] },
        obsStateFreshnessMs: 50,
        streamActive: false,
        streamReconnecting: false,
        recordingActive: false,
        virtualCamActive: false,
        studioMode: true,
        sceneCollectionName: 'SI TE DIJERA QUE',
        sceneCollectionKnown: true,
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
      },
      { htmlClearResult: { ok: true } },
    );
    assert.equal(clearReport.status, 'ALL_CLEAR');
    assert.equal(gClear.getActiveProtectedTransitionIntent(), null);
    const txAudits = gClear.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION');
    assert.equal(txAudits.length, 1);
    assert.equal(txAudits[0].reasonCode, 'CANCELLED_BY_EMERGENCY_CLEAR');
  });
});

describe('10A-R4 Unit — Authorized Execution, Partial Effect, Lost ACK, Unexpected Program & Mutex', () => {
  it('already-selected transition (Fade): sends 0 SetCurrentSceneTransition, 1 Trigger, verifies Program, logs 1 CONFIRMED audit', async () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ transitionName: 'Fade' }), 1000);
    const { adapter, calls } = makeAdapter();

    // Concurrent confirm calls (double-click on Confirmar transición) -> max 1 Trigger!
    const [r1, r2] = await Promise.all([
      g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, makeCtx({ transitionName: 'Fade' }), 1200),
      g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, makeCtx({ transitionName: 'Fade' }), 1200),
    ]);

    assert.equal(r1.outcome, 'CONFIRMED');
    assert.equal(r1.transitionSwitched, false);
    assert.equal(r1.triggerSent, true);
    assert.equal(r1.effectiveProgramScene, 'ENTREVISTA_LAB');
    assert.equal(r2.outcome, 'REJECTED');
    assert.equal(calls.filter((c) => c.startsWith('SetCurrentSceneTransition')).length, 0);
    assert.equal(calls.filter((c) => c === 'TriggerStudioModeTransition').length, 1);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });

  it('different transition (Cut): executes SetCurrentSceneTransition -> revalidate -> Trigger -> verify Program -> CONFIRMED', async () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ transitionName: 'Cut' }), 1000);
    const { adapter, calls } = makeAdapter();

    const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, makeCtx({ transitionName: 'Cut' }), 1200);
    assert.equal(res.outcome, 'CONFIRMED');
    assert.equal(res.transitionSwitched, true);
    assert.equal(res.triggerSent, true);
    assert.equal(res.effectiveProgramScene, 'ENTREVISTA_LAB');
    assert.deepEqual(calls, [
      'revalidateLiveState',
      'SetCurrentSceneTransition:Cut',
      'revalidateLiveState',
      'TriggerStudioModeTransition',
      'verifyEffectiveProgramScene:ENTREVISTA_LAB',
    ]);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });

  it('reports PARTIAL without sending Trigger when Preview drifts right after SetCurrentSceneTransition', async () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ transitionName: 'Cut' }), 1000);
    let revCalls = 0;
    const { adapter, calls, getReconciledCount } = makeAdapter({
      revalidateLiveState: async () => {
        revCalls += 1;
        calls.push('revalidateLiveState');
        return {
          clientSessionId: 'sess-r4-001',
          obsConnectionGeneration: 3,
          obsGraphRevision: revCalls === 1 ? 10 : 12,
          studioModeEnabled: true,
          currentProgramSceneName: 'PROGRAMA_LAB',
          // Preview drifted after SetCurrentSceneTransition!
          currentPreviewSceneName: revCalls === 1 ? 'ENTREVISTA_LAB' : 'ESCENA_EXTERNA',
          scenes: ['PROGRAMA_LAB', 'ENTREVISTA_LAB', 'ESCENA_EXTERNA'],
          currentTransitionName: revCalls === 1 ? 'Fade' : 'Cut',
          availableTransitions: ['Fade', 'Cut'],
          currentTransitionDurationMs: 350,
          sceneCollectionName: 'SI TE DIJERA QUE',
        };
      },
    });

    const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, makeCtx({ transitionName: 'Cut' }), 1200);
    assert.equal(res.outcome, 'PARTIAL');
    assert.equal(res.transitionSwitched, true);
    assert.equal(res.triggerSent, false);
    assert.equal(calls.includes('TriggerStudioModeTransition'), false);
    assert.ok(getReconciledCount() >= 1);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });

  it('reports OUTCOME_UNKNOWN on lost Trigger ACK, reconciles read-only, never retries', async () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ transitionName: 'Fade' }), 1000);
    const { adapter, calls, getReconciledCount } = makeAdapter({
      triggerStudioModeTransition: async () => {
        calls.push('TriggerStudioModeTransition');
        return { acked: false, uncertain: true, reason: 'Timeout esperando respuesta OBS (socket cerrado)' };
      },
    });

    const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, makeCtx({ transitionName: 'Fade' }), 1200);
    assert.equal(res.outcome, 'OUTCOME_UNKNOWN');
    assert.equal(res.reasonCode, 'TRIGGER_ACK_LOST_UNCERTAIN');
    assert.equal(calls.filter((c) => c === 'TriggerStudioModeTransition').length, 1);
    assert.ok(getReconciledCount() >= 1);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });

  it('NEVER declares CONFIRMED on bare ACK when effective Program is unexpected (e.g. external cut to ESCENA_EXTERNA)', async () => {
    const g = new BroadcastGuardian();
    const prep = g.prepareProtectedTransitionIntent(makeCtx({ transitionName: 'Fade' }), 1000);
    const { adapter, getReconciledCount } = makeAdapter({
      triggerStudioModeTransition: async () => ({ acked: true }),
      verifyEffectiveProgramScene: async () => ({
        verdict: 'UNEXPECTED_PROGRAM',
        effectiveProgramScene: 'ESCENA_EXTERNA',
        reason: 'OBS reportó Program=«ESCENA_EXTERNA» distinto del destino esperado «ENTREVISTA_LAB».',
      }),
    });

    const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, makeCtx({ transitionName: 'Fade' }), 1200);
    assert.equal(res.outcome, 'PARTIAL');
    assert.equal(res.reasonCode, 'UNEXPECTED_FINAL_PROGRAM');
    assert.equal(res.effectiveProgramScene, 'ESCENA_EXTERNA');
    assert.ok(getReconciledCount() >= 1);
    assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
  });
});

describe('10A-R4 Real OBSWebSocketService.createProtectedTransitionAdapter over Loopback Socket', () => {
  it('revalidates live OBS state, reads duration 350 ms, switches transition to Cut, triggers once, and verifies effective Program', async () => {
    let curProgram = 'PROGRAMA_LAB';
    let curPreview = 'ENTREVISTA_LAB';
    let curTransition = 'Fade';
    const rpcOrder: string[] = [];

    function encodeText(str: string): Buffer {
      const payload = Buffer.from(str, 'utf8');
      if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
      const h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(payload.length, 2);
      return Buffer.concat([h, payload]);
    }
    const server = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
    const sockets = new Set<any>();
    server.on('upgrade', (req, socket) => {
      const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sockets.add(socket);
      socket.write(encodeText(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.7.4', rpcVersion: 1 } })));
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const op = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f; let off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          const total = off + (masked ? 4 : 0) + len;
          if (buf.length < total) return;
          let payload = buf.subarray(off + (masked ? 4 : 0), total);
          if (masked) {
            const m = buf.subarray(off, off + 4);
            const out = Buffer.alloc(len);
            for (let i = 0; i < len; i += 1) out[i] = payload[i] ^ m[i % 4];
            payload = out;
          }
          buf = buf.subarray(total);
          if (op === 0x8) { socket.end(); return; }
          if (op === 0x1) {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.op === 1) socket.write(encodeText(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
            else if (msg.op === 6 && msg.d) {
              const { requestId, requestType, requestData = {} } = msg.d;
              rpcOrder.push(requestType);
              let data: any = {};
              if (requestType === 'GetVersion') data = { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 };
              else if (requestType === 'GetSceneCollectionList') data = { currentSceneCollectionName: 'SI TE DIJERA QUE', sceneCollections: ['SI TE DIJERA QUE'] };
              else if (requestType === 'GetStudioModeEnabled') data = { studioModeEnabled: true };
              else if (requestType === 'GetStreamStatus') data = { outputActive: false, outputReconnecting: false };
              else if (requestType === 'GetRecordStatus') data = { outputActive: false };
              else if (requestType === 'GetVirtualCamStatus') data = { outputActive: false };
              else if (requestType === 'GetVideoSettings') data = { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 };
              else if (requestType === 'GetSceneList') data = { currentProgramSceneName: curProgram, currentPreviewSceneName: curPreview, scenes: [{ sceneName: 'PROGRAMA_LAB' }, { sceneName: 'ENTREVISTA_LAB' }] };
              else if (requestType === 'GetSceneItemList') data = { sceneItems: [] };
              else if (requestType === 'GetSceneTransitionList') data = { currentSceneTransitionName: curTransition, transitions: [{ transitionName: 'Fade' }, { transitionName: 'Cut' }] };
              else if (requestType === 'GetCurrentSceneTransition') data = { transitionName: curTransition, transitionDuration: 350 };
              else if (requestType === 'SetCurrentSceneTransition') { curTransition = requestData.transitionName; }
              else if (requestType === 'TriggerStudioModeTransition') {
                const prev = curProgram; curProgram = curPreview; curPreview = prev;
              }
              socket.write(encodeText(JSON.stringify({
                op: 7,
                d: { requestType, requestId, requestStatus: { result: true, code: 100 }, responseData: data },
              })));
            }
          }
        }
      });
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as any).port as number;
    const obs = new OBSWebSocketService({ statsPollIntervalMs: 60_000, reconnectBaseDelayMs: 60_000 });
    try {
      await obs.connect({ host: '127.0.0.1', port, password: '', autoConnect: false, useSsl: false });
      await new Promise((r) => setTimeout(r, 200));

      const diag = obs.getDiagnostics();
      const graph = obs.getReconciledGraph();
      const session = obs.getClientSessionIdentity();
      assert.equal(graph.currentTransitionDurationMs, 350);
      assert.equal(graph.sceneCollectionName, 'SI TE DIJERA QUE');

      const g = new BroadcastGuardian();
      const ctx: ProtectedTransitionContextSnapshot = {
        connected: obs.getStatus().connected,
        authenticated: diag.authenticated,
        synchronized: diag.synchronized,
        graphComplete: graph.graphComplete,
        stale: graph.stale,
        stateFreshnessMs: diag.stateFreshnessMs,
        clientSessionId: session.clientSessionId,
        obsConnectionGeneration: diag.connectionGeneration,
        obsGraphRevision: graph.revision,
        sceneCollectionName: graph.sceneCollectionName ?? null,
        sceneNames: graph.scenes.map((s) => s.name),
        programScene: graph.currentProgramScene,
        previewScene: graph.currentPreviewScene,
        transitionName: 'Cut',
        transitionDurationMs: graph.currentTransitionDurationMs ?? null,
        availableTransitions: graph.availableTransitions,
        transitionInProgress: false,
        studioMode: true,
        isProtectedMode: true,
        productionProfile: 'DIRECT_OBS_YOUTUBE',
      };

      const rpcBefore = rpcOrder.length;
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);
      assert.equal(rpcOrder.length, rpcBefore, 'Prepare must send 0 OBS RPCs');

      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 40 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);
      assert.equal(res.outcome, 'CONFIRMED');
      assert.equal(res.transitionSwitched, true);
      assert.equal(res.triggerSent, true);
      assert.equal(res.effectiveProgramScene, 'ENTREVISTA_LAB');
      assert.equal(curProgram, 'ENTREVISTA_LAB');
      assert.equal(curTransition, 'Cut');
    } finally {
      obs.disconnect();
      for (const s of sockets) { try { s.destroy(); } catch {} }
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
