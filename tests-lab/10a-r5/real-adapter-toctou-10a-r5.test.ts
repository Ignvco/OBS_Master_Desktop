/**
 * OBS MASTER V5.0 — Fase 10A-R5 Deterministic TOCTOU Suite over REAL OBSWebSocketService Adapter
 *
 * Exercises the real `OBSWebSocketService.createProtectedTransitionAdapter()` and real `BroadcastGuardian`
 * over a controllable loopback OBS WebSocket v5 server (no real OBS, no real profiles, 0 forbidden RPCs).
 *
 * Verifies:
 *  1. Exact revalidation RPC ordering: GetSceneList runs LAST (after StudioMode, TransitionList, CurrentTransition, Collection).
 *  2. Control Fade: 0 SetCurrentSceneTransition, 1 TriggerStudioModeTransition, CONFIRMED, Program=ENTREVISTA_LAB, 1 audit entry.
 *  3. Control Cut with real OBS CurrentSceneTransitionChanged('Cut') event: accepts self-initiated +1 revision,
 *     executes Set -> revalidate -> Trigger -> verify -> CONFIRMED, 1 audit entry.
 *  4. Delayed revalidation RPC + injected CurrentPreviewSceneChanged('ESCENA_EXTERNA') BEFORE Fade (even returning
 *     a pre-event GetSceneList snapshot!): INVALIDATED, 0 writes, Program stays PROGRAMA_LAB, 1 audit entry.
 *  5. Delayed 2nd revalidation RPC + injected CurrentPreviewSceneChanged('ESCENA_EXTERNA') AFTER SetCurrentSceneTransition('Cut'):
 *     PARTIAL, writes=['SetCurrentSceneTransition:Cut'], 0 Trigger, NO blind revert, Program stays PROGRAMA_LAB, 1 audit entry.
 *  6. Preview round-trip (ENTREVISTA_LAB -> ESCENA_EXTERNA -> ENTREVISTA_LAB) injected mid-revalidation:
 *     INVALIDATED (foreignEventDetected + revision), 0 writes, Program stays PROGRAMA_LAB, 1 audit entry.
 *  7. Scene UUID change with identical scene name (ENTREVISTA_LAB recreated with new sceneUuid):
 *     INVALIDATED (PREVIEW_SCENE_ID_CHANGED), 0 writes, Program stays PROGRAMA_LAB, 1 audit entry.
 *  8. Collection drift: CurrentSceneCollectionChanged, known collection returning 204/unknown (NEVER cached!),
 *     and GetSceneCollectionList returning real RPC error 500 (fails as LIVE_REVALIDATION_FAILED, NEVER cached!).
 *  9. External SceneTransitionStarted injected during delayed revalidation: INVALIDATED, 0 writes, Program unchanged.
 * 10. Monotonic TTL expiry during delayed revalidation: EXPIRED, 0 writes, Program unchanged, 1 audit entry.
 * 11. Disconnect during revalidation (0 writes, REJECTED) and disconnect during SetCurrentSceneTransition
 *     (OUTCOME_UNKNOWN, 0 Trigger, 0 retries after reconnect).
 * 12. Harmless audio/stats telemetry during revalidation does NOT invalidate (CONFIRMED), while Emergency Graphics Clear
 *     during delayed revalidation immediately cancels with CANCELLED_BY_EMERGENCY_CLEAR (0 Set/Trigger writes).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  BroadcastGuardian,
  type GuardianContextSnapshot,
  type ProtectedTransitionContextSnapshot,
} from '../../src/services/guardian/broadcastGuardian.ts';
import { OBSWebSocketService } from '../../src/services/obsWebSocket.ts';

interface RpcEntry {
  seq: number;
  requestType: string;
  requestData: Record<string, any>;
}

interface RevalHook {
  onRpc: string;
  matchCallIndex?: number;
  delayMs: number;
  beforeReply?: (ctrl: ControllableObsHarness) => void;
  overrideReply?: (defaultData: Record<string, any>) => { ok: boolean; code: number; comment?: string; data?: Record<string, any> };
  dropSocket?: boolean;
}

interface ControllableObsHarness {
  port: number;
  state: {
    studioMode: boolean;
    currentProgramScene: string;
    currentPreviewScene: string;
    currentTransitionName: string;
    currentTransitionDurationMs: number;
    sceneCollectionName: string;
    sceneUuids: Record<string, string>;
    scenes: string[];
  };
  rpcLog: RpcEntry[];
  emitEvent: (eventType: string, eventData: Record<string, any>) => void;
  setHook: (hook: RevalHook | null) => void;
  setEmitTransitionChangedOnSet: (flag: boolean) => void;
  dropAllSockets: () => void;
  close: () => Promise<void>;
}

function encodeWsText(str: string): Buffer {
  const payload = Buffer.from(str, 'utf8');
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  if (payload.length < 65536) {
    const h = Buffer.alloc(4);
    h[0] = 0x81;
    h[1] = 126;
    h.writeUInt16BE(payload.length, 2);
    return Buffer.concat([h, payload]);
  }
  const h = Buffer.alloc(10);
  h[0] = 0x81;
  h[1] = 127;
  h.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([h, payload]);
}

async function startControllableObs(): Promise<ControllableObsHarness> {
  const sockets = new Set<any>();
  const rpcLog: RpcEntry[] = [];
  let seq = 0;
  let activeHook: RevalHook | null = null;
  let hookRpcCounter = 0;
  let emitTransitionChangedOnSet = true;

  const state = {
    studioMode: true,
    currentProgramScene: 'PROGRAMA_LAB',
    currentPreviewScene: 'ENTREVISTA_LAB',
    currentTransitionName: 'Fade',
    currentTransitionDurationMs: 350,
    sceneCollectionName: 'SI TE DIJERA QUE',
    sceneUuids: {
      PROGRAMA_LAB: 'uuid-scene-programa-1',
      ENTREVISTA_LAB: 'uuid-scene-entrevista-1',
      ESCENA_EXTERNA: 'uuid-scene-externa-1',
    } as Record<string, string>,
    scenes: ['PROGRAMA_LAB', 'ENTREVISTA_LAB', 'ESCENA_EXTERNA'],
  };

  const emitEvent = (eventType: string, eventData: Record<string, any>) => {
    const frame = encodeWsText(JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } }));
    for (const s of [...sockets]) {
      try {
        if (!s.destroyed) s.write(frame);
      } catch { /* ignore */ }
    }
  };

  const buildDefaultResponse = (requestType: string, requestData: Record<string, any>): { ok: boolean; code: number; comment?: string; data: Record<string, any> } => {
    switch (requestType) {
      case 'GetVersion':
        return { ok: true, code: 100, data: { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 } };
      case 'GetStudioModeEnabled':
        return { ok: true, code: 100, data: { studioModeEnabled: state.studioMode } };
      case 'GetSceneCollectionList':
        return { ok: true, code: 100, data: { currentSceneCollectionName: state.sceneCollectionName, sceneCollections: [state.sceneCollectionName] } };
      case 'GetSceneList':
        return {
          ok: true,
          code: 100,
          data: {
            currentProgramSceneName: state.currentProgramScene,
            currentProgramSceneUuid: state.sceneUuids[state.currentProgramScene],
            currentPreviewSceneName: state.currentPreviewScene,
            currentPreviewSceneUuid: state.sceneUuids[state.currentPreviewScene],
            scenes: state.scenes.map((sceneName, idx) => ({ sceneName, sceneUuid: state.sceneUuids[sceneName], sceneIndex: idx })),
          },
        };
      case 'GetSceneItemList':
        return { ok: true, code: 100, data: { sceneItems: [] } };
      case 'GetSceneTransitionList':
        return {
          ok: true,
          code: 100,
          data: {
            currentSceneTransitionName: state.currentTransitionName,
            transitions: [{ transitionName: 'Fade' }, { transitionName: 'Cut' }],
          },
        };
      case 'GetCurrentSceneTransition':
        return {
          ok: true,
          code: 100,
          data: { transitionName: state.currentTransitionName, transitionDuration: state.currentTransitionDurationMs },
        };
      case 'GetStreamStatus':
        return { ok: true, code: 100, data: { outputActive: false, outputReconnecting: false, outputBytes: 0, outputDuration: 0 } };
      case 'GetRecordStatus':
        return { ok: true, code: 100, data: { outputActive: false } };
      case 'GetVirtualCamStatus':
        return { ok: true, code: 100, data: { outputActive: false } };
      case 'GetVideoSettings':
        return { ok: true, code: 100, data: { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 } };
      case 'GetStats':
        return { ok: true, code: 100, data: { activeFps: 30, cpuUsage: 7.2, memoryUsage: 420, averageFrameRenderTime: 3.0, renderSkippedFrames: 0, renderTotalFrames: 900, outputSkippedFrames: 0, outputTotalFrames: 900 } };
      case 'SetCurrentSceneTransition':
        state.currentTransitionName = requestData.transitionName || 'Fade';
        if (emitTransitionChangedOnSet) {
          emitEvent('CurrentSceneTransitionChanged', { transitionName: state.currentTransitionName });
        }
        return { ok: true, code: 100, data: {} };
      case 'TriggerStudioModeTransition': {
        const prev = state.currentProgramScene;
        state.currentProgramScene = state.currentPreviewScene;
        state.currentPreviewScene = prev;
        emitEvent('CurrentProgramSceneChanged', {
          sceneName: state.currentProgramScene,
          sceneUuid: state.sceneUuids[state.currentProgramScene],
        });
        emitEvent('CurrentPreviewSceneChanged', {
          sceneName: state.currentPreviewScene,
          sceneUuid: state.sceneUuids[state.currentPreviewScene],
        });
        return { ok: true, code: 100, data: {} };
      }
      default:
        return { ok: false, code: 204, comment: `Unsupported: ${requestType}`, data: {} };
    }
  };

  const server = http.createServer((_req, res) => { res.writeHead(426); res.end(); });
  const harness: ControllableObsHarness = {
    port: 0,
    state,
    rpcLog,
    emitEvent,
    setHook: (h) => { activeHook = h; hookRpcCounter = 0; },
    setEmitTransitionChangedOnSet: (flag) => { emitTransitionChangedOnSet = flag; },
    dropAllSockets: () => {
      for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
    },
    close: async () => {
      harness.dropAllSockets();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };

  server.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.write(encodeWsText(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.7.4', rpcVersion: 1 } })));

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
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
        if (op === 0x8) { sockets.delete(socket); socket.end(); return; }
        if (op === 0x9) { socket.write(Buffer.from([0x8a, 0x00])); continue; }
        if (op === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'));
          if (msg.op === 1) {
            socket.write(encodeWsText(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
          } else if (msg.op === 6 && msg.d) {
            const { requestId, requestType, requestData = {} } = msg.d;
            seq += 1;
            rpcLog.push({ seq, requestType, requestData });

            const hook = activeHook;
            const matchesRpc = hook && hook.onRpc === requestType;
            let shouldFireHook = false;
            if (matchesRpc) {
              hookRpcCounter += 1;
              if (!hook.matchCallIndex || hookRpcCounter === hook.matchCallIndex) {
                shouldFireHook = true;
              }
            }

            if (shouldFireHook && hook) {
              // Capture PRE-EVENT default snapshot BEFORE running beforeReply (simulating stale in-flight read!)
              const preEventReply = buildDefaultResponse(requestType, requestData);
              activeHook = null;
              setTimeout(() => {
                if (hook.dropSocket) {
                  harness.dropAllSockets();
                  return;
                }
                if (hook.beforeReply) {
                  hook.beforeReply(harness);
                }
                const finalResp = hook.overrideReply
                  ? hook.overrideReply(preEventReply.data)
                  : preEventReply;
                if (!socket.destroyed) {
                  socket.write(encodeWsText(JSON.stringify({
                    op: 7,
                    d: {
                      requestType,
                      requestId,
                      requestStatus: { result: finalResp.ok, code: finalResp.code, ...(finalResp.comment ? { comment: finalResp.comment } : {}) },
                      responseData: finalResp.data ?? {},
                    },
                  })));
                }
              }, hook.delayMs);
            } else {
              const resp = buildDefaultResponse(requestType, requestData);
              if (!socket.destroyed) {
                socket.write(encodeWsText(JSON.stringify({
                  op: 7,
                  d: {
                    requestType,
                    requestId,
                    requestStatus: { result: resp.ok, code: resp.code, ...(resp.comment ? { comment: resp.comment } : {}) },
                    responseData: resp.data,
                  },
                })));
              }
            }
          }
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  harness.port = (server.address() as any).port;
  return harness;
}

async function connectAndSync(port: number): Promise<OBSWebSocketService> {
  const obs = new OBSWebSocketService({ statsPollIntervalMs: 60_000, reconnectBaseDelayMs: 60_000, autoConnectOnInit: false });
  await obs.connect({ host: '127.0.0.1', port, password: '', autoConnect: false, useSsl: false });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const d = obs.getDiagnostics();
    if (d.synchronized && obs.getReconciledGraph().graphComplete) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(obs.getDiagnostics().synchronized, true, 'OBS service must finish initial sync');
  return obs;
}

function buildCtxFromObs(obs: OBSWebSocketService, transitionName: string): ProtectedTransitionContextSnapshot {
  const diag = obs.getDiagnostics();
  const graph = obs.getReconciledGraph();
  const sess = obs.getClientSessionIdentity();
  return {
    connected: obs.getStatus().connected,
    authenticated: diag.authenticated,
    synchronized: diag.synchronized,
    graphComplete: graph.graphComplete,
    stale: graph.stale,
    stateFreshnessMs: diag.stateFreshnessMs,
    clientSessionId: sess.clientSessionId,
    obsConnectionGeneration: diag.connectionGeneration,
    obsGraphRevision: graph.revision,
    sceneCollectionName: graph.sceneCollectionName ?? null,
    sceneNames: graph.scenes.map((s) => s.name),
    programScene: graph.currentProgramScene,
    programSceneId: graph.sceneUuids?.[graph.currentProgramScene] ?? graph.currentProgramScene,
    previewScene: graph.currentPreviewScene,
    previewSceneId: graph.sceneUuids?.[graph.currentPreviewScene] ?? graph.currentPreviewScene,
    transitionName,
    activeObsTransitionName: graph.currentTransitionName,
    transitionDurationMs: graph.currentTransitionDurationMs ?? null,
    availableTransitions: [...graph.availableTransitions],
    transitionInProgress: graph.transitionInProgress,
    studioMode: graph.studioMode === true,
    isProtectedMode: true,
    productionProfile: 'DIRECT_OBS_YOUTUBE',
  };
}

function writesIn(entries: RpcEntry[]): string[] {
  return entries
    .filter((e) => e.requestType === 'SetCurrentSceneTransition' || e.requestType === 'TriggerStudioModeTransition')
    .map((e) => (e.requestType === 'SetCurrentSceneTransition' ? `SetCurrentSceneTransition:${e.requestData.transitionName}` : e.requestType));
}

describe('10A-R5 Real OBSWebSocketService Adapter + Loopback OBS v5 Simulator — TOCTOU Window Closure', () => {
  it('1. Control Fade: runs GetSceneList LAST, sends 0 Set + 1 Trigger, CONFIRMED, Program=ENTREVISTA_LAB, 1 audit entry', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      const mark = h.rpcLog.length;
      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);

      const trace = h.rpcLog.slice(mark);
      const preTriggerReads = trace.slice(0, 5).map((e) => e.requestType);
      assert.deepEqual(preTriggerReads, [
        'GetStudioModeEnabled',
        'GetSceneTransitionList',
        'GetCurrentSceneTransition',
        'GetSceneCollectionList',
        'GetSceneList',
      ], 'GetSceneList MUST run LAST during revalidation');
      assert.deepEqual(writesIn(trace), ['TriggerStudioModeTransition']);
      assert.equal(res.outcome, 'CONFIRMED');
      assert.equal(res.transitionSwitched, false);
      assert.equal(res.triggerSent, true);
      assert.equal(h.state.currentProgramScene, 'ENTREVISTA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('2. Control Cut with live CurrentSceneTransitionChanged event: accepts self-initiated +1 revision, Set -> revalidate -> Trigger -> CONFIRMED', async () => {
    const h = await startControllableObs();
    h.setEmitTransitionChangedOnSet(true);
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Cut');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      const mark = h.rpcLog.length;
      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);

      const trace = h.rpcLog.slice(mark);
      assert.deepEqual(writesIn(trace), ['SetCurrentSceneTransition:Cut', 'TriggerStudioModeTransition']);
      assert.equal(res.outcome, 'CONFIRMED');
      assert.equal(res.transitionSwitched, true);
      assert.equal(res.triggerSent, true);
      assert.equal(h.state.currentProgramScene, 'ENTREVISTA_LAB');
      assert.equal(h.state.currentTransitionName, 'Cut');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('3. Delayed revalidation + injected CurrentPreviewSceneChanged(ESCENA_EXTERNA) BEFORE Fade (pre-event GetSceneList): INVALIDATED, 0 writes, Program unchanged', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      // Delay GetSceneList and push CurrentPreviewSceneChanged('ESCENA_EXTERNA') right BEFORE replying with the stale pre-event GetSceneList!
      h.setHook({
        onRpc: 'GetSceneList',
        delayMs: 80,
        beforeReply: (ctrl) => {
          ctrl.state.currentPreviewScene = 'ESCENA_EXTERNA';
          ctrl.emitEvent('CurrentPreviewSceneChanged', {
            sceneName: 'ESCENA_EXTERNA',
            sceneUuid: ctrl.state.sceneUuids.ESCENA_EXTERNA,
          });
        },
      });

      const mark = h.rpcLog.length;
      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);

      const trace = h.rpcLog.slice(mark);
      assert.deepEqual(writesIn(trace), [], 'MUST send 0 OBS writes when Preview changed mid-revalidation');
      assert.equal(res.outcome, 'INVALIDATED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('4. Delayed 2nd revalidation + injected CurrentPreviewSceneChanged(ESCENA_EXTERNA) AFTER SetCurrentSceneTransition(Cut): PARTIAL, 0 Trigger, no blind revert', async () => {
    const h = await startControllableObs();
    h.setEmitTransitionChangedOnSet(true);
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Cut');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      // 1st GetSceneList succeeds cleanly -> SetCurrentSceneTransition('Cut') succeeds -> 2nd GetSceneList injects Preview drift before returning pre-event snapshot!
      h.setHook({
        onRpc: 'GetSceneList',
        matchCallIndex: 2,
        delayMs: 80,
        beforeReply: (ctrl) => {
          ctrl.state.currentPreviewScene = 'ESCENA_EXTERNA';
          ctrl.emitEvent('CurrentPreviewSceneChanged', {
            sceneName: 'ESCENA_EXTERNA',
            sceneUuid: ctrl.state.sceneUuids.ESCENA_EXTERNA,
          });
        },
      });

      const mark = h.rpcLog.length;
      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);

      const trace = h.rpcLog.slice(mark);
      assert.deepEqual(writesIn(trace), ['SetCurrentSceneTransition:Cut'], 'MUST send Set only, 0 Trigger, and NO blind revert');
      assert.equal(res.outcome, 'PARTIAL');
      assert.equal(res.transitionSwitched, true);
      assert.equal(res.triggerSent, false);
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(h.state.currentTransitionName, 'Cut');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('5. Preview round-trip (ENTREVISTA_LAB -> ESCENA_EXTERNA -> ENTREVISTA_LAB) injected mid-revalidation: INVALIDATED, 0 writes', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      h.setHook({
        onRpc: 'GetSceneList',
        delayMs: 70,
        beforeReply: (ctrl) => {
          // Round-trip back to original Preview name BEFORE returning GetSceneList
          ctrl.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'ESCENA_EXTERNA', sceneUuid: ctrl.state.sceneUuids.ESCENA_EXTERNA });
          ctrl.emitEvent('CurrentPreviewSceneChanged', { sceneName: 'ENTREVISTA_LAB', sceneUuid: ctrl.state.sceneUuids.ENTREVISTA_LAB });
        },
      });

      const mark = h.rpcLog.length;
      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);

      const trace = h.rpcLog.slice(mark);
      assert.deepEqual(writesIn(trace), []);
      assert.equal(res.outcome, 'INVALIDATED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('6. Scene UUID replaced for same scene name (ENTREVISTA_LAB): INVALIDATED (PREVIEW_SCENE_ID_CHANGED), 0 writes', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      // Silent UUID replacement on OBS side (same scene name, new sceneUuid!)
      h.state.sceneUuids.ENTREVISTA_LAB = 'uuid-scene-entrevista-recreated-999';

      const mark = h.rpcLog.length;
      const adapter = obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 });
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, adapter, ctx);

      const trace = h.rpcLog.slice(mark);
      assert.deepEqual(writesIn(trace), []);
      assert.equal(res.outcome, 'INVALIDATED');
      assert.equal(res.reasonCode, 'PREVIEW_SCENE_ID_CHANGED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('7. Scene collection: known collection becoming unknown (204) -> INVALIDATED (never cached!), real 500 error -> REJECTED, collection change event -> INVALIDATED', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      // 7A: GetSceneCollectionList returns 204 (unsupported/unknown) after collection was previously known
      const g1 = new BroadcastGuardian();
      const ctx1 = buildCtxFromObs(obs, 'Fade');
      const prep1 = g1.prepareProtectedTransitionIntent(ctx1);
      assert.equal(prep1.ok, true);
      h.setHook({
        onRpc: 'GetSceneCollectionList',
        delayMs: 40,
        overrideReply: () => ({ ok: false, code: 204, comment: 'UnknownRequestType' }),
      });
      const mark1 = h.rpcLog.length;
      const res1 = await g1.confirmAndExecuteProtectedTransition(prep1.intent!.intentId, obs.createProtectedTransitionAdapter(), ctx1);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark1)), []);
      assert.equal(res1.outcome, 'INVALIDATED');
      assert.equal(res1.reasonCode, 'SCENE_COLLECTION_UNKNOWN');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');

      // 7B: GetSceneCollectionList returns real RPC failure (code 500) -> MUST throw LIVE_REVALIDATION_FAILED (never cached!)
      const g2 = new BroadcastGuardian();
      const ctx2 = buildCtxFromObs(obs, 'Fade');
      const prep2 = g2.prepareProtectedTransitionIntent(ctx2);
      assert.equal(prep2.ok, true);
      h.setHook({
        onRpc: 'GetSceneCollectionList',
        delayMs: 40,
        overrideReply: () => ({ ok: false, code: 500, comment: 'InternalCollectionReadError' }),
      });
      const mark2 = h.rpcLog.length;
      const res2 = await g2.confirmAndExecuteProtectedTransition(prep2.intent!.intentId, obs.createProtectedTransitionAdapter(), ctx2);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark2)), []);
      assert.equal(res2.outcome, 'REJECTED');
      assert.equal(res2.reasonCode, 'LIVE_REVALIDATION_FAILED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');

      // 7C: CurrentSceneCollectionChanged event injected during delayed GetSceneList -> INVALIDATED, 0 writes
      const g3 = new BroadcastGuardian();
      const ctx3 = buildCtxFromObs(obs, 'Fade');
      const prep3 = g3.prepareProtectedTransitionIntent(ctx3);
      assert.equal(prep3.ok, true);
      h.setHook({
        onRpc: 'GetSceneList',
        delayMs: 50,
        beforeReply: (ctrl) => {
          ctrl.state.sceneCollectionName = 'OTRA_COLECCION';
          ctrl.emitEvent('CurrentSceneCollectionChanged', { sceneCollectionName: 'OTRA_COLECCION' });
        },
      });
      const mark3 = h.rpcLog.length;
      const res3 = await g3.confirmAndExecuteProtectedTransition(prep3.intent!.intentId, obs.createProtectedTransitionAdapter(), ctx3);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark3)), []);
      assert.equal(res3.outcome, 'INVALIDATED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('8. External SceneTransitionStarted injected during delayed revalidation: INVALIDATED, 0 writes, Program unchanged', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      h.setHook({
        onRpc: 'GetSceneList',
        delayMs: 60,
        beforeReply: (ctrl) => {
          ctrl.emitEvent('SceneTransitionStarted', { transitionName: 'Fade' });
        },
      });

      const mark = h.rpcLog.length;
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, obs.createProtectedTransitionAdapter(), ctx);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark)), []);
      assert.equal(res.outcome, 'INVALIDATED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('9. Monotonic TTL expiry during delayed revalidation: EXPIRED, 0 writes, Program unchanged', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const ttlMs = process.env.FULL_TTL ? 15_000 : 180;
      const delayMs = process.env.FULL_TTL ? 15_200 : 280;
      const g = new BroadcastGuardian({ protectedTransitionTtlMs: ttlMs });
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      h.setHook({ onRpc: 'GetSceneList', delayMs });

      const mark = h.rpcLog.length;
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, obs.createProtectedTransitionAdapter(), ctx);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark)), []);
      assert.equal(res.outcome, 'EXPIRED');
      assert.equal(res.reasonCode, 'TRANSITION_CONFIRMATION_EXPIRED');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('10. Disconnect during revalidation (0 writes, REJECTED) & disconnect during SetCurrentSceneTransition (OUTCOME_UNKNOWN, 0 Trigger, 0 retries)', async () => {
    // 10A: Disconnect mid-revalidation
    const h1 = await startControllableObs();
    const obs1 = await connectAndSync(h1.port);
    try {
      const g1 = new BroadcastGuardian();
      const ctx1 = buildCtxFromObs(obs1, 'Fade');
      const prep1 = g1.prepareProtectedTransitionIntent(ctx1);
      assert.equal(prep1.ok, true);
      h1.setHook({ onRpc: 'GetSceneList', delayMs: 50, dropSocket: true });
      const mark1 = h1.rpcLog.length;
      const res1 = await g1.confirmAndExecuteProtectedTransition(prep1.intent!.intentId, obs1.createProtectedTransitionAdapter(), ctx1);
      assert.deepEqual(writesIn(h1.rpcLog.slice(mark1)), []);
      assert.equal(res1.outcome, 'REJECTED');
      assert.equal(h1.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g1.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs1.disconnect();
      await h1.close();
    }

    // 10B: Disconnect mid-SetCurrentSceneTransition -> OUTCOME_UNKNOWN, 0 Trigger, 0 retries even after reconnect
    const h2 = await startControllableObs();
    const obs2 = await connectAndSync(h2.port);
    try {
      const g2 = new BroadcastGuardian();
      const ctx2 = buildCtxFromObs(obs2, 'Cut');
      const prep2 = g2.prepareProtectedTransitionIntent(ctx2);
      assert.equal(prep2.ok, true);
      h2.setHook({ onRpc: 'SetCurrentSceneTransition', delayMs: 40, dropSocket: true });
      const mark2 = h2.rpcLog.length;
      const res2 = await g2.confirmAndExecuteProtectedTransition(prep2.intent!.intentId, obs2.createProtectedTransitionAdapter(), ctx2);
      const writes = writesIn(h2.rpcLog.slice(mark2));
      assert.deepEqual(writes, ['SetCurrentSceneTransition:Cut']);
      assert.equal(res2.outcome, 'OUTCOME_UNKNOWN');
      assert.equal(res2.reasonCode, 'SET_TRANSITION_OUTCOME_UNKNOWN');
      assert.equal(res2.triggerSent, false);
      assert.equal(h2.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g2.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs2.disconnect();
      await h2.close();
    }
  });

  it('11. Harmless telemetry events (InputVolumeMeters / InputVolumeChanged) during revalidation do NOT invalidate (CONFIRMED)', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      h.setHook({
        onRpc: 'GetSceneList',
        delayMs: 60,
        beforeReply: (ctrl) => {
          ctrl.emitEvent('InputVolumeMeters', { inputs: [{ inputName: 'MIC_STUDIO', inputLevelsMul: [[0.12, 0.14, 0.14]] }] });
          ctrl.emitEvent('InputVolumeChanged', { inputName: 'MIC_STUDIO', inputVolumeMul: 1.0, inputVolumeDb: 0.0 });
        },
      });

      const mark = h.rpcLog.length;
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, obs.createProtectedTransitionAdapter({ postVerifyTimeoutMs: 1500, postVerifyPollMs: 30 }), ctx);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark)), ['TriggerStudioModeTransition']);
      assert.equal(res.outcome, 'CONFIRMED');
      assert.equal(h.state.currentProgramScene, 'ENTREVISTA_LAB');
    } finally {
      obs.disconnect();
      await h.close();
    }
  });

  it('12. Emergency Graphics Clear during delayed revalidation immediately preempts transition (CANCELLED_BY_EMERGENCY_CLEAR, 0 writes)', async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    try {
      const g = new BroadcastGuardian();
      const ctx = buildCtxFromObs(obs, 'Fade');
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.equal(prep.ok, true);

      const dummyGuardianCtx: GuardianContextSnapshot = {
        obsConnectionState: 'READY',
        obsAuthenticated: true,
        obsSynchronized: true,
        obsGraph: obs.getReconciledGraph(),
        obsConnectionGeneration: ctx.obsConnectionGeneration,
        obsStateFreshnessMs: 50,
        streamActive: false,
        streamReconnecting: false,
        recordingActive: false,
        virtualCamActive: false,
        studioMode: true,
        sceneCollectionName: 'SI TE DIJERA QUE',
        sceneCollectionKnown: true,
        graphicsEngineStatus: 'READY',
        graphicsEngineFreshnessMs: 50,
        graphicsEngineStale: false,
        graphicsEngineStatusReason: undefined,
        graphicsEngineInstanceId: 'lab-inst',
        graphicsEngineDataDirHash: null,
        persistenceBlocked: false,
        persistenceStatus: 'OK',
        recoveryStatus: 'CLEAN',
        publishedMediaUrls: new Set<string>(),
        publishedGraphicStates: {},
        stationRevision: 1,
        audioSources: [],
        targetFps: 30,
        activeFps: 30,
        hostAvailableMemoryGib: 8,
        hostCpuTempC: 50,
        activeAlertCount: 0,
        criticalAlertCount: 0,
      };

      h.setHook({
        onRpc: 'GetSceneList',
        delayMs: 80,
        beforeReply: () => {
          void g.executeEmergencyGraphicsClear(
            obs.createEmergencyClearAdapter({ verifyPostClear: false }),
            new Set<string>(),
            dummyGuardianCtx,
            { htmlClearResult: { ok: true } },
          );
        },
      });

      const mark = h.rpcLog.length;
      const res = await g.confirmAndExecuteProtectedTransition(prep.intent!.intentId, obs.createProtectedTransitionAdapter(), ctx);
      assert.deepEqual(writesIn(h.rpcLog.slice(mark)), []);
      assert.equal(res.outcome, 'CANCELLED');
      assert.equal(res.reasonCode, 'CANCELLED_BY_EMERGENCY_CLEAR');
      assert.equal(h.state.currentProgramScene, 'PROGRAMA_LAB');
      assert.equal(g.getAuditTrail().filter((e) => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      obs.disconnect();
      await h.close();
    }
  });
});
