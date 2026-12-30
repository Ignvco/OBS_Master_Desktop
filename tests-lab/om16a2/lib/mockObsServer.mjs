/**
 * OBS MASTER V10 — OM-16A.3 Minimal Loopback OBS WebSocket v5 Double.
 * Bound strictly to `127.0.0.1:0` (ephemeral loopback — NEVER default port 4455).
 * Records all RPCs (separating read/stats polling from write/mutation commands),
 * connections, and Identify handshakes with zero outbound network traffic and
 * zero stream/record side effects.
 */
import crypto from 'node:crypto';
import http from 'node:http';

export const WRITE_RPC_TYPES = new Set([
  'SetCurrentProgramScene',
  'SetCurrentPreviewScene',
  'TriggerStudioModeTransition',
  'SetCurrentSceneTransition',
  'SetSceneItemEnabled',
  'SetInputSettings',
  'CreateInput',
  'StartStream',
  'StopStream',
  'StartRecord',
  'StopRecord',
  'StartVirtualCam',
  'StopVirtualCam',
  'SetStudioModeEnabled',
  'SetInputMute',
  'SetInputVolume',
]);

function encodeWsFrame(text) {
  const payload = Buffer.from(text, 'utf8');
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

function decodeWsFrames(buffer) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;
    if (payloadLen === 126) {
      if (pos + 2 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (pos + 8 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(pos));
      pos += 8;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + payloadLen > buffer.length) break;
    const mask = masked ? buffer.subarray(pos, pos + 4) : null;
    pos += maskLen;
    const payload = Buffer.from(buffer.subarray(pos, pos + payloadLen));
    if (mask) {
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    }
    offset = pos + payloadLen;
    if (opcode === 0x08) {
      messages.push({ type: 'close' });
    } else if (opcode === 0x01) {
      messages.push({ type: 'text', data: payload.toString('utf8') });
    }
  }
  return { messages, remaining: buffer.subarray(offset) };
}

export async function connectLoopbackObsWs(port, timeoutMs = 5000) {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let reqCounter = 0;
    const pending = new Map();
    const events = [];
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`Mock OBS WS handshake timeout on 127.0.0.1:${port}`));
    }, timeoutMs);

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.op === 0) {
          ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1 } }));
        } else if (msg.op === 2) {
          clearTimeout(timer);
          resolve({
            request(requestType, requestData = {}) {
              const requestId = `om16a3-${++reqCounter}`;
              return new Promise((resReq, rejReq) => {
                const t = setTimeout(() => {
                  pending.delete(requestId);
                  rejReq(new Error(`OBS WS RPC timeout: ${requestType}`));
                }, 3000);
                pending.set(requestId, { resReq, t });
                ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
              });
            },
            getEvents: () => [...events],
            close() {
              try { ws.close(); } catch { /* ignore */ }
            },
          });
        } else if (msg.op === 5 && msg.d) {
          events.push(msg.d);
        } else if (msg.op === 7 && msg.d?.requestId) {
          const entry = pending.get(msg.d.requestId);
          if (entry) {
            clearTimeout(entry.t);
            pending.delete(msg.d.requestId);
            entry.resReq(msg.d.responseData);
          }
        }
      } catch { /* ignore */ }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error('Mock OBS WS error'));
    };
  });
}

