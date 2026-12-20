// 10A-R5B. El simulador y los helpers se tomaron de real-adapter-toctou-10a-r5.test.ts.
// Solo TCP en loopback con puerto efímero. No conecta con la instancia de OBS del operador.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  BroadcastGuardian,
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

interface LabCase {
  title: string;
  transition?: 'Fade' | 'Cut';
  outcome: string;
  writes: string[];
  arm?: (h: ControllableObsHarness, g: BroadcastGuardian) => void;
  context?: (ctx: ProtectedTransitionContextSnapshot) => ProtectedTransitionContextSnapshot;
  omitAppHooks?: boolean;
}

function check(c: LabCase) {
  it(c.title, async () => {
    const h = await startControllableObs();
    const obs = await connectAndSync(h.port);
    const g = new BroadcastGuardian();
    const name = c.transition ?? 'Fade';
    const off = c.omitAppHooks ? () => {} : obs.registerGuardianHooks({
      onInvalidate: () => g.invalidateAllConfirmations(),
      onReconciled: () => g.markStateReconciled(),
    });
    try {
      const ctx = buildCtxFromObs(obs, name);
      const prep = g.prepareProtectedTransitionIntent(ctx);
      assert.ok(prep.ok && prep.intent);
      c.arm?.(h, g);
      const mark = h.rpcLog.length;
      const options = c.omitAppHooks ? undefined : {
        getCurrentContext: () => {
          const latest = buildCtxFromObs(obs, name);
          return c.context?.(latest) ?? latest;
        },
      };
      const r = await g.confirmAndExecuteProtectedTransition(
        prep.intent.intentId, obs.createProtectedTransitionAdapter(), ctx, undefined, options,
      );
      const actual = h.rpcLog.slice(mark).filter(e => !e.requestType.startsWith('Get'));
      const writes = writesIn(actual);
      console.log(JSON.stringify({test:c.title, outcome:r.outcome, reason:r.reasonCode, writes, program:h.state.currentProgramScene}));
      assert.equal(actual.length, writes.length, 'Otra orden inesperada en OBS');
      assert.deepEqual(writes, c.writes);
      assert.equal(h.state.currentProgramScene, c.writes.includes(trigger) ? 'ENTREVISTA_LAB' : 'PROGRAMA_LAB');
      assert.equal(r.outcome, c.outcome);
      assert.equal(g.getAuditTrail().filter(e => e.actionId === 'TRIGGER_TRANSITION').length, 1);
    } finally {
      off();
      obs.disconnect();
      await h.close();
    }
  });
}

const select = 'SetCurrentSceneTransition:Cut';
const trigger = 'TriggerStudioModeTransition';
check({title:'Control Fade', outcome:'CONFIRMED', writes:[trigger]});
check({title:'Control Cut', transition:'Cut', outcome:'CONFIRMED', writes:[select, trigger]});

function sourceChange(index: number, event = 'InputSettingsChanged') {
  return (h: ControllableObsHarness) => h.setHook({
    onRpc:'GetSceneList', matchCallIndex:index, delayMs:45,
    beforeReply: ctrl => ctrl.emitEvent(event, {inputName:'CAMARA_INVITADO',inputSettings:{}}),
  });
}

check({title:'Fuente cambia antes de Fade', arm:sourceChange(1), outcome:'INVALIDATED', writes:[]});
check({title:'Fuente cambia antes de elegir Cut', transition:'Cut', arm:sourceChange(1), outcome:'INVALIDATED', writes:[]});
check({title:'Fuente cambia después de elegir Cut', transition:'Cut', arm:sourceChange(2), outcome:'PARTIAL', writes:[select]});
check({title:'Fuente eliminada sin depender de React', arm:sourceChange(1,'InputRemoved'), omitAppHooks:true, outcome:'INVALIDATED', writes:[]});
check({title:'Revocación general seguida de reconciliación', outcome:'INVALIDATED', writes:[], arm:(h,g) => {
  h.setHook({onRpc:'GetSceneList',delayMs:40,beforeReply:() => {
    g.invalidateAllConfirmations();
    g.markStateReconciled();
  }});
}});

for (const [title, drift] of [
  ['Grafo desactualizado', {stale:true}],
  ['Grafo incompleto', {graphComplete:false}],
  ['Sin sincronización', {synchronized:false}],
  ['Antigüedad ausente', {stateFreshnessMs:null}],
  ['Antigüedad vencida', {stateFreshnessMs:10001}],
] as const) {
  let checks = 0;
  check({title, outcome:'INVALIDATED', writes:[], context:ctx => ++checks === 1 ? ctx : {...ctx,...drift}});
}

check({title:'UUID conocido de Preview desaparece durante la consulta',outcome:'INVALIDATED',writes:[],arm:h=>{
  h.setHook({onRpc:'GetSceneList',delayMs:30,overrideReply:d=>({
    ok:true,code:100,data:{...d,currentPreviewSceneUuid:undefined,
    scenes:d.scenes.map((s:Record<string,string>)=>s.sceneName===d.currentPreviewSceneName?{sceneName:s.sceneName}:s)},
  })});
}});

check({title:'Program final homónimo con otro UUID',outcome:'OUTCOME_UNKNOWN',writes:[trigger],arm:h=>{
  h.setHook({onRpc:'GetSceneList',matchCallIndex:2,delayMs:35,overrideReply:d=>({
    ok:true,code:100,data:{...d,currentProgramSceneUuid:'recreated',
    scenes:d.scenes.map((s:Record<string,string>)=>s.sceneName===d.currentProgramSceneName?{...s,sceneUuid:'recreated'}:s)},
  })});
}});

check({title:'Una RPC supera 5 s antes de caducar la autorización',outcome:'REJECTED',writes:[],arm:h=>{
  h.setHook({onRpc:'GetSceneList',delayMs:5200});
}});

check({title:'TTL de 15 s superado en cinco lecturas dentro del límite individual',outcome:'EXPIRED',writes:[],arm:h=>{
  const reads = ['GetStudioModeEnabled','GetSceneTransitionList','GetCurrentSceneTransition','GetSceneCollectionList','GetSceneList'];
  function delay(i:number) {
    if (i < reads.length) h.setHook({onRpc:reads[i],delayMs:3080,beforeReply:()=>delay(i+1)});
  }
  delay(0);
}});
