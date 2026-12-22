/**
 * OBS MASTER V5.0 — Fase 10A-R4 Loopback Simulated OBS WebSocket v5 Server
 *
 * Strictly bound to 127.0.0.1:0. Supports 3 scenes (PROGRAMA_LAB, ENTREVISTA_LAB, ESCENA_EXTERNA),
 * GetCurrentSceneTransition (duration 350 ms), GetSceneCollectionList, external Preview changes,
 * unexpected-final-Program fault injection, lost-ACK fault injection, disconnect/reconnect,
 * and strict zero-forbidden-call enforcement.
 */
import http from 'node:http';
import crypto from 'node:crypto';

function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) header = Buffer.from([0x81, len]);
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

export function createR4Fixture(enginePort) {
  const localOrigin = `http://127.0.0.1:${enginePort}`;
  return {
    currentProgramScene: 'PROGRAMA_LAB',
    currentPreviewScene: 'ENTREVISTA_LAB',
    studioMode: true,
    virtualCamActive: false,
    streamActive: false,
    recordingActive: false,
    currentTransitionName: 'Fade',
    currentTransitionDurationMs: 350,
    transitions: ['Fade', 'Cut'],
    sceneCollectionName: 'SI TE DIJERA QUE',
    scenes: {
      PROGRAMA_LAB: [
        { sceneItemId: 101, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
        { sceneItemId: 105, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
        { sceneItemId: 106, sourceName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
      ],
      ENTREVISTA_LAB: [
        { sceneItemId: 301, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
        { sceneItemId: 302, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
      ],
      ESCENA_EXTERNA: [
        { sceneItemId: 401, sourceName: 'CAMARA_ESTUDIO', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
      ],
    },
    inputSettings: {
      GFX_LOWER_THIRD: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/?overlay=lower-third`, width: 1920, height: 1080 },
      },
    },
  };
}

export async function startMockObsServerR4(enginePort, { interceptReply, omitSceneEvents = false } = {}) {
  let state = createR4Fixture(enginePort);
  let unexpectedFinalProgram = null;
  let dropOnTrigger = false;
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

  function snapshot() {
    return {
      currentProgramScene: state.currentProgramScene,
      currentPreviewScene: state.currentPreviewScene,
      studioMode: state.studioMode,
      virtualCamActive: state.virtualCamActive,
      currentTransitionName: state.currentTransitionName,
      currentTransitionDurationMs: state.currentTransitionDurationMs,
      sceneCollectionName: state.sceneCollectionName,
    };
  }

  function handleRequest(socket, { requestId, requestType, requestData = {} }) {
    const reply = (ok, responseData = {}, code = 100, comment) => {
      rpcSeq += 1;
      rpcLog.push({ seq: rpcSeq, ts: new Date().toISOString(), requestType, requestData, ok, code, ...(comment ? { comment } : {}) });
      const respond = () => socket.write(encodeWsText(JSON.stringify({
        op: 7,
        d: { requestType, requestId, requestStatus: { result: ok, code, ...(comment ? { comment } : {}) }, responseData },
      })));
      if (!interceptReply?.(requestType, respond)) respond();
    };

    switch (requestType) {
      case 'GetVersion':
        return reply(true, { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1, platform: 'linux', platformDescription: 'Simulated OBS Studio 32.2.0 (10A-R4 Lab)' });
      case 'GetSceneCollectionList':
        return reply(true, { currentSceneCollectionName: state.sceneCollectionName, sceneCollections: [state.sceneCollectionName] });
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
        const list = state.scenes[requestData.sceneName];
        if (!list) return reply(false, {}, 600, `Scene not found: ${requestData.sceneName}`);
        return reply(true, { sceneItems: list.map((it) => ({ ...it })) });
      }
      case 'GetInputSettings': {
        const entry = state.inputSettings[requestData.inputName];
        if (!entry) return reply(true, { inputKind: 'unknown', inputSettings: {} });
        return reply(true, { inputKind: entry.inputKind, inputSettings: { ...entry.inputSettings } });
      }
      case 'GetInputList':
        return reply(true, {
          inputs: [
            { inputName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture' },
            { inputName: 'GFX_LOWER_THIRD', inputKind: 'browser_source' },
          ],
        });
      case 'GetInputMute':
        return reply(true, { inputMuted: false });
      case 'GetInputVolume':
        return reply(true, { inputVolumeMul: 1, inputVolumeDb: 0 });
      case 'GetStudioModeEnabled':
        return reply(true, { studioModeEnabled: state.studioMode });
      case 'SetStudioModeEnabled':
        state.studioMode = Boolean(requestData.studioModeEnabled);
        broadcastEvent('StudioModeStateChanged', { studioModeEnabled: state.studioMode });
        return reply(true, {});
      case 'GetStreamStatus':
        return reply(true, { outputActive: false, outputReconnecting: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputCongestion: 0, outputBytes: 0, outputSkippedFrames: 0, outputTotalFrames: 0 });
      case 'GetRecordStatus':
        return reply(true, { outputActive: false, outputPaused: false, outputTimecode: '00:00:00.000', outputDuration: 0, outputBytes: 0 });
      case 'GetVirtualCamStatus':
        return reply(true, { outputActive: state.virtualCamActive });
      case 'GetSceneTransitionList':
        return reply(true, {
          currentSceneTransitionName: state.currentTransitionName,
          currentSceneTransitionKind: 'fade_transition',
          transitions: state.transitions.map((transitionName) => ({ transitionName, transitionKind: 'fade_transition' })),
        });
      case 'GetCurrentSceneTransition':
        return reply(true, {
          transitionName: state.currentTransitionName,
          transitionKind: 'fade_transition',
          transitionFixed: false,
          transitionDuration: state.currentTransitionDurationMs,
          transitionConfigurable: false,
        });
      case 'GetStats':
        return reply(true, { cpuUsage: 7.0, memoryUsage: 460, availableDiskSpace: 180000, activeFps: 30, averageFrameRenderTime: 2.8, renderSkippedFrames: 0, renderTotalFrames: 900, outputSkippedFrames: 0, outputTotalFrames: 900 });
      case 'SetSceneItemEnabled': {
        const { sceneName, sceneItemId, sceneItemEnabled } = requestData;
        const list = state.scenes[sceneName];
        if (!list) return reply(false, {}, 600, `Scene not found: ${sceneName}`);
        const item = list.find((i) => i.sceneItemId === sceneItemId);
        if (!item) return reply(false, {}, 600, `Item ${sceneItemId} not found`);
        item.sceneItemEnabled = Boolean(sceneItemEnabled);
        broadcastEvent('SceneItemEnableStateChanged', { sceneName, sceneItemId, sceneItemEnabled: item.sceneItemEnabled });
        return reply(true, {});
      }
      case 'SetCurrentProgramScene': {
        if (!state.scenes[requestData.sceneName]) return reply(false, {}, 600, 'Unknown scene');
        state.currentProgramScene = requestData.sceneName;
        if (!omitSceneEvents) broadcastEvent('CurrentProgramSceneChanged', { sceneName: state.currentProgramScene });
        return reply(true, {});
      }
      case 'SetCurrentPreviewScene': {
        if (!state.scenes[requestData.sceneName]) return reply(false, {}, 600, 'Unknown scene');
        state.currentPreviewScene = requestData.sceneName;
        if (!omitSceneEvents) broadcastEvent('CurrentPreviewSceneChanged', { sceneName: state.currentPreviewScene });
        return reply(true, {});
      }
      case 'SetCurrentSceneTransition': {
        state.currentTransitionName = requestData.transitionName || 'Fade';
        broadcastEvent('CurrentSceneTransitionChanged', { transitionName: state.currentTransitionName });
        return reply(true, {});
      }
      case 'TriggerStudioModeTransition': {
        if (!state.studioMode) return reply(false, {}, 501, 'Studio mode disabled');
        if (dropOnTrigger) {
          dropOnTrigger = false;
          rpcSeq += 1;
          rpcLog.push({ seq: rpcSeq, ts: new Date().toISOString(), requestType, requestData, ok: false, code: 0, comment: 'Simulated lost ACK / socket dropped' });
          for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
          sockets.clear();
          return;
        }
        if (unexpectedFinalProgram) {
          const forced = unexpectedFinalProgram;
          unexpectedFinalProgram = null;
          state.currentProgramScene = forced;
          broadcastEvent('CurrentProgramSceneChanged', { sceneName: state.currentProgramScene });
          return reply(true, {});
        }
        const prev = state.currentProgramScene;
        state.currentProgramScene = state.currentPreviewScene;
        state.currentPreviewScene = prev;
        broadcastEvent('CurrentProgramSceneChanged', { sceneName: state.currentProgramScene });
        broadcastEvent('CurrentPreviewSceneChanged', { sceneName: state.currentPreviewScene });
        return reply(true, {});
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
        return reply(false, {}, 403, `FORBIDDEN_IN_10A_R4_LAB: ${requestType}`);
      default:
        return reply(false, {}, 204, `Unsupported request: ${requestType}`);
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
        let payloadLen = buffer[1] & 0x7f; let offset = 2;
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
    getState: snapshot,
    getRpcMark: () => rpcLog.length,
    getRpcSince: (mark) => rpcLog.slice(mark),
    getAllRpc: () => [...rpcLog],
    externalSetProgram: (sceneName) => {
      state.currentProgramScene = sceneName;
      broadcastEvent('CurrentProgramSceneChanged', { sceneName });
    },
    externalSetPreview: (sceneName) => {
      state.currentPreviewScene = sceneName;
      broadcastEvent('CurrentPreviewSceneChanged', { sceneName });
    },
    setUnexpectedFinalProgram: (sceneName) => { unexpectedFinalProgram = sceneName || null; },
    setDropOnTrigger: (flag) => { dropOnTrigger = Boolean(flag); },
    disconnectAll: (rejectNew = true) => {
      rejectConnections = rejectNew;
      for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
    },
    allowConnections: () => { rejectConnections = false; },
    resetFixture: ({ studioMode = true } = {}) => {
      state = createR4Fixture(enginePort);
      state.studioMode = studioMode;
      unexpectedFinalProgram = null;
      dropOnTrigger = false;
      rejectConnections = false;
      return snapshot();
    },
    close: () => {
      for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      server.close();
    },
  };
}
