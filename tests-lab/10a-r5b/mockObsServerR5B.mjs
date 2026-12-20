/**
 * OBS MASTER V5.0 — Fase 10A-R5B Loopback OBS WebSocket v5 Simulator
 *
 * Supports deterministic InputSettingsChanged injection on the final GetSceneList read
 * for an input source that actually exists in the simulator's scenes (CAMARA_INVITADO_AJENA),
 * plus Emergency Graphics Clear verification (SetSceneItemEnabled) and strict blocking of
 * forbidden stream/record/virtual-cam/profile/audio RPCs.
 */
import http from 'node:http';
import crypto from 'node:crypto';

function encodeWsText(str) {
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

function createR5BFixture(enginePort) {
  const baseUrl = `http://127.0.0.1:${enginePort}`;
  return {
    studioMode: true,
    streamActive: false,
    recordingActive: false,
    virtualCamActive: false,
    currentProgramScene: 'PROGRAMA_LAB',
    currentPreviewScene: 'ENTREVISTA_LAB',
    currentTransitionName: 'Fade',
    currentTransitionDurationMs: 350,
    sceneCollectionName: 'SI TE DIJERA QUE',
    availableTransitions: ['Fade', 'Cut'],
    sceneUuids: {
      PROGRAMA_LAB: 'uuid-r5b-programa',
      ENTREVISTA_LAB: 'uuid-r5b-entrevista',
      ESCENA_EXTERNA: 'uuid-r5b-externa',
    },
    scenes: {
      PROGRAMA_LAB: [
        { sceneItemId: 101, sourceName: 'CAMARA_PRINCIPAL_AJENA', sourceType: 'OBS_SOURCE_TYPE_INPUT', inputKind: 'v4l2_input', sceneItemEnabled: true },
        { sceneItemId: 102, sourceName: 'LOWER_THIRD_STDQ', sourceType: 'OBS_SOURCE_TYPE_INPUT', inputKind: 'browser_source', sceneItemEnabled: true, browserUrl: `${baseUrl}/?overlay=lower-third` },
        { sceneItemId: 103, sourceName: 'MIC_STUDIO_AJENO', sourceType: 'OBS_SOURCE_TYPE_INPUT', inputKind: 'pulse_input_capture', sceneItemEnabled: true },
      ],
      ENTREVISTA_LAB: [
        { sceneItemId: 201, sourceName: 'CAMARA_INVITADO_AJENA', sourceType: 'OBS_SOURCE_TYPE_INPUT', inputKind: 'v4l2_input', sceneItemEnabled: true },
        { sceneItemId: 202, sourceName: 'BANNER_STDQ', sourceType: 'OBS_SOURCE_TYPE_INPUT', inputKind: 'browser_source', sceneItemEnabled: false, browserUrl: `${baseUrl}/?overlay=banner` },
      ],
      ESCENA_EXTERNA: [
        { sceneItemId: 301, sourceName: 'GRAFICA_AJENA_CANAL', sourceType: 'OBS_SOURCE_TYPE_INPUT', inputKind: 'browser_source', sceneItemEnabled: true, browserUrl: 'http://127.0.0.1:49999/external-overlay' },
      ],
    },
    stats: {
      activeFps: 30,
      cpuUsage: 7.1,
      memoryUsage: 425.0,
      averageFrameRenderTime: 3.0,
      renderSkippedFrames: 0,
      renderTotalFrames: 1200,
      outputSkippedFrames: 0,
      outputTotalFrames: 1200,
    },
  };
}

export async function startMockObsServerR5B(enginePort) {
  let state = createR5BFixture(enginePort);
  const sockets = new Set();
  const rpcLog = [];
  let rpcSeq = 0;
  let armedHook = null;
  let hookMatchCount = 0;

  function broadcastEvent(eventType, eventData) {
    const frame = encodeWsText(JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } }));
    for (const s of [...sockets]) {
      try {
        if (!s.destroyed) s.write(frame);
      } catch { /* ignore */ }
    }
  }

  function snapshot() {
    const sceneItems = {};
    for (const [sceneName, items] of Object.entries(state.scenes)) {
      sceneItems[sceneName] = items.map((i) => ({
        sceneItemId: i.sceneItemId,
        sourceName: i.sourceName,
        sceneItemEnabled: i.sceneItemEnabled,
      }));
    }
    return {
      studioMode: state.studioMode,
      currentProgramScene: state.currentProgramScene,
      currentPreviewScene: state.currentPreviewScene,
      currentTransitionName: state.currentTransitionName,
      currentTransitionDurationMs: state.currentTransitionDurationMs,
      sceneCollectionName: state.sceneCollectionName,
      availableTransitions: [...state.availableTransitions],
      streamActive: state.streamActive,
      recordingActive: state.recordingActive,
      virtualCamActive: state.virtualCamActive,
      sceneItems,
    };
  }

  function findInput(inputName) {
    for (const items of Object.values(state.scenes)) {
      const found = items.find((i) => i.sourceName === inputName);
      if (found) return found;
    }
    return null;
  }

  function computeResponse(requestType, requestData) {
    switch (requestType) {
      case 'GetVersion':
        return { ok: true, code: 100, data: { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1, platform: 'linux' } };
      case 'GetVideoSettings':
        return { ok: true, code: 100, data: { fpsNumerator: 30, fpsDenominator: 1, baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080 } };
      case 'GetStudioModeEnabled':
        return { ok: true, code: 100, data: { studioModeEnabled: state.studioMode } };
      case 'GetStreamStatus':
        return { ok: true, code: 100, data: { outputActive: state.streamActive, outputReconnecting: false, outputBytes: 0, outputDuration: 0, outputCongestion: 0 } };
      case 'GetRecordStatus':
        return { ok: true, code: 100, data: { outputActive: state.recordingActive } };
      case 'GetVirtualCamStatus':
        return { ok: true, code: 100, data: { outputActive: state.virtualCamActive } };
      case 'GetStats':
        return { ok: true, code: 100, data: { ...state.stats } };
      case 'GetSceneCollectionList':
        return { ok: true, code: 100, data: { currentSceneCollectionName: state.sceneCollectionName, sceneCollections: [state.sceneCollectionName] } };
      case 'GetSceneTransitionList':
        return {
          ok: true,
          code: 100,
          data: {
            currentSceneTransitionName: state.currentTransitionName,
            transitions: state.availableTransitions.map((transitionName) => ({ transitionName })),
          },
        };
      case 'GetCurrentSceneTransition':
        return {
          ok: true,
          code: 100,
          data: { transitionName: state.currentTransitionName, transitionDuration: state.currentTransitionDurationMs },
        };
      case 'GetSceneList':
        return {
          ok: true,
          code: 100,
          data: {
            currentProgramSceneName: state.currentProgramScene,
            currentProgramSceneUuid: state.sceneUuids[state.currentProgramScene],
            currentPreviewSceneName: state.currentPreviewScene,
            currentPreviewSceneUuid: state.sceneUuids[state.currentPreviewScene],
            scenes: Object.keys(state.scenes).map((sceneName, idx) => ({
              sceneName,
              sceneUuid: state.sceneUuids[sceneName],
              sceneIndex: idx,
            })),
          },
        };
      case 'GetCurrentProgramScene':
        return { ok: true, code: 100, data: { currentProgramSceneName: state.currentProgramScene, sceneName: state.currentProgramScene } };
      case 'GetSceneItemList': {
        const items = state.scenes[requestData.sceneName];
        if (!items) return { ok: false, code: 600, comment: `Unknown scene: ${requestData.sceneName}`, data: {} };
        return { ok: true, code: 100, data: { sceneItems: items.map((i) => ({ ...i })) } };
      }
      case 'GetInputSettings': {
        const found = findInput(requestData.inputName);
        if (found) {
          return {
            ok: true,
            code: 100,
            data: { inputKind: found.inputKind, inputSettings: found.browserUrl ? { url: found.browserUrl, is_local_file: false } : {} },
          };
        }
        return { ok: false, code: 600, comment: `Unknown input: ${requestData.inputName}`, data: {} };
      }
      case 'SetSceneItemEnabled': {
        const items = state.scenes[requestData.sceneName];
        const target = items?.find((i) => i.sceneItemId === requestData.sceneItemId);
        if (!target) return { ok: false, code: 600, comment: 'Unknown sceneItem', data: {} };
        target.sceneItemEnabled = Boolean(requestData.sceneItemEnabled);
        broadcastEvent('SceneItemEnableStateChanged', {
          sceneName: requestData.sceneName,
          sceneItemId: target.sceneItemId,
          sceneItemEnabled: target.sceneItemEnabled,
        });
        return { ok: true, code: 100, data: {} };
      }
      case 'SetCurrentSceneTransition':
        state.currentTransitionName = requestData.transitionName || 'Fade';
        broadcastEvent('CurrentSceneTransitionChanged', { transitionName: state.currentTransitionName });
        return { ok: true, code: 100, data: {} };
      case 'TriggerStudioModeTransition': {
        if (!state.studioMode) return { ok: false, code: 501, comment: 'Studio mode disabled', data: {} };
        const prev = state.currentProgramScene;
        state.currentProgramScene = state.currentPreviewScene;
        state.currentPreviewScene = prev;
        broadcastEvent('CurrentProgramSceneChanged', {
          sceneName: state.currentProgramScene,
          sceneUuid: state.sceneUuids[state.currentProgramScene],
        });
        broadcastEvent('CurrentPreviewSceneChanged', {
          sceneName: state.currentPreviewScene,
          sceneUuid: state.sceneUuids[state.currentPreviewScene],
        });
        return { ok: true, code: 100, data: {} };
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
        return { ok: false, code: 403, comment: `FORBIDDEN_IN_10A_R5B_LAB: ${requestType}`, data: {} };
      default:
        return { ok: false, code: 204, comment: `Unsupported request: ${requestType}`, data: {} };
    }
  }

  function handleRequest(socket, req) {
    const { requestId, requestType, requestData = {} } = req;
    const sendReply = (resp) => {
      rpcSeq += 1;
      rpcLog.push({
        seq: rpcSeq,
        ts: new Date().toISOString(),
        requestType,
        requestData,
        ok: resp.ok,
        code: resp.code,
        comment: resp.comment || null,
      });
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
    };

    if (armedHook && armedHook.onRpc === requestType) {
      hookMatchCount += 1;
      if (hookMatchCount === armedHook.matchCallIndex) {
        const hook = armedHook;
        armedHook = null;
        const preEventResp = computeResponse(requestType, requestData);
        setTimeout(() => {
          if (hook.injectEvent === 'input_settings_changed') {
            const targetName = hook.inputName || 'CAMARA_INVITADO_AJENA';
            if (!findInput(targetName)) {
              throw new Error(`Input ${targetName} does not exist in simulator scenes`);
            }
            broadcastEvent('InputSettingsChanged', {
              inputName: targetName,
              inputSettings: { device: '/dev/video-lab-updated' },
            });
          }
          sendReply(preEventResp);
        }, hook.delayMs);
        return;
      }
    }

    sendReply(computeResponse(requestType, requestData));
  }

  const server = http.createServer((_req, res) => { res.writeHead(426); res.end('Upgrade required'); });
  server.on('upgrade', (req, socket) => {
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
    getState: snapshot,
    getRpcMark: () => rpcLog.length,
    getRpcSince: (mark) => rpcLog.slice(mark),
    getAllRpc: () => [...rpcLog],
    hasInputInScenes: (name) => Boolean(findInput(name)),
    armHook: ({ onRpc = 'GetSceneList', matchCallIndex = 1, delayMs = 90, injectEvent = 'input_settings_changed', inputName = 'CAMARA_INVITADO_AJENA' }) => {
      armedHook = { onRpc, matchCallIndex, delayMs, injectEvent, inputName };
      hookMatchCount = 0;
    },
    resetFixture: () => {
      state = createR5BFixture(enginePort);
      armedHook = null;
      hookMatchCount = 0;
      return snapshot();
    },
    close: () => {
      for (const s of [...sockets]) { try { s.destroy(); } catch { /* ignore */ } }
      sockets.clear();
      server.close();
    },
  };
}
