/**
 * OBS MASTER V5.0 — Fase 10A-R1 Loopback Simulated OBS WebSocket v5 Server
 *
 * Strictly bound to 127.0.0.1:0 (ephemeral loopback port).
 * Holds a deterministic synthetic 2-scene broadcast rig with:
 * - Managed normal browser source (GFX_LOWER_THIRD)
 * - OBS Group (GRP_GRAFICAS) containing managed browser source (GFX_BANNER_FRASE) & non-browser camera
 * - External third-party browser source with a MATCHING alias (GFX_CINTA -> https://external-widget.invalid/ticker)
 * - Reused managed browser source (GFX_LOWER_THIRD) in second scene (ENTREVISTA_LAB)
 * - Background image source (FONDO_ESTUDIO)
 * - Simulated camera source (CAMARA_ESTUDIO) & audio input (AUDIO — LEXICON ALPHA)
 *
 * Never streams, never records, never opens outbound sockets.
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

export function createSyntheticObsFixture(enginePort) {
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
        {
          sceneItemId: 101,
          sourceName: 'GFX_LOWER_THIRD',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'managed_normal',
        },
        {
          sceneItemId: 102,
          sourceName: 'GRP_GRAFICAS',
          inputKind: null,
          sourceType: 'OBS_SOURCE_TYPE_SCENE',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: true,
          role: 'managed_group_container',
        },
        {
          sceneItemId: 103,
          sourceName: 'GFX_CINTA',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'external_browser_matching_alias',
        },
        {
          sceneItemId: 104,
          sourceName: 'FONDO_ESTUDIO',
          inputKind: 'image_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'background',
        },
        {
          sceneItemId: 105,
          sourceName: 'CAMARA_ESTUDIO',
          inputKind: 'video_capture_device',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'camera',
        },
        {
          sceneItemId: 106,
          sourceName: 'AUDIO — LEXICON ALPHA',
          inputKind: 'pulse_input_capture',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'audio',
        },
      ],
      ENTREVISTA_LAB: [
        {
          sceneItemId: 301,
          sourceName: 'GFX_LOWER_THIRD',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'managed_reused_in_second_scene',
        },
        {
          sceneItemId: 302,
          sourceName: 'CAMARA_ESTUDIO',
          inputKind: 'video_capture_device',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'camera_second_scene',
        },
        {
          sceneItemId: 303,
          sourceName: 'FONDO_ESTUDIO',
          inputKind: 'image_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'background_second_scene',
        },
      ],
    },
    groups: {
      GRP_GRAFICAS: [
        {
          sceneItemId: 201,
          sourceName: 'GFX_BANNER_FRASE',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'managed_in_group',
        },
        {
          sceneItemId: 202,
          sourceName: 'CAMARA_EN_GRUPO',
          inputKind: 'video_capture_device',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'camera_in_group',
        },
      ],
    },
    inputSettings: {
      GFX_LOWER_THIRD: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/?overlay=lower-third`, width: 1920, height: 1080 },
      },
      GFX_BANNER_FRASE: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/?overlay=banner`, width: 1920, height: 1080 },
      },
      GFX_CINTA: {
        inputKind: 'browser_source',
        inputSettings: { url: 'https://external-widget.invalid/third-party-ticker', width: 1920, height: 120 },
      },
    },
  };
}

export async function startMockObsServer(enginePort) {
  let state = createSyntheticObsFixture(enginePort);
  let failOnSetItem = null; // { sceneName, sceneItemId, comment }
  let rejectConnections = false;
  let rpcSeq = 0;
  const rpcLog = [];
  const sockets = new Set();

  function broadcastEvent(eventType, eventData) {
    const frame = encodeWsText(JSON.stringify({ op: 5, d: { eventType, eventData } }));
    for (const sock of sockets) {
      try { sock.write(frame); } catch { /* ignore closed */ }
    }
  }

  function snapshotSceneState() {
    const items = {};
    for (const [sceneName, list] of Object.entries(state.scenes)) {
      items[sceneName] = list.map((it) => ({
        sceneItemId: it.sceneItemId,
        sourceName: it.sourceName,
        inputKind: it.inputKind,
        isGroup: it.isGroup,
        role: it.role,
        enabled: it.sceneItemEnabled,
      }));
    }
    const groups = {};
    for (const [groupName, list] of Object.entries(state.groups)) {
      groups[groupName] = list.map((it) => ({
        sceneItemId: it.sceneItemId,
        sourceName: it.sourceName,
        inputKind: it.inputKind,
        role: it.role,
        enabled: it.sceneItemEnabled,
      }));
    }
    return {
      currentProgramScene: state.currentProgramScene,
      currentPreviewScene: state.currentPreviewScene,
      studioMode: state.studioMode,
      virtualCamActive: state.virtualCamActive,
      streamActive: state.streamActive,
      recordingActive: state.recordingActive,
      currentTransitionName: state.currentTransitionName,
      scenes: items,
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
        d: {
          requestId,
          requestType,
          requestStatus: { result: ok, code, ...(comment ? { comment } : {}) },
          responseData,
        },
      })));
    };

    switch (requestType) {
      case 'GetVersion':
        return reply(true, { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 });
      case 'GetVideoSettings':
        return reply(true, {
          baseWidth: 1920,
          baseHeight: 1080,
          outputWidth: 1920,
          outputHeight: 1080,
          fpsNumerator: 30,
          fpsDenominator: 1,
        });
      case 'GetSceneList':
        return reply(true, {
          currentProgramSceneName: state.currentProgramScene,
          currentPreviewSceneName: state.currentPreviewScene,
          scenes: Object.keys(state.scenes).map((sceneName) => ({ sceneName })),
        });
      case 'GetCurrentProgramScene':
        return reply(true, { currentProgramSceneName: state.currentProgramScene });
      case 'GetSceneItemList': {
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
        const info = state.inputSettings[requestData.inputName];
        if (!info) return reply(false, {}, 600, `Input not found: ${requestData.inputName}`);
        return reply(true, info);
      }
      case 'GetInputMute':
        return reply(true, { inputMuted: false });
      case 'GetInputVolume':
        return reply(true, { inputVolumeMul: 1, inputVolumeDb: 0 });
      case 'GetSceneTransitionList':
        return reply(true, {
          currentSceneTransitionName: state.currentTransitionName,
          transitions: state.transitions.map((transitionName) => ({ transitionName })),
        });
      case 'GetStudioModeEnabled':
        return reply(true, { studioModeEnabled: state.studioMode });
      case 'SetStudioModeEnabled': {
        state.studioMode = Boolean(requestData.studioModeEnabled);
        reply(true, {});
        broadcastEvent('StudioModeStateChanged', { studioModeEnabled: state.studioMode });
        return;
      }
      case 'SetCurrentPreviewScene': {
        const target = String(requestData.sceneName || '');
        if (!state.scenes[target]) return reply(false, {}, 600, `Unknown scene: ${target}`);
        state.currentPreviewScene = target;
        reply(true, {});
        broadcastEvent('CurrentPreviewSceneChanged', { sceneName: target });
        return;
      }
      case 'SetCurrentProgramScene': {
        const target = String(requestData.sceneName || '');
        if (!state.scenes[target]) return reply(false, {}, 600, `Unknown scene: ${target}`);
        state.currentProgramScene = target;
        reply(true, {});
        broadcastEvent('CurrentProgramSceneChanged', { sceneName: target });
        return;
      }
      case 'SetCurrentSceneTransition': {
        state.currentTransitionName = String(requestData.transitionName || state.currentTransitionName);
        return reply(true, {});
      }
      case 'TriggerStudioModeTransition': {
        if (!state.studioMode) return reply(false, {}, 500, 'Studio Mode is not active');
        const nextProgram = state.currentPreviewScene;
        const prevProgram = state.currentProgramScene;
        state.currentProgramScene = nextProgram;
        state.currentPreviewScene = prevProgram;
        reply(true, {});
        broadcastEvent('SceneTransitionStarted', { transitionName: state.currentTransitionName });
        broadcastEvent('CurrentProgramSceneChanged', { sceneName: state.currentProgramScene });
        broadcastEvent('CurrentPreviewSceneChanged', { sceneName: state.currentPreviewScene });
        broadcastEvent('SceneTransitionEnded', { transitionName: state.currentTransitionName });
        return;
      }
      case 'SetSceneItemEnabled': {
        const targetContainer = String(requestData.sceneName || '');
        const itemId = Number(requestData.sceneItemId);
        const nextEnabled = Boolean(requestData.sceneItemEnabled);
        if (
          failOnSetItem
          && failOnSetItem.sceneName === targetContainer
          && failOnSetItem.sceneItemId === itemId
        ) {
          return reply(false, {}, 500, failOnSetItem.comment || 'Simulated partial OBS failure on SetSceneItemEnabled');
        }
        const container = state.scenes[targetContainer] || state.groups[targetContainer];
        if (!container) return reply(false, {}, 600, `Container not found: ${targetContainer}`);
        const item = container.find((i) => i.sceneItemId === itemId);
        if (!item) return reply(false, {}, 600, `Item ${itemId} not found in ${targetContainer}`);
        item.sceneItemEnabled = nextEnabled;
        reply(true, {});
        broadcastEvent('SceneItemEnableStateChanged', {
          sceneName: targetContainer,
          sceneItemId: itemId,
          sceneItemEnabled: nextEnabled,
        });
        return;
      }
      case 'GetStreamStatus':
        return reply(true, {
          outputActive: state.streamActive,
          outputReconnecting: false,
          outputBytes: 0,
          outputDuration: 0,
          outputCongestion: 0,
          outputSkippedFrames: 0,
          outputTotalFrames: 0,
        });
      case 'GetRecordStatus':
        return reply(true, { outputActive: state.recordingActive });
      case 'GetVirtualCamStatus':
        return reply(true, { outputActive: state.virtualCamActive });
      case 'ToggleVirtualCam': {
        state.virtualCamActive = !state.virtualCamActive;
        reply(true, { outputActive: state.virtualCamActive });
        broadcastEvent('VirtualcamStateChanged', { outputActive: state.virtualCamActive });
        return;
      }
      case 'GetStats':
        return reply(true, {
          activeFps: 30,
          cpuUsage: 4.2,
          memoryUsage: 380,
          averageFrameRenderTime: 2.6,
          renderSkippedFrames: 0,
          renderTotalFrames: 300,
          outputSkippedFrames: 0,
          outputTotalFrames: 300,
        });
      case 'StartStream':
      case 'StopStream':
      case 'ToggleStream':
      case 'StartRecord':
      case 'StopRecord':
      case 'ToggleRecord':
        return reply(false, {}, 500, `FORBIDDEN IN 10A-R1 LAB: ${requestType}`);
      default:
        return reply(true, {});
    }
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    if (rejectConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));

    socket.write(encodeWsText(JSON.stringify({
      op: 0,
      d: { obsVersion: '32.2.0', obsWebSocketVersion: '5.7.4', rpcVersion: 1 },
    })));

    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 9) { socket.write(Buffer.from([0x8a, 0x00])); continue; }
        if (opcode !== 1) continue;

        const msg = JSON.parse(payload.toString('utf8'));
        if (msg.op === 1) {
          socket.write(encodeWsText(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
          continue;
        }
        if (msg.op === 6) {
          handleRequest(socket, msg.d);
        }
      }
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  return {
    port,
    getState: snapshotSceneState,
    resetFixture(opts = {}) {
      state = createSyntheticObsFixture(enginePort);
      if (opts.studioMode !== undefined) state.studioMode = Boolean(opts.studioMode);
      if (opts.virtualCamActive !== undefined) state.virtualCamActive = Boolean(opts.virtualCamActive);
      failOnSetItem = null;
      return snapshotSceneState();
    },
    setFailOnSetItem(rule) {
      failOnSetItem = rule;
    },
    setVirtualCam(active) {
      state.virtualCamActive = Boolean(active);
      broadcastEvent('VirtualcamStateChanged', { outputActive: state.virtualCamActive });
    },
    setStudioMode(active) {
      state.studioMode = Boolean(active);
      broadcastEvent('StudioModeStateChanged', { studioModeEnabled: state.studioMode });
    },
    disconnectAll(rejectNext = true) {
      rejectConnections = rejectNext;
      for (const s of [...sockets]) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
    },
    allowConnections() {
      rejectConnections = false;
    },
    getRpcMark() {
      return rpcLog.length;
    },
    getRpcSince(mark) {
      return rpcLog.slice(mark);
    },
    getAllRpc() {
      return [...rpcLog];
    },
    close() {
      this.disconnectAll(true);
      server.close();
    },
  };
}
