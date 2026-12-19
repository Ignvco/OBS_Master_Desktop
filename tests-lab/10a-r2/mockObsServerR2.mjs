/**
 * OBS MASTER V5.0 — Fase 10A-R2 Loopback Simulated OBS WebSocket v5 Server
 *
 * Strictly bound to 127.0.0.1:0 (ephemeral loopback port).
 * Extends the R1 synthetic broadcast rig with R2 edge-case sources:
 * - Managed normal (101) & reused across scenes (301)
 * - Managed inside OBS group (201) + non-browser camera in group (202)
 * - Managed initially hidden (107) — must remain untouched with 0 redundant RPCs
 * - External third-party browser matching alias (103) — must be excluded
 * - Unrelated local path on same engine port (108) — must be excluded
 * - file:// local HTML browser source (109) — must be excluded
 * - Unknown ?overlay= query param on local engine port (110) — must be excluded
 * - Fault injection for GetInputSettings, GetGroupSceneItemList, SetSceneItemEnabled
 *
 * Never streams, never records, never opens outbound sockets, never logs secrets.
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

export function createR2ObsFixture(enginePort) {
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
    audioMuted: false,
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
        {
          sceneItemId: 107,
          sourceName: 'GFX_TICKER_OCULTO',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: false,
          sceneItemLocked: false,
          isGroup: false,
          role: 'managed_initially_hidden',
        },
        {
          sceneItemId: 108,
          sourceName: 'GFX_LOCAL_AJENO',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'unrelated_local_path',
        },
        {
          sceneItemId: 109,
          sourceName: 'GFX_ARCHIVO_LOCAL',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'file_url_browser',
        },
        {
          sceneItemId: 110,
          sourceName: 'GFX_OVERLAY_DESCONOCIDO',
          inputKind: 'browser_source',
          sourceType: 'OBS_SOURCE_TYPE_INPUT',
          sceneItemEnabled: true,
          sceneItemLocked: false,
          isGroup: false,
          role: 'unknown_overlay_param',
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
      GFX_TICKER_OCULTO: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/?overlay=ticker`, width: 1920, height: 120 },
      },
      GFX_CINTA: {
        inputKind: 'browser_source',
        inputSettings: { url: 'https://external-widget.invalid/third-party-ticker', width: 1920, height: 120 },
      },
      GFX_LOCAL_AJENO: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/other-app?overlay=lower-third`, width: 1920, height: 1080 },
      },
      GFX_ARCHIVO_LOCAL: {
        inputKind: 'browser_source',
        inputSettings: { url: 'file:///tmp/local-third-party-widget.html', width: 1920, height: 1080 },
      },
      GFX_OVERLAY_DESCONOCIDO: {
        inputKind: 'browser_source',
        inputSettings: { url: `${localOrigin}/?overlay=desconocido-no-registrado`, width: 1920, height: 1080 },
      },
    },
  };
}

export async function startMockObsServerR2(enginePort) {
  let state = createR2ObsFixture(enginePort);
  let failOnSetItem = null; // { sceneName, sceneItemId, comment }
  let failOnInputSettings = null; // sourceName string
  let failOnGroupList = null; // groupName string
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
      audioMuted: state.audioMuted,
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
          requestType,
          requestId,
          requestStatus: { result: ok, code, ...(comment ? { comment } : {}) },
          responseData,
        },
      })));
    };

    switch (requestType) {
      case 'GetVersion':
        return reply(true, {
          obsVersion: '32.2.0',
          obsWebSocketVersion: '5.7.4',
          rpcVersion: 1,
          platform: 'linux',
          platformDescription: 'Simulated OBS Studio 32.2.0 (10A-R2 Lab)',
        });
      case 'GetSceneCollectionList':
        return reply(true, {
          currentSceneCollectionName: 'SI TE DIJERA QUE',
          sceneCollections: ['SI TE DIJERA QUE'],
        });
      case 'GetProfileList':
        return reply(true, {
          currentProfileName: 'BROADCAST-01',
          profiles: ['BROADCAST-01'],
        });
      case 'GetVideoSettings':
        return reply(true, {
          fpsNumerator: 30,
          fpsDenominator: 1,
          baseWidth: 1920,
          baseHeight: 1080,
          outputWidth: 1920,
          outputHeight: 1080,
        });
      case 'GetSceneList':
        return reply(true, {
          currentProgramSceneName: state.currentProgramScene,
          currentPreviewSceneName: state.studioMode ? state.currentPreviewScene : null,
          scenes: Object.keys(state.scenes).map((sceneName, idx) => ({ sceneName, sceneIndex: idx })),
        });
      case 'GetSceneItemList': {
        const list = state.scenes[requestData.sceneName];
        if (!list) return reply(false, {}, 600, `Scene not found: ${requestData.sceneName}`);
        return reply(true, {
          sceneItems: list.map((it) => ({
            sceneItemId: it.sceneItemId,
            sourceName: it.sourceName,
            inputKind: it.inputKind,
            sourceType: it.sourceType,
            sceneItemEnabled: it.sceneItemEnabled,
            sceneItemLocked: it.sceneItemLocked,
            isGroup: it.isGroup,
          })),
        });
      }
      case 'GetGroupSceneItemList': {
        if (failOnGroupList && requestData.sceneName === failOnGroupList) {
          return reply(false, {}, 500, `Simulated GetGroupSceneItemList failure on ${failOnGroupList}`);
        }
        const list = state.groups[requestData.sceneName];
        if (!list) return reply(false, {}, 600, `Group not found: ${requestData.sceneName}`);
        return reply(true, {
          sceneItems: list.map((it) => ({
            sceneItemId: it.sceneItemId,
            sourceName: it.sourceName,
            inputKind: it.inputKind,
            sourceType: it.sourceType,
            sceneItemEnabled: it.sceneItemEnabled,
            sceneItemLocked: it.sceneItemLocked,
            isGroup: false,
          })),
        });
      }
      case 'GetInputSettings': {
        if (failOnInputSettings && requestData.inputName === failOnInputSettings) {
          return reply(false, {}, 500, `Simulated GetInputSettings failure for ${failOnInputSettings}`);
        }
        const entry = state.inputSettings[requestData.inputName];
        if (!entry) return reply(true, { inputKind: 'unknown', inputSettings: {} });
        return reply(true, {
          inputKind: entry.inputKind,
          inputSettings: { ...entry.inputSettings },
        });
      }
      case 'GetInputList':
        return reply(true, {
          inputs: [
            { inputName: 'AUDIO — LEXICON ALPHA', inputKind: 'pulse_input_capture' },
            ...Object.entries(state.inputSettings).map(([inputName, v]) => ({ inputName, inputKind: v.inputKind })),
          ],
        });
      case 'GetInputMute':
        return reply(true, { inputMuted: requestData.inputName === 'AUDIO — LEXICON ALPHA' ? state.audioMuted : false });
      case 'GetInputVolume':
        return reply(true, { inputVolumeMul: 1, inputVolumeDb: 0 });
      case 'GetStudioModeEnabled':
        return reply(true, { studioModeEnabled: state.studioMode });
      case 'SetStudioModeEnabled':
        state.studioMode = Boolean(requestData.studioModeEnabled);
        broadcastEvent('StudioModeStateChanged', { studioModeEnabled: state.studioMode });
        return reply(true, {});
      case 'GetStreamStatus':
        return reply(true, {
          outputActive: state.streamActive,
          outputReconnecting: false,
          outputTimecode: '00:00:00.000',
          outputDuration: 0,
          outputCongestion: 0,
          outputBytes: 0,
          outputSkippedFrames: 0,
          outputTotalFrames: 0,
        });
      case 'GetRecordStatus':
        return reply(true, {
          outputActive: state.recordingActive,
          outputPaused: false,
          outputTimecode: '00:00:00.000',
          outputDuration: 0,
          outputBytes: 0,
        });
      case 'GetVirtualCamStatus':
        return reply(true, { outputActive: state.virtualCamActive });
      case 'GetSceneTransitionList':
        return reply(true, {
          currentSceneTransitionName: state.currentTransitionName,
          currentSceneTransitionKind: 'fade_transition',
          transitions: state.transitions.map((transitionName) => ({ transitionName, transitionKind: 'fade_transition' })),
        });
      case 'GetStats':
        return reply(true, {
          cpuUsage: 7.4,
          memoryUsage: 470.5,
          availableDiskSpace: 180000,
          activeFps: 30,
          averageFrameRenderTime: 2.9,
          renderSkippedFrames: 0,
          renderTotalFrames: 900,
          outputSkippedFrames: 0,
          outputTotalFrames: 900,
          webSocketSessionIncomingMessages: rpcSeq,
          webSocketSessionOutgoingMessages: rpcSeq,
        });
      case 'SetSceneItemEnabled': {
        const { sceneName, sceneItemId, sceneItemEnabled } = requestData;
        if (failOnSetItem && failOnSetItem.sceneName === sceneName && failOnSetItem.sceneItemId === sceneItemId) {
          return reply(false, {}, 500, failOnSetItem.comment || 'Simulated SetSceneItemEnabled failure');
        }
        const container = state.scenes[sceneName] || state.groups[sceneName];
        if (!container) return reply(false, {}, 600, `Container not found: ${sceneName}`);
        const item = container.find((i) => i.sceneItemId === sceneItemId);
        if (!item) return reply(false, {}, 600, `Item ${sceneItemId} not found in ${sceneName}`);
        item.sceneItemEnabled = Boolean(sceneItemEnabled);
        broadcastEvent('SceneItemEnableStateChanged', {
          sceneName,
          sceneItemId,
          sceneItemEnabled: item.sceneItemEnabled,
        });
        return reply(true, {});
      }
      case 'SetCurrentProgramScene': {
        if (!state.scenes[requestData.sceneName]) return reply(false, {}, 600, 'Unknown scene');
        state.currentProgramScene = requestData.sceneName;
        broadcastEvent('CurrentProgramSceneChanged', { sceneName: state.currentProgramScene });
        return reply(true, {});
      }
      case 'SetCurrentPreviewScene': {
        if (!state.scenes[requestData.sceneName]) return reply(false, {}, 600, 'Unknown scene');
        state.currentPreviewScene = requestData.sceneName;
        broadcastEvent('CurrentPreviewSceneChanged', { sceneName: state.currentPreviewScene });
        return reply(true, {});
      }
      case 'TriggerStudioModeTransition': {
        if (!state.studioMode) return reply(false, {}, 501, 'Studio mode disabled');
        const prevProgram = state.currentProgramScene;
        state.currentProgramScene = state.currentPreviewScene;
        state.currentPreviewScene = prevProgram;
        broadcastEvent('CurrentProgramSceneChanged', { sceneName: state.currentProgramScene });
        broadcastEvent('CurrentPreviewSceneChanged', { sceneName: state.currentPreviewScene });
        return reply(true, {});
      }
      case 'SetCurrentSceneTransition': {
        state.currentTransitionName = requestData.transitionName || 'Fade';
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
        return reply(false, {}, 403, `FORBIDDEN_IN_10A_R2_LAB: ${requestType}`);
      default:
        return reply(false, {}, 204, `Unsupported request in lab mock: ${requestType}`);
    }
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end('Upgrade required');
  });

  server.on('upgrade', (req, socket) => {
    if (rejectConnections) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);

    socket.write(encodeWsText(JSON.stringify({
      op: 0,
      d: { obsWebSocketVersion: '5.7.4', rpcVersion: 1 },
    })));

    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0] & 0x0f;
        const masked = (buffer[1] & 0x80) !== 0;
        let payloadLen = buffer[1] & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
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

        if (opcode === 0x8) {
          sockets.delete(socket);
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(Buffer.from([0x8a, 0x00]));
          continue;
        }
        if (opcode === 0x1) {
          try {
            const msg = JSON.parse(payload.toString('utf8'));
            if (msg.op === 1) {
              socket.write(encodeWsText(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
            } else if (msg.op === 6 && msg.d) {
              handleRequest(socket, msg.d);
            }
          } catch { /* ignore */ }
        }
      }
    });

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  return {
    port,
    getState: snapshotSceneState,
    getRpcMark: () => rpcLog.length,
    getRpcSince: (mark) => rpcLog.slice(mark),
    getAllRpc: () => [...rpcLog],
    setFailOnSetItem: (cfg) => { failOnSetItem = cfg; },
    setFailOnInputSettings: (name) => { failOnInputSettings = name || null; },
    setFailOnGroupList: (name) => { failOnGroupList = name || null; },
    setAudioMuted: (muted) => { state.audioMuted = Boolean(muted); },
    setVirtualCam: (active) => {
      state.virtualCamActive = Boolean(active);
      broadcastEvent('VirtualcamStateChanged', { outputActive: state.virtualCamActive });
    },
    setStudioMode: (active) => {
      state.studioMode = Boolean(active);
      broadcastEvent('StudioModeStateChanged', { studioModeEnabled: state.studioMode });
    },
    disconnectAll: (rejectNew = true) => {
      rejectConnections = rejectNew;
      for (const s of [...sockets]) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
    },
    allowConnections: () => { rejectConnections = false; },
    resetFixture: ({ studioMode = false, virtualCamActive = false, audioMuted = false } = {}) => {
      state = createR2ObsFixture(enginePort);
      state.studioMode = studioMode;
      state.virtualCamActive = virtualCamActive;
      state.audioMuted = audioMuted;
      failOnSetItem = null;
      failOnInputSettings = null;
      failOnGroupList = null;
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