export async function startMockObsServer(enginePort) {
  const origin = `http://127.0.0.1:${enginePort}`;
  const state = {
    currentProgramScene: 'PROGRAMA_LAB',
    currentPreviewScene: 'ENTREVISTA_LAB',
    studioMode: true,
    streamActive: false,
    recordingActive: false,
    virtualCamActive: false,
    currentTransitionName: 'Fade',
    scenes: {
      PROGRAMA_LAB: [
        { sceneItemId: 101, sourceName: 'GFX_LOWER_THIRD', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: false, sceneItemLocked: false, isGroup: false },
        { sceneItemId: 102, sourceName: 'GFX_BANNER', inputKind: 'browser_source', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: false, sceneItemLocked: false, isGroup: false },
        { sceneItemId: 103, sourceName: 'CAMARA_LAB', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
      ],
      ENTREVISTA_LAB: [
        { sceneItemId: 201, sourceName: 'CAMARA_LAB', inputKind: 'video_capture_device', sourceType: 'OBS_SOURCE_TYPE_INPUT', sceneItemEnabled: true, sceneItemLocked: false, isGroup: false },
      ],
    },
    inputSettings: {
      GFX_LOWER_THIRD: { url: `${origin}/?overlay=lower-third`, width: 1920, height: 1080 },
      GFX_BANNER: { url: `${origin}/?overlay=banner`, width: 1920, height: 1080 },
    },
  };

  const rpcs = [];
  const sockets = new Set();
  let connectionsAccepted = 0;
  let identifyHandshakes = 0;

  function broadcastEvent(eventType, eventData) {
    const frame = encodeWsFrame(JSON.stringify({ op: 5, d: { eventType, eventIntent: 1, eventData } }));
    for (const s of sockets) {
      try { s.write(frame); } catch { /* ignore */ }
    }
  }

  function handleRequest(requestType, requestData = {}) {
    rpcs.push({
      atMs: Date.now(),
      requestType,
      isWrite: WRITE_RPC_TYPES.has(requestType),
      requestData,
    });
    switch (requestType) {
      case 'GetVersion':
        return { obsVersion: '32.0.0-lab', obsWebSocketVersion: '5.5.0', rpcVersion: 1, availableRequests: [] };
      case 'GetSceneList':
        return {
          currentProgramSceneName: state.currentProgramScene,
          currentPreviewSceneName: state.studioMode ? state.currentPreviewScene : null,
          scenes: Object.keys(state.scenes).map((sceneName, i) => ({ sceneName, sceneIndex: i, sceneUuid: `uuid-${sceneName}` })),
        };
      case 'GetCurrentProgramScene':
        return { currentProgramSceneName: state.currentProgramScene, sceneName: state.currentProgramScene };
      case 'GetCurrentPreviewScene':
        return { currentPreviewSceneName: state.currentPreviewScene, sceneName: state.currentPreviewScene };
      case 'GetStudioModeEnabled':
        return { studioModeEnabled: state.studioMode };
      case 'GetSceneTransitionList':
        return {
          currentSceneTransitionName: state.currentTransitionName,
          currentSceneTransitionDuration: 300,
          transitions: [{ transitionName: 'Fade' }, { transitionName: 'Cut' }],
        };
      case 'GetSceneItemList':
        return { sceneItems: state.scenes[requestData.sceneName] ?? [] };
      case 'GetGroupSceneItemList':
        return { sceneItems: [] };
      case 'GetInputSettings':
        return {
          inputKind: 'browser_source',
          inputSettings: state.inputSettings[requestData.inputName] ?? { url: '' },
        };
      case 'SetInputSettings': {
        const prev = state.inputSettings[requestData.inputName] ?? {};
        state.inputSettings[requestData.inputName] = { ...prev, ...(requestData.inputSettings ?? {}) };
        return {};
      }
      case 'GetStats':
        return {
          cpuUsage: 4.2,
          memoryUsage: 180.5,
          availableDiskSpace: 100000,
          activeFps: 30.0,
          averageFrameRenderTime: 2.1,
          renderSkippedFrames: 0,
          renderTotalFrames: 1000,
          outputSkippedFrames: 0,
          outputTotalFrames: 1000,
        };
      case 'GetVideoSettings':
        return { baseWidth: 1920, baseHeight: 1080, outputWidth: 1920, outputHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 };
      case 'GetStreamStatus':
        return { outputActive: state.streamActive, outputReconnecting: false, outputBytes: 0, outputDuration: 0, outputCongestion: 0, outputSkippedFrames: 0, outputTotalFrames: 0 };
      case 'GetRecordStatus':
        return { outputActive: state.recordingActive, outputPaused: false, outputBytes: 0, outputDuration: 0 };
      case 'GetVirtualCamStatus':
        return { outputActive: state.virtualCamActive };
      case 'GetInputList':
        return { inputs: Object.keys(state.inputSettings).map((inputName) => ({ inputName, inputKind: 'browser_source' })) };
      case 'SetSceneItemEnabled': {
        const list = state.scenes[requestData.sceneName] ?? [];
        const item = list.find((it) => it.sceneItemId === requestData.sceneItemId);
        if (item) {
          item.sceneItemEnabled = Boolean(requestData.sceneItemEnabled);
          broadcastEvent('SceneItemEnableStateChanged', {
            sceneName: requestData.sceneName,
            sceneItemId: requestData.sceneItemId,
            sceneItemEnabled: item.sceneItemEnabled,
          });
        }
        return {};
      }
      case 'SetCurrentPreviewScene':
        state.currentPreviewScene = requestData.sceneName;
        return {};
      case 'SetCurrentProgramScene':
        state.currentProgramScene = requestData.sceneName;
        broadcastEvent('CurrentProgramSceneChanged', { sceneName: requestData.sceneName });
        return {};
      case 'SetStudioModeEnabled':
        state.studioMode = Boolean(requestData.studioModeEnabled);
        return {};
      default:
        return {};
    }
  }

  const server = http.createServer((_req, res) => {
    res.writeHead(426);
    res.end('WebSocket required');
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);
    connectionsAccepted += 1;
    socket.write(encodeWsFrame(JSON.stringify({
      op: 0,
      d: { obsWebSocketVersion: '5.5.0', rpcVersion: 1 },
    })));

    let acc = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      acc = Buffer.concat([acc, chunk]);
      const { messages, remaining } = decodeWsFrames(acc);
      acc = remaining;
      for (const msg of messages) {
        if (msg.type === 'close') {
          socket.end();
          continue;
        }
        try {
          const frame = JSON.parse(msg.data);
          if (frame.op === 1) {
            identifyHandshakes += 1;
            socket.write(encodeWsFrame(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } })));
          } else if (frame.op === 6) {
            const { requestType, requestId, requestData } = frame.d;
            const responseData = handleRequest(requestType, requestData);
            socket.write(encodeWsFrame(JSON.stringify({
              op: 7,
              d: {
                requestType,
                requestId,
                requestStatus: { result: true, code: 100 },
                responseData,
              },
            })));
          }
        } catch {
          /* ignore malformed frames */
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  return {
    port,
    getStats: () => ({
      port,
      connectionsAccepted,
      identifyHandshakes,
      activeSockets: sockets.size,
      totalRpcs: rpcs.length,
      writeRpcs: rpcs.filter((c) => c.isWrite).length,
      readRpcs: rpcs.filter((c) => !c.isWrite).length,
    }),
    getRpcMark: () => rpcs.length,
    getRpcsSince: (mark) => rpcs.slice(mark),
    getWriteRpcsSince: (mark) => rpcs.slice(mark).filter((c) => c.isWrite),
    getReadRpcsSince: (mark) => rpcs.slice(mark).filter((c) => !c.isWrite),
    getAllRpcs: () => [...rpcs],
    getState: () => structuredClone(state),
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      sockets.clear();
      await new Promise((r) => server.close(r));
    },
  };
}
