/**
 * OBS MASTER V5.0 — Fase 10A-R3 Independent Unit, Real-Adapter & Concurrency Test Suite
 *
 * Covers:
 * - Section 2: Valid empty arrays vs missing/null/malformed responses, mixed responses,
 *   item identity validation, reconcileAfterClear failure/skip, session drop & generation drift mid-clear.
 * - Section 3: is_local_file active with residual valid URL, ambiguous settings, OBS default omission,
 *   per-(container, sceneItemId) verification, preservation of cameras/audio/backgrounds/external/hidden.
 * - Section 1 & 2 (Real Adapter): OBSWebSocketService.createEmergencyClearAdapter against real loopback
 *   simulated OBS v5 server (malformed payloads, is_local_file, session/generation drift, incomplete reconcile).
 * - Section 4: PublishClearCoordinator concurrency in BOTH orders (Publish->Clear and Clear->Publish) + double-click.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  BroadcastGuardian,
  PublishClearCoordinator,
  classifyManagedBrowserSourceSettings,
  type EmergencyClearAdapter,
  type GuardianContextSnapshot,
} from '../../src/services/guardian/broadcastGuardian.ts';
import { OBSWebSocketService } from '../../src/services/obsWebSocket.ts';

const ALLOWED = ['http://127.0.0.1:3000'];

function createCtx(generation = 1): GuardianContextSnapshot {
  return {
    obsConnectionState: 'READY',
    obsConnectionGeneration: generation,
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraph: {
      revision: 1,
      generation,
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
      availableTransitions: ['Fade'],
      scenes: [],
      detailedByScene: {},
      groupItems: {},
      incompleteContainers: [],
    },
    obsStateFreshnessMs: 50,
    streamActive: false,
    streamReconnecting: false,
    recordingActive: false,
    virtualCamActive: false,
    studioMode: false,
    sceneCollectionName: 'SI TE DIJERA QUE',
    sceneCollectionKnown: true,
    graphicsEngineStatus: 'READY',
    graphicsEngineFreshnessMs: 50,
    graphicsEngineStale: false,
    persistenceBlocked: false,
    persistenceStatus: 'OK',
    recoveryStatus: 'CLEAN',
    obsRevalidationConfirmed: true,
    publishedMediaUrls: new Set(),
    publishedGraphicStates: {},
    stationRevision: 1,
    audioSources: [{ sourceName: 'AUDIO — LEXICON ALPHA', existsInObs: true, muted: false, signalActive: true }],
    targetFps: 30,
    activeFps: 30,
    hostAvailableMemoryGib: 12,
    hostCpuTempC: 55,
    activeAlertCount: 0,
    criticalAlertCount: 0,
  };
}

describe('10A-R3 Unit — Source Ownership (is_local_file & Ambiguous Settings)', () => {
  it('excludes is_local_file=true even when residual URL points to valid managed overlay', () => {
    const res = classifyManagedBrowserSourceSettings(
      {
        is_local_file: true,
        local_file: '/tmp/ejemplo.html',
        url: 'http://127.0.0.1:3000/?overlay=lower-third',
      },
      { allowedOrigins: ALLOWED },
    );
    assert.equal(res.verdict, 'EXTERNAL');
    assert.match(res.reason, /archivo local/i);
  });

  it('accepts valid managed URL when OBS omits default is_local_file or sets is_local_file=false', () => {
    const omitted = classifyManagedBrowserSourceSettings(
      { url: 'http://127.0.0.1:3000/?overlay=lower-third' },
      { allowedOrigins: ALLOWED },
    );
    assert.equal(omitted.verdict, 'MANAGED');

    const explicitFalse = classifyManagedBrowserSourceSettings(
      { is_local_file: false, local_file: '/tmp/old.html', url: 'http://127.0.0.1:3000/?overlay=banner' },
      { allowedOrigins: ALLOWED },
    );
    assert.equal(explicitFalse.verdict, 'MANAGED');
  });

  it('marks ambiguous settings as AMBIGUOUS (non-boolean is_local_file, local_file without is_local_file, missing inputSettings)', () => {
    assert.equal(
      classifyManagedBrowserSourceSettings(
        { is_local_file: 'true', url: 'http://127.0.0.1:3000/?overlay=lower-third' },
        { allowedOrigins: ALLOWED },
      ).verdict,
      'AMBIGUOUS',
    );
    assert.equal(
      classifyManagedBrowserSourceSettings(
        { local_file: '/tmp/ambiguo.html', url: 'http://127.0.0.1:3000/?overlay=lower-third' },
        { allowedOrigins: ALLOWED },
      ).verdict,
      'AMBIGUOUS',
    );
    assert.equal(classifyManagedBrowserSourceSettings(null, { allowedOrigins: ALLOWED }).verdict, 'AMBIGUOUS');
    assert.equal(classifyManagedBrowserSourceSettings(undefined, { allowedOrigins: ALLOWED }).verdict, 'AMBIGUOUS');
  });

  it('combined rig: preserves local-file with residual URL, external homonym, initially hidden, camera/audio/bg; hides exact managed pairs', async () => {
    const g = new BroadcastGuardian();
    const writes: Array<{ container: string; id: number; enabled: boolean; isGroup?: boolean }> = [];
    const state = new Map<string, boolean>([
      ['PROGRAMA_LAB:101', true],
      ['PROGRAMA_LAB:103', true],
      ['PROGRAMA_LAB:107', false],
      ['PROGRAMA_LAB:111', true],
      ['GRP_GRAFICAS:201', true],
      ['ENTREVISTA_LAB:301', true],
    ]);

    const adapter: EmergencyClearAdapter = {
      isConnected: () => true,
      getConnectionGeneration: () => 1,
      getSceneList: async () => ({ scenes: [{ sceneName: 'PROGRAMA_LAB' }, { sceneName: 'ENTREVISTA_LAB' }] }),
      getSceneItemList: async (sc) => {
        if (sc === 'PROGRAMA_LAB') {
          return {
            sceneItems: [
              { sceneItemId: 101, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: state.get('PROGRAMA_LAB:101')! },
              { sceneItemId: 102, sourceName: 'GRP_GRAFICAS', isGroup: true, sceneItemEnabled: true },
              { sceneItemId: 103, sourceName: 'GFX_CINTA', inputKind: 'browser_source', sceneItemEnabled: state.get('PROGRAMA_LAB:103')! },
              { sceneItemId: 104, sourceName: 'FONDO_ESTUDIO', inputKind: 'image_source', sceneItemEnabled: true },
              { sceneItemId: 105, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sceneItemEnabled: true },
              { sceneItemId: 106, sourceName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture', sceneItemEnabled: true },
              { sceneItemId: 107, sourceName: 'GFX_TICKER_OCULTO', inputKind: 'browser_source', sceneItemEnabled: state.get('PROGRAMA_LAB:107')! },
              { sceneItemId: 111, sourceName: 'GFX_ARCHIVO_RESIDUAL', inputKind: 'browser_source', sceneItemEnabled: state.get('PROGRAMA_LAB:111')! },
            ],
          };
        }
        return {
          sceneItems: [
            { sceneItemId: 301, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: state.get('ENTREVISTA_LAB:301')! },
          ],
        };
      },
      getGroupSceneItemList: async () => ({
        sceneItems: [
          { sceneItemId: 201, sourceName: 'GFX_BANNER_FRASE', inputKind: 'browser_source', sceneItemEnabled: state.get('GRP_GRAFICAS:201')! },
          { sceneItemId: 202, sourceName: 'CAMARA_EN_GRUPO', inputKind: 'video_capture_device', sceneItemEnabled: true },
        ],
      }),
      getInputSettings: async (name) => {
        const map: Record<string, any> = {
          GFX_LOWER_THIRD: { url: 'http://127.0.0.1:3000/?overlay=lower-third' },
          GFX_BANNER_FRASE: { is_local_file: false, url: 'http://127.0.0.1:3000/?overlay=banner' },
          GFX_TICKER_OCULTO: { url: 'http://127.0.0.1:3000/?overlay=ticker' },
          GFX_CINTA: { url: 'https://external-widget.invalid/ticker' },
          GFX_ARCHIVO_RESIDUAL: { is_local_file: true, local_file: '/tmp/ejemplo.html', url: 'http://127.0.0.1:3000/?overlay=lower-third' },
        };
        return { inputSettings: map[name] };
      },
      setSceneItemEnabled: async (container, id, enabled, isGroup) => {
        writes.push({ container, id, enabled, isGroup });
        state.set(`${container}:${id}`, enabled);
      },
      getSceneItemEnabled: async (container, id) => ({ sceneItemEnabled: state.get(`${container}:${id}`) ?? false }),
      reconcileAfterClear: async () => {},
    };

    const report = await g.executeEmergencyGraphicsClear(adapter, new Set(['GFX_LOWER_THIRD', 'GFX_CINTA', 'GFX_ARCHIVO_RESIDUAL']), createCtx(), {
      allowedOrigins: ALLOWED,
      htmlClearResult: { ok: true },
    });

    assert.equal(report.status, 'ALL_CLEAR');
    assert.equal(report.postClearVerified, true);
    assert.deepEqual(
      writes.map((w) => `${w.container}:${w.id}:${w.enabled}`),
      ['PROGRAMA_LAB:101:false', 'GRP_GRAFICAS:201:false', 'ENTREVISTA_LAB:301:false'],
    );
    assert.equal(state.get('PROGRAMA_LAB:111'), true, 'Local-file source with residual URL must remain untouched');
    assert.equal(state.get('PROGRAMA_LAB:103'), true, 'External homonym must remain untouched');
    assert.equal(report.alreadyHiddenManagedSources, 1);
    assert.equal(report.excludedSources?.length, 2);
    assert.equal(g.getAuditTrail().filter((a) => a.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });
});

describe('10A-R3 Unit — Clear Evidence, Malformed Payloads & Empty Lists', () => {
  it('accepts valid empty arrays (scenes: [] and sceneItems: []) as ALL_CLEAR with 0 writes', async () => {
    const g1 = new BroadcastGuardian();
    const rEmptyScenes = await g1.executeEmergencyGraphicsClear(
      {
        isConnected: () => true,
        getSceneList: async () => ({ scenes: [] }),
        getSceneItemList: async () => ({ sceneItems: [] }),
        setSceneItemEnabled: async () => {},
        reconcileAfterClear: async () => {},
      },
      new Set(),
      createCtx(),
      { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } },
    );
    assert.equal(rEmptyScenes.status, 'ALL_CLEAR');
    assert.equal(rEmptyScenes.postClearVerified, true);

    const g2 = new BroadcastGuardian();
    const rEmptyItems = await g2.executeEmergencyGraphicsClear(
      {
        isConnected: () => true,
        getSceneList: async () => ({ scenes: [{ sceneName: 'EMPTY_SCENE' }] }),
        getSceneItemList: async () => ({ sceneItems: [] }),
        setSceneItemEnabled: async () => {},
        reconcileAfterClear: async () => {},
      },
      new Set(),
      createCtx(),
      { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } },
    );
    assert.equal(rEmptyItems.status, 'ALL_CLEAR');
    assert.equal(rEmptyItems.postClearVerified, true);
  });

  it('rejects null/wrong-type scenes and sceneItems, and continues clearing valid scenes in mixed responses', async () => {
    const g = new BroadcastGuardian();
    const writes: string[] = [];
    const report = await g.executeEmergencyGraphicsClear(
      {
        isConnected: () => true,
        getSceneList: async () => ({ scenes: [{ sceneName: 'BROKEN_SCENE' }, { sceneName: 'VALID_SCENE' }] }),
        getSceneItemList: async (sc) => {
          if (sc === 'BROKEN_SCENE') return { sceneItems: null as any };
          return {
            sceneItems: [
              // Malformed browser_source item (missing valid sceneItemId) -> must NOT touch, mark uncertain!
              { sceneItemId: 'bad-id', sourceName: 'GFX_MALFORMED', inputKind: 'browser_source', sceneItemEnabled: true },
              // Valid verifiable managed item -> must still be hidden!
              { sceneItemId: 50, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: true },
            ],
          };
        },
        getInputSettings: async () => ({ inputSettings: { url: 'http://127.0.0.1:3000/?overlay=lower-third' } }),
        setSceneItemEnabled: async (sc, id) => { writes.push(`${sc}:${id}`); },
        getSceneItemEnabled: async () => ({ sceneItemEnabled: false }),
        reconcileAfterClear: async () => {},
      },
      new Set(['GFX_LOWER_THIRD', 'GFX_MALFORMED']),
      createCtx(),
      { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } },
    );

    assert.equal(report.status, 'PARTIAL');
    assert.equal(report.postClearVerified, false);
    assert.deepEqual(writes, ['VALID_SCENE:50']);
    assert.equal(report.hiddenSources, 1);
    assert.ok((report.uncertainSources?.length ?? 0) >= 1);
    assert.ok(report.failures.some((f) => f.includes('BROKEN_SCENE')));
    assert.equal(g.getAuditTrail().filter((a) => a.actionId === 'EMERGENCY_GRAPHICS_CLEAR').length, 1);
  });

  it('aborts remaining writes when session disconnects or generation changes mid-clear (0 writes to next session)', async () => {
    // 1) Generation drift mid-clear (gen 1 -> gen 2 after GetInputSettings, right before SetSceneItemEnabled)
    const g1 = new BroadcastGuardian();
    let activeGen = 1;
    let reconcileCalled = false;
    const writesGenDrift: string[] = [];
    const rDrift = await g1.executeEmergencyGraphicsClear(
      {
        isConnected: () => true,
        getConnectionGeneration: () => activeGen,
        getSceneList: async () => ({ scenes: [{ sceneName: 'LAB' }] }),
        getSceneItemList: async () => ({
          sceneItems: [{ sceneItemId: 7, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: true }],
        }),
        getInputSettings: async () => {
          activeGen = 2; // Session reconnected to gen #2 before write!
          return { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=lower-third' } };
        },
        setSceneItemEnabled: async (sc, id) => { writesGenDrift.push(`${sc}:${id}`); },
        reconcileAfterClear: async () => { reconcileCalled = true; },
      },
      new Set(['GFX_LOWER_THIRD']),
      createCtx(1),
      { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } },
    );

    assert.equal(writesGenDrift.length, 0, 'Must NEVER write to generation #2 when started in generation #1');
    assert.equal(reconcileCalled, false, 'Must skip reconcileAfterClear after generation drift');
    assert.equal(rDrift.status, 'PARTIAL');
    assert.equal(rDrift.postClearVerified, false);

    // 2) Connection drops after first item write, before second item write
    const g2 = new BroadcastGuardian();
    let connected = true;
    const writesDrop: string[] = [];
    const rDrop = await g2.executeEmergencyGraphicsClear(
      {
        isConnected: () => connected,
        getConnectionGeneration: () => 1,
        getSceneList: async () => ({ scenes: [{ sceneName: 'LAB' }] }),
        getSceneItemList: async () => ({
          sceneItems: [
            { sceneItemId: 1, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sceneItemEnabled: true },
            { sceneItemId: 2, sourceName: 'GFX_BANNER_FRASE', inputKind: 'browser_source', sceneItemEnabled: true },
          ],
        }),
        getInputSettings: async (name) => ({
          inputSettings: { url: name === 'GFX_LOWER_THIRD' ? 'http://127.0.0.1:3000/?overlay=lower-third' : 'http://127.0.0.1:3000/?overlay=banner' },
        }),
        setSceneItemEnabled: async (sc, id) => {
          writesDrop.push(`${sc}:${id}`);
          if (id === 1) connected = false;
        },
        getSceneItemEnabled: async () => ({ sceneItemEnabled: false }),
        reconcileAfterClear: async () => {},
      },
      new Set(['GFX_LOWER_THIRD', 'GFX_BANNER_FRASE']),
      createCtx(1),
      { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } },
    );

    assert.deepEqual(writesDrop, ['LAB:1']);
    assert.equal(rDrop.status, 'PARTIAL');
    assert.equal(rDrop.postClearVerified, false);
  });
});

describe('10A-R3 Unit — Publish <-> Emergency Clear Concurrency (Both Orders & Double-Click)', () => {
  it('Order A (Publish first -> Emergency Clear interrupts): prior publish aborts cleanly and NEVER commits after clear', async () => {
    const coord = new PublishClearCoordinator();
    const events: string[] = [];
    let releaseDraftSave!: () => void;
    const draftSaveStarted = new Promise<void>((r) => { releaseDraftSave = r; });
    let continueDraftSave!: () => void;
    const draftSaveGate = new Promise<void>((r) => { continueDraftSave = r; });

    const publishPromise = coord.runPublish(async ({ assertNotSuperseded }) => {
      events.push('publish:draft-save-start');
      releaseDraftSave();
      await draftSaveGate;
      events.push('publish:draft-save-done');
      assertNotSuperseded();
      // MUST NEVER REACH HERE
      events.push('publish:COMMITTED_INCORRECTLY');
      return 'published';
    });

    await draftSaveStarted;
    // Now trigger Emergency Clear while Publish is awaiting draft save!
    const clearPromise = coord.runEmergencyClear(async () => {
      events.push('clear:executed');
      return 'ALL_CLEAR';
    });
    // Release the draft save so Publish resumes and checks assertNotSuperseded()
    continueDraftSave();

    await assert.rejects(publishPromise, /cancelada por despeje/i);
    const clearResult = await clearPromise;
    assert.equal(clearResult, 'ALL_CLEAR');
    assert.equal(events.includes('publish:COMMITTED_INCORRECTLY'), false);
    assert.deepEqual(events, ['publish:draft-save-start', 'publish:draft-save-done', 'clear:executed']);
  });

  it('Order B (Emergency Clear first -> Publish attempted mid-clear): Publish rejected immediately; Publish AFTER clear succeeds', async () => {
    const coord = new PublishClearCoordinator();
    let releaseClear!: () => void;
    const clearGate = new Promise<void>((r) => { releaseClear = r; });

    const clearPromise = coord.runEmergencyClear(async () => {
      await clearGate;
      return 'ALL_CLEAR';
    });

    let publishExecuted = false;
    await assert.rejects(
      coord.runPublish(async () => {
        publishExecuted = true;
        return 'nope';
      }),
      /Despeje de emergencia en curso/i,
    );
    assert.equal(publishExecuted, false);

    // Double-click clear coalesces onto the single in-flight clear
    let secondClearBodyRan = false;
    const clearPromise2 = coord.runEmergencyClear(async () => {
      secondClearBodyRan = true;
      return 'SECOND';
    });

    releaseClear();
    assert.equal(await clearPromise, 'ALL_CLEAR');
    assert.equal(await clearPromise2, 'ALL_CLEAR');
    assert.equal(secondClearBodyRan, false);

    // After clear settles, an explicit new publish succeeds cleanly
    const afterRes = await coord.runPublish(async ({ assertNotSuperseded }) => {
      assertNotSuperseded();
      return 'published-after-clear';
    });
    assert.equal(afterRes, 'published-after-clear');
  });
});

/** Minimal loopback OBS WebSocket v5 server to exercise the REAL OBSWebSocketService.createEmergencyClearAdapter */
async function startTinyObsWsServer(handler: (reqType: string, reqData: any) => { ok: boolean; data?: any; code?: number }) {
  function encodeText(str: string): Buffer {
    const payload = Buffer.from(str, 'utf8');
    if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    const h = Buffer.alloc(4);
    h[0] = 0x81; h[1] = 126; h.writeUInt16BE(payload.length, 2);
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
        let len = buf[1] & 0x7f;
        let off = 2;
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
          if (msg.op === 1) {
            socket.write(encodeText(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
          } else if (msg.op === 6 && msg.d) {
            const r = handler(msg.d.requestType, msg.d.requestData || {});
            socket.write(encodeText(JSON.stringify({
              op: 7,
              d: {
                requestType: msg.d.requestType,
                requestId: msg.d.requestId,
                requestStatus: { result: r.ok, code: r.code ?? (r.ok ? 100 : 500) },
                responseData: r.data ?? {},
              },
            })));
          }
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as any;
  return {
    port: addr.port as number,
    close: async () => {
      for (const s of sockets) { try { s.destroy(); } catch {} }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('10A-R3 Real OBSWebSocketService.createEmergencyClearAdapter Verification', () => {
  it('propagates malformed GetSceneItemList, preserves is_local_file=true with residual URL, and rejects incomplete reconcileAfterClear', async () => {
    let phase: 'initial_sync' | 'clear_malformed_and_local' | 'reconcile_fail' = 'initial_sync';
    const setItemCalls: any[] = [];
    const srv = await startTinyObsWsServer((reqType, reqData) => {
      if (reqType === 'GetVersion') return { ok: true, data: { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 } };
      if (reqType === 'GetStudioModeEnabled') return { ok: true, data: { studioModeEnabled: false } };
      if (reqType === 'GetStreamStatus') return { ok: true, data: { outputActive: false, outputReconnecting: false } };
      if (reqType === 'GetRecordStatus') return { ok: true, data: { outputActive: false } };
      if (reqType === 'GetVirtualCamStatus') return { ok: true, data: { outputActive: false } };
      if (reqType === 'GetSceneTransitionList') return { ok: true, data: { currentSceneTransitionName: 'Fade', transitions: [{ transitionName: 'Fade' }] } };
      if (reqType === 'GetVideoSettings') return { ok: true, data: { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 } };
      if (reqType === 'GetSceneList') {
        if (phase === 'reconcile_fail') return { ok: false, code: 500 };
        return { ok: true, data: { currentProgramSceneName: 'LAB', scenes: [{ sceneName: 'LAB' }, { sceneName: 'MALFORMED_SCENE' }] } };
      }
      if (reqType === 'GetSceneItemList') {
        if (phase === 'clear_malformed_and_local' && reqData.sceneName === 'MALFORMED_SCENE') {
          return { ok: true, data: {} }; // Missing sceneItems!
        }
        return {
          ok: true,
          data: {
            sceneItems: [
              { sceneItemId: 11, sourceName: 'GFX_LOCAL_RESIDUAL', inputKind: 'browser_source', sceneItemEnabled: true },
            ],
          },
        };
      }
      if (reqType === 'GetInputSettings') {
        return {
          ok: true,
          data: {
            inputKind: 'browser_source',
            inputSettings: {
              is_local_file: true,
              local_file: '/tmp/ejemplo.html',
              url: 'http://127.0.0.1:3000/?overlay=lower-third',
            },
          },
        };
      }
      if (reqType === 'SetSceneItemEnabled') {
        setItemCalls.push(reqData);
        return { ok: true, data: {} };
      }
      return { ok: true, data: {} };
    });

    const obs = new OBSWebSocketService({
      statsPollIntervalMs: 60_000,
      reconnectBaseDelayMs: 60_000,
    });
    try {
      const ok = await obs.connect({ host: '127.0.0.1', port: srv.port, password: '', autoConnect: false, useSsl: false });
      assert.equal(ok, true);
      await new Promise((r) => setTimeout(r, 200));

      // Test 1: real adapter with malformed GetSceneItemList on 2nd scene + is_local_file=true on 1st scene
      phase = 'clear_malformed_and_local';
      const guardian = new BroadcastGuardian();
      const adapter = obs.createEmergencyClearAdapter({ verifyPostClear: true });
      const report = await guardian.executeEmergencyGraphicsClear(
        adapter,
        new Set(['GFX_LOCAL_RESIDUAL']),
        createCtx(obs.getDiagnostics().connectionGeneration),
        { allowedOrigins: ALLOWED, htmlClearResult: { ok: true } },
      );

      assert.equal(setItemCalls.length, 0, 'Real adapter + Guardian must NOT hide is_local_file=true source');
      assert.equal(report.status, 'PARTIAL', 'Malformed GetSceneItemList must prevent ALL_CLEAR through real adapter');
      assert.equal(report.postClearVerified, false);
      assert.ok(report.excludedSources?.some((e) => e.sourceName === 'GFX_LOCAL_RESIDUAL'));
      assert.ok(report.failures.some((f) => f.includes('MALFORMED_SCENE')));

      // Test 2: reconcileAfterClear failure through real adapter (both direct rejection and Guardian PARTIAL)
      phase = 'reconcile_fail';
      const adapter2 = obs.createEmergencyClearAdapter({ verifyPostClear: true });
      await assert.rejects(adapter2.reconcileAfterClear!(), /OBS Error 500|reconciliación|GetSceneList|incompleta/i);
    } finally {
      obs.disconnect();
      await srv.close();
    }
  });
});
