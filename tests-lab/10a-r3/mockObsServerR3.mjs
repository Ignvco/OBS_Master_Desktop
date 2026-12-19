/**
 * OBS MASTER V5.0 — Fase 10A-R3 Loopback Simulated OBS WebSocket v5 Server
 *
 * Strictly bound to 127.0.0.1:0. Includes:
 * - Managed normal (101), grouped (201), reused (301), initially hidden (107)
 * - External homonym (103)
 * - Local-file browser source with active is_local_file=true AND residual valid overlay URL (111)
 * - Fault injection: malformed GetSceneItemList ({}), ambiguous local_file without is_local_file,
 *   mid-clear disconnect right after first SetSceneItemEnabled, plus zero forbidden calls.
 */
import http from 'node:http';
import crypto from 'node:crypto';

function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export function createR3ObsFixture(enginePort) {
  const localOrigin = `http://127.0.0.1:${enginePort}`;
  return {
    currentProgramScene: 'PROGRAMA_LAB',
    currentPreviewScene: 'ENTREVISTA_LAB',
    studioMode: false,
    virtualCamActive: false,
    streamActive: false,
    recordingActive: false,
    currentTransitionName: 'Fade',
    transitions: ['Fade', 'Cut'],
    scenes: {
      PROGRAMA_LAB: [
        { sceneItemId: 101, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'managed_normal' },
        { sceneItemId: 102, sourceName: 'GRP_GRAFICAS', inputKind: null, sourceType: 'OBS_SOURCE_TYPE_SCENE', sceneItemEnabled: true, sceneItemLocked: false, isGroup: true, role: 'managed_group_container' },
        { sceneItemId: 103, sourceName: 'GFX_CINTA', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'external_homonym' },
        { sceneItemId: 104, sourceName: 'FONDO_ESTUDIO', inputKind: 'image_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'background' },
        { sceneItemId: 105, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'camera' },
        { sceneItemId: 106, sourceName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'audio' },
        { sceneItemId: 107, sourceName: 'GFX_TICKER_OCULTO', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: false, sceneItemLocked: false, isGroup: false, role: 'managed_initially_hidden' },
        { sceneItemId: 111, sourceName: 'GFX_ARCHIVO_RESIDUAL', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'local_file_with_residual_managed_url' },
      ],
      ENTREVISTA_LAB: [
        { sceneItemId: 301, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'managed_reused' },
        { sceneItemId: 302, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'camera_second_scene' },
        { sceneItemId: 303, sourceName: 'FONDO_ESTUDIO', inputKind: 'image_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'background_second_scene' },
      ],
    },
    groups: {
      GRP_GRAFICAS: [
        { sceneItemId: 201, sourceName: 'GFX_BANNER_FRASE', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'managed_in_group' },
        { sceneItemId: 202, sourceName: 'CAMARA_EN_GRUPO', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false, role: 'camera_in_group' },
      ],
    },
    inputSettings: {
      GFX_LOWER_THIRD: {
        inputKind: 'browser_source',
        // OBS omits default is_local_file=false
        inputSettings: { url: `${localOrigin}/?overlay=lower-third`, width: 1920, height: 1080 },
      },
      GFX_BANNER_FRASE: {
        inputKind: 'browser_source',
        inputSettings: { is_local_file: false, url: `${localOrigin}/?overlay=banner`, width: 1920, height: 1080 },
      },
      GFX_TICKER_OCULTO: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/?overlay=ticker`, width: 1920, height: 120 },
      },
      GFX_CINTA: {
        inputKind: 'browser_source',
        inputSettings: { url: 'https://external-widget.invalid/third-party-ticker', width: 1920, height: 120 },
      },
      GFX_ARCHIVO_RESIDUAL: {
        inputKind: 'browser_source',
        inputSettings: {
          is_local_file: true,
          local_file: '/tmp/ejemplo.html',
          url: `${localOrigin}/?overlay=lower-third`,
          width: 1920,
          height: 1080,
        },
      },
    },
  };
}

export async function startMockObsServerR3(enginePort) {
  let state = createR3ObsFixture(enginePort);
  let malformedSceneItemsTarget = null;
  let ambiguousLocalFileMode = false;
  let disconnectAfterWriteItemId = null;
  let rejectConnections = false;
  let rpcSeq = 0;
  const rpcLog = [];
  const sockets = new Set();

  function broadcastEvent(eventType, eventData) {
    const frame = encodeWsText(JSON.stringify({ op: 5, d: { eventType, eventData } }));
    for (const sock of sockets) {
      try { sock.write(frame); } catch { /* ignore */ }
    }
  }

  function snapshotSceneState() {
    const scenes = {};
    for (const [k, list] of Object.entries(state.scenes)) {
      scenes[k] = list.map((it) => ({ sceneItemId: it.sceneItemId, sourceName: it.sourceName, inputKind: it.inputKind, isGroup: it.isGroup, role: it.role, enabled: it.sceneItemEnabled }));
    }
    const groups = {};
    for (const [k, list] of Object.entries(state.groups)) {
      groups[k] = list.map((it) => ({ sceneItemId: it.sceneItemId, sourceName: it.sourceName, inputKind: it.inputKind, role: it.role, enabled: it.sceneItemEnabled }));
    }
    return {
      currentProgramScene: state.currentProgramScene,
      currentPreviewScene: state.currentPreviewScene,
      studioMode: state.studioMode,
      virtualCamActive: state.virtualCamActive,
      streamActive: state.streamActive,
      recordingActive: state.recordingActive,
      scenes,
      groups,
    };
  }

  function handleRequest(socket, { requestId, requestType, requestData = {} }) {
    const reply = (ok, responseData = {}, code = 100, comment) => {
      rpcSeq += 1;
      rpcLog.push({
        seq: rpcSeq,
        ts: new Date().toISOString(),
        requestType,
        requestData,
        ok,
        code,
        ...(comment ? { comment } : {}),
      });
      socket.write(encodeWsText(JSON.stringify({
        op: 7,
        d: { requestType, requestId, requestStatus: { result: ok, code, ...(comment ? { comment } : {}) }, responseData },
      })));
    };

    switch (requestType) {
      case 'GetVersion':
        return reply(true, { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1, platform: 'linux', platformDescription: 'Simulated OBS Studio 32.2.0 (10A-R3 Lab)' });
      case 'GetSceneCollectionList':
        return reply(true, { currentSceneCollectionName: 'SI TE DIJERA QUE', sceneCollections: ['SI TE DIJERA QUE'] });
      case 'GetProfileList':
        return reply(true, { currentProfileName: 'BROADCAST-01', profiles: ['BROADCAST-01'] });
      case 'GetVideoSettings':
        return reply(true, { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 });
      case 'GetSceneList':
        return reply(true, {
          currentProgramSceneName: state.currentProgramScene,
          currentPreviewSceneName: state.studioMode ? state.currentPreviewScene : null,
          scenes: Object.keys(state.scenes).map((sceneName, idx) => ({ sceneName, sceneIndex: idx })),
        });
      case 'GetSceneItemList': {
        if (malformedSceneItemsTarget && requestData.sceneName === malformedSceneItemsTarget) {
          return reply(true, {}); // Intentionally omit sceneItems!
        }
        const list = state.scenes[requestData.sceneName];
        if (!list) return reply(false, {}, 600, `Scene not found: ${requestData.sceneName}`);
        return reply(true, { sceneItems: list.map((it) => ({ ...it })) });
      }
      case 'GetGroupSceneItemList': {
        const list = state.groups[requestData.sceneName];
        if (!list) return reply(false, {}, 600, `Group not found: ${requestData.sceneName}`);
        return reply(true, { sceneItems: list.map((it) => ({ ...it })) });
      }
      case 'GetInputSettings': {
        if (ambiguousLocalFileMode && requestData.inputName === 'GFX_ARCHIVO_RESIDUAL') {
          return reply(true, {
            inputKind: 'browser_source',
            inputSettings: {
              // Ambiguous: local_file populated while is_local_file omitted
              local_file: '/tmp/ambiguo.html',
              url: `http://127.0.0.1:${enginePort}/?overlay=lower-third`,
            },
          });
        }
        const entry = state.inputSettings[requestData.inputName];
        if (!entry) return reply(true, { inputKind: 'unknown', inputSettings: {} });
        return reply(true, { inputKind: entry.inputKind, inputSettings: { ...entry.inputSettings } });
      }
      case 'GetInputList':
        return reply(true, {
          inputs: [
            { inputName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture' },
            ...Object.entries(state.inputSettings).map(([inputName, v]) => ({ inputName, inputKind: v.inputKind })),
          ],
        });
      case 'GetInputMute':
        return reply(true, { inputMuted: false });
      case 'GetInputVolume':
        return reply(true, { inputVolumeMul: 1, inputVolumeDb: 0 });
      case 'GetStudioModeEnabled':
        return reply(true, { studioModeEnabled: state.studioMode });
      case 'GetStreamStatus':
        return reply(true, { outputActive: false, outputReconnecting: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputCongestion: 0, outputBytes: 0, outputSkippedFrames: 0, outputTotalFrames: 0 });
      case 'GetRecordStatus':
        return reply(true, { outputActive: false, outputPaused: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputBytes: 0 });
      case 'GetVirtualCamStatus':
        return reply(true, { outputActive: state.virtualCamActive });
      case 'GetSceneTransitionList':
        return reply(true, { currentSceneTransitionName: state.currentTransitionName, currentSceneTransitionKind: 'fade_transition', transitions: state.transitions.map((transitionName) => ({ transitionName, transitionKind: 'fade_transition' })) });
      case 'GetStats':
        return reply(true, { cpuUsage: 7.2, memoryUsage: 465, availableDiskSpace: 180000, activeFps: 30, averageFrameRenderTime: 2.8, renderSkippedFrames: 0, renderTotalFrames: 900, outputSkippedFrames: 0, outputTotalFrames: 900 });
      case 'SetSceneItemEnabled': {
        const { sceneName, sceneItemId, sceneItemEnabled } = requestData;
        const container = state.scenes[sceneName] || state.groups[sceneName];
        if (!container) return reply(false, {}, 600, `Container not found: ${sceneName}`);
        const item = container.find((i) => i.sceneItemId === sceneItemId);
        if (!item) return reply(false, {}, 600, `Item ${sceneItemId} not found in ${sceneName}`);
        item.sceneItemEnabled = Boolean(sceneItemEnabled);
        broadcastEvent('SceneItemEnableStateChanged', { sceneName, sceneItemId, sceneItemEnabled: item.sceneItemEnabled });
        reply(true, {});
        if (disconnectAfterWriteItemId !== null && sceneItemId === disconnectAfterWriteItemId) {
          disconnectAfterWriteItemId = null;
          rejectConnections = true;
          setTimeout(() => {
            for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
            sockets.clear();
          }, 5);
        }
        return;
      }
      case 'StartStream':
      case 'StopStream':
      case 'ToggleStream':
      case 'StartRecord':
      case 'StopRecord':
      case 'ToggleRecord':
      case 'StartVirtualCam':
      case 'StopVirtualCam':
      case 'SetCurrentProfile':
      case 'SetInputMute':
      case 'SetInputVolume':
        return reply(false, {}, 403, `FORBIDDEN_IN_10A_R3_LAB: ${requestType}`);
      default:
        return reply(false, {}, 204, `Unsupported request in lab mock: ${requestType}`);
    }
  }

  const server = http.createServer((_req, res) => { res.writeHead(426); res.end('Upgrade required'); });
  server.on('upgrade', (req, socket) => {
    if (rejectConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.add(socket);
    socket.write(encodeWsText(JSON.stringify({ op: 0, d: { obsWebSocketVersion: '5.7.4', rpcVersion: 1 } })));

    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let payloadLen = buffer[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) { if (buffer.length < 4) return; payloadLen = buffer.readUInt16BE(2); offset = 4; }
        else if (payloadLen === 127) { if (buffer.length < 10) return; payloadLen = Number(buffer.readBigUInt64BE(2)); offset = 10; }
        const totalLen = offset + (masked ? 4 : 0) + payloadLen;
        if (buffer.length < totalLen) return;
        let payload = buffer.subarray(offset + (masked ? 4 : 0), totalLen);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i += 1) unmasked[i] = payload[i] ^ mask[i % 4];
          payload = unmasked;
        }
        buffer = buffer.subarray(totalLen);
        if (opcode === 0x8) { sockets.delete(socket); socket.end(); return; }
        if (opcode === 0x9) { socket.write(Buffer.from([0x8a, 0x00])); continue; }
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.op === 1) socket.write(encodeWsText(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
            else if (msg.op === 6 && msg.d) handleRequest(socket, msg.d);
          } catch { /* ignore */ }
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    getState: snapshotSceneState,
    getRpcMark: () => rpcLog.length,
    getRpcSince: (mark) => rpcLog.slice(mark),
    getAllRpc: () => [...rpcLog],
    setMalformedSceneItems: (sceneName) => { malformedSceneItemsTarget = sceneName || null; },
    setAmbiguousLocalFile: (flag) => { ambiguousLocalFileMode = Boolean(flag); },
    setDisconnectAfterWriteItem: (id) => { disconnectAfterWriteItemId = Number.isFinite(id) ? id : null; },
    allowConnections: () => { rejectConnections = false; },
    resetFixture: () => {
      state = createR3ObsFixture(enginePort);
      malformedSceneItemsTarget = null;
      ambiguousLocalFileMode = false;
      disconnectAfterWriteItemId = null;
      rejectConnections = false;
      return snapshotSceneState();
    },
    close: () => {
      for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      server.close();
    },
  };
}
