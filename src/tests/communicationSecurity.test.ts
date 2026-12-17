import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import {
  OBS_WS_CLOSE_CODE,
  OBS_WS_OP,
  classifyCloseCode,
  parseStreamStatusV5,
  validateHelloPayload,
  validateIncomingObsFrame,
} from '../services/obsProtocol.ts';
import {
  OBSCredentialManager,
  OBS_CONFIG_STORAGE_KEY,
  type ElectronSecurityBridge,
} from '../services/obsCredentials.ts';
import {
  evaluateSourceVisibilityInProgram,
  reconcileOBSGraph,
} from '../services/obsStateReconciler.ts';
import { OBSWebSocketService } from '../services/obsWebSocket.ts';

const require = createRequire(import.meta.url);
const { createCredentialVault, VAULT_FILE } = require('../../desktop-app/credentialStore.cjs');
const engineClient = require('../../desktop-app/engineClient.cjs');
const { createGraphicsEngineHandler } = require('../../desktop-app/compiled/src/server/graphicsEngineCore.js');

class LabWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static instances: LabWebSocket[] = [];

  readyState = 0;
  url: string;
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: any }) => void) | null = null;
  autoReply: ((msg: any, ws: LabWebSocket) => void) | null = null;

  constructor(url: string) {
    this.url = url;
    LabWebSocket.instances.push(this);
  }
  send(raw: string) {
    const parsed = JSON.parse(raw);
    this.sent.push(parsed);
    this.autoReply?.(parsed, this);
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(obj: unknown) {
    this.onmessage?.({ data: typeof obj === 'string' ? obj : JSON.stringify(obj) });
  }
  close(code = 1000, reason = '') {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

function makeMemStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    storage: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
    },
  };
}

function attachStandardObsResponder(ws: LabWebSocket, overrides?: Partial<Record<string, (data: any) => any>>) {
  ws.autoReply = (msg) => {
    if (msg.op !== OBS_WS_OP.Request) return;
    const { requestId, requestType, requestData } = msg.d;
    let responseData: any = {};
    if (overrides?.[requestType]) {
      responseData = overrides[requestType]!(requestData);
    } else if (requestType === 'GetVersion') {
      responseData = { obsVersion: '32.2.0', obsWebSocketVersion: '5.6.0', rpcVersion: 1 };
    } else if (requestType === 'GetSceneList') {
      responseData = {
        currentProgramSceneName: 'MAIN',
        currentPreviewSceneName: 'PREVIEW',
        scenes: [{ sceneName: 'MAIN' }, { sceneName: 'PREVIEW' }, { sceneName: 'NESTED_GFX' }],
      };
    } else if (requestType === 'GetSceneItemList') {
      if (requestData.sceneName === 'MAIN') {
        responseData = {
          sceneItems: [
            { sourceName: 'GRP_LOWER', sceneItemId: 10, sceneItemEnabled: true, isGroup: true, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
            { sourceName: 'NESTED_GFX', sceneItemId: 11, sceneItemEnabled: true, isGroup: false, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
          ],
        };
      } else if (requestData.sceneName === 'NESTED_GFX') {
        responseData = {
          sceneItems: [
            { sourceName: 'GFX_NESTED_BUG', sceneItemId: 30, sceneItemEnabled: true, inputKind: 'browser_source' },
          ],
        };
      } else {
        responseData = {
          sceneItems: [
            { sourceName: 'GFX_BANNER_FRASE', sceneItemId: 40, sceneItemEnabled: false, inputKind: 'browser_source' },
          ],
        };
      }
    } else if (requestType === 'GetGroupSceneItemList') {
      responseData = {
        sceneItems: [
          { sourceName: 'GFX_BANNER_FRASE', sceneItemId: 20, sceneItemEnabled: true, inputKind: 'browser_source' },
        ],
      };
    } else if (requestType === 'GetInputSettings') {
      responseData = { inputSettings: { url: 'http://127.0.0.1:3000/?overlay=banner' } };
    } else if (requestType === 'GetSceneTransitionList') {
      responseData = { currentSceneTransitionName: 'Fade', transitions: [{ transitionName: 'Fade' }, { transitionName: 'Cut' }] };
    } else if (requestType === 'GetStudioModeEnabled') {
      responseData = { studioModeEnabled: true };
    } else if (requestType === 'GetStreamStatus') {
      // Official v5 GetStreamStatus (NO outputKbitsPerSec!)
      responseData = {
        outputActive: true,
        outputReconnecting: false,
        outputTimecode: '00:02:10.000',
        outputDuration: 130000,
        outputCongestion: 0.02,
        outputBytes: 97500000,
        outputSkippedFrames: 0,
        outputTotalFrames: 3900,
      };
    } else if (requestType === 'GetRecordStatus' || requestType === 'GetVirtualCamStatus') {
      responseData = { outputActive: false };
    } else if (requestType === 'GetStats') {
      responseData = { cpuUsage: 6.4, memoryUsage: 210, activeFps: 30, averageFrameRenderTime: 2.3 };
    }
    queueMicrotask(() => {
      ws.receive({
        op: OBS_WS_OP.RequestResponse,
        d: { requestId, requestType, requestStatus: { result: true, code: 100 }, responseData },
      });
    });
  };
}

test('04 protocol v5 contract: validates Hello, rejects oversized/malformed frames, classifies 4009/4010, and never invents outputKbitsPerSec', () => {
  assert.equal(validateIncomingObsFrame('not-json').ok, false);
  assert.equal(validateIncomingObsFrame('x'.repeat(4 * 1024 * 1024 + 10)).ok, false);
  assert.equal(validateHelloPayload({ obsWebSocketVersion: '5.6.0', rpcVersion: 2 }).ok, false);
  assert.equal(validateHelloPayload({ obsWebSocketVersion: '5.6.0', rpcVersion: 1 }).ok, true);

  const authClose = classifyCloseCode(OBS_WS_CLOSE_CODE.AuthenticationFailed, 'Authentication failed');
  assert.equal(authClose.targetState, 'AUTH_FAILED');
  assert.equal(authClose.shouldRetry, false);

  const rpcClose = classifyCloseCode(OBS_WS_CLOSE_CODE.UnsupportedRpcVersion, 'Unsupported RPC');
  assert.equal(rpcClose.targetState, 'INCOMPATIBLE');
  assert.equal(rpcClose.shouldRetry, false);

  const parsed = parseStreamStatusV5({
    outputActive: true,
    outputReconnecting: false,
    outputTimecode: '00:05:00.000',
    outputDuration: 300000,
    outputCongestion: 0.01,
    outputBytes: 225000000,
    outputSkippedFrames: 1,
    outputTotalFrames: 9000,
  });
  assert.ok(parsed);
  assert.equal(parsed.outputActive, true);
  assert.equal(parsed.outputBytes, 225000000);
  assert.equal(parsed.bitrateKbps, null); // Never fabricates outputKbitsPerSec
});

test('04 FSM, permanent auth/protocol errors, and bounded circuit breaker (F04-03, F04-05, F04-06)', async () => {
  const prevWS = (globalThis as any).WebSocket;
  const prevLS = (globalThis as any).localStorage;
  const { storage } = makeMemStorage();
  (globalThis as any).localStorage = storage;
  (globalThis as any).WebSocket = LabWebSocket;

  const client = new OBSWebSocketService({
    autoConnectOnInit: false,
    connectTimeoutMs: 500,
    authTimeoutMs: 500,
    reconnectBaseDelayMs: 50,
    reconnectMaxDelayMs: 200,
    circuitBreakerThreshold: 2,
    circuitCooldownMs: 5000,
    randomFn: () => 0.5,
  });

  try {
    // 1. 4009 AuthenticationFailed -> AUTH_FAILED, zero reconnect attempts
    const pAuth = client.connect({ autoConnect: true, password: 'BAD-PASSWORD' });
    await new Promise((r) => setTimeout(r, 5));
    const ws1 = LabWebSocket.instances.at(-1)!;
    ws1.open();
    ws1.close(4009, 'Authentication failed.');
    assert.equal(await pAuth, false);
    assert.equal(client.getConnectionState(), 'AUTH_FAILED');
    assert.equal(client.getDiagnostics().reconnectAttempts, 0);

    // 2. Incompatible Hello rpcVersion=2 -> INCOMPATIBLE, zero reconnect
    const pInc = client.connect({ autoConnect: true });
    const ws2 = LabWebSocket.instances.at(-1)!;
    ws2.open();
    ws2.receive({ op: 0, d: { obsWebSocketVersion: '6.0.0', rpcVersion: 2 } });
    assert.equal(await pInc, false);
    assert.equal(client.getConnectionState(), 'INCOMPATIBLE');

    // 3. Recoverable failures trip CIRCUIT_OPEN at threshold=2
    const p1 = client.connect({ autoConnect: true });
    const ws3 = LabWebSocket.instances.at(-1)!;
    ws3.open();
    ws3.close(1006, 'Connection dropped');
    await p1;
    assert.equal(client.getConnectionState(), 'RECONNECTING');

    // Wait for automatic retry #1, then drop again -> triggers CIRCUIT_OPEN
    await new Promise((r) => setTimeout(r, 120));
    const ws4 = LabWebSocket.instances.at(-1)!;
    assert.notEqual(ws4, ws3);
    ws4.open();
    ws4.close(1006, 'Still down');
    assert.equal(client.getConnectionState(), 'CIRCUIT_OPEN');
    assert.ok(client.getDiagnostics().circuitOpenUntil);
  } finally {
    client.disconnect();
    (globalThis as any).WebSocket = prevWS;
    (globalThis as any).localStorage = prevLS;
  }
});

test('04 generation isolation prevents stale sockets, stale async auth, and overlapping polling (F04-09..F04-14)', async () => {
  const prevWS = (globalThis as any).WebSocket;
  const prevLS = (globalThis as any).localStorage;
  const { storage } = makeMemStorage();
  (globalThis as any).localStorage = storage;
  (globalThis as any).WebSocket = LabWebSocket;

  // Custom credential manager with controllable async auth delay to reproduce F04-11 deterministically
  let releaseStaleAuth!: () => void;
  let authCall = 0;
  const slowCreds = new OBSCredentialManager();
  const origCompute = slowCreds.computeAuthResponse.bind(slowCreds);
  slowCreds.computeAuthResponse = async (challenge: string, salt: string) => {
    authCall += 1;
    if (authCall === 1) {
      await new Promise<void>((r) => { releaseStaleAuth = r; });
    }
    return origCompute(challenge, salt);
  };

  const client = new OBSWebSocketService({
    autoConnectOnInit: false,
    credentialManager: slowCreds,
    requestTimeoutMs: 500,
  });

  try {
    // Generation 1 starts authenticating (stalled on async hash)
    const p1 = client.connect({ autoConnect: false, password: 'OLD-SECRET' });
    await new Promise((r) => setTimeout(r, 5));
    const ws1 = LabWebSocket.instances.at(-1)!;
    ws1.open();
    ws1.receive({ op: 0, d: { obsWebSocketVersion: '5.6.0', rpcVersion: 1, authentication: { challenge: 'c1', salt: 's1' } } });
    await new Promise((r) => setTimeout(r, 15));

    // Generation 2 replaces generation 1 immediately
    const p2 = client.connect({ autoConnect: false, password: 'NEW-SECRET' });
    await new Promise((r) => setTimeout(r, 5));
    const ws2 = LabWebSocket.instances.at(-1)!;
    attachStandardObsResponder(ws2);
    ws2.open();

    // Release generation 1's stale async auth -> MUST NOT send Identify on ws2!
    releaseStaleAuth();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ws2.sent.some((m) => m.op === OBS_WS_OP.Identify), false, 'Stale async auth must NEVER send Identify onto replacement socket');

    // Now complete generation 2 handshake cleanly
    ws2.receive({ op: 0, d: { obsWebSocketVersion: '5.6.0', rpcVersion: 1, authentication: { challenge: 'c2', salt: 's2' } } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ws2.sent.some((m) => m.op === OBS_WS_OP.Identify), true);
    ws2.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    assert.equal(await p2, true);
    assert.equal(await p1, false);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(client.getConnectionState(), 'READY');

    // Stale socket #1 onclose / event MUST NOT corrupt generation #2
    ws1.onclose?.({ code: 1006, reason: 'stale close' });
    ws1.onmessage?.({ data: JSON.stringify({ op: 5, d: { eventType: 'CurrentProgramSceneChanged', eventData: { sceneName: 'STALE_SCENE' } } }) });
    assert.equal(client.getConnectionState(), 'READY');
    assert.equal(client.getStatus().currentProgramScene, 'MAIN');

    // Single-flight polling (F04-14): concurrent queryStats sends only 1 GetStats at a time
    ws2.autoReply = null; // hold responses
    const beforeStats = ws2.sent.filter((m) => m.op === 6 && m.d.requestType === 'GetStats').length;
    const q1 = client.queryStats();
    const q2 = client.queryStats();
    const afterStats = ws2.sent.filter((m) => m.op === 6 && m.d.requestType === 'GetStats').length;
    assert.equal(afterStats - beforeStats, 1, 'Single-flight guard must block overlapping GetStats calls');
    client.disconnect();
    await Promise.allSettled([q1, q2]);
  } finally {
    client.disconnect();
    (globalThis as any).WebSocket = prevWS;
    (globalThis as any).localStorage = prevLS;
  }
});

test('04 Electron safeStorage vault: encrypts on keyring, rejects Linux basic_text, computes auth without exposing password (F04-24, F04-25, F04-27)', async () => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'obs04-vault-mac-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'obs04-vault-basic-'));
  try {
    // 1. Secure OS keyring (macOS Keychain / Linux gnome_libsecret)
    const mockSafeStorageSecure = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async (pt: string) => Buffer.from(`ENC_V1:${Buffer.from(pt, 'utf8').toString('hex')}`, 'utf8'),
      decryptStringAsync: async (buf: Buffer) => {
        const s = buf.toString('utf8');
        return { result: Buffer.from(s.replace('ENC_V1:', ''), 'hex').toString('utf8'), shouldReEncrypt: false };
      },
    };
    const vaultSecure = createCredentialVault({ userDataDir: dir1, safeStorage: mockSafeStorageSecure, platform: 'linux' });
    const st = await vaultSecure.setPassword('SYNTHETIC-OBS-PASS-99');
    assert.equal(st.persistentAvailable, true);
    assert.equal(st.storageMode, 'os_keychain');
    assert.equal(st.backend, 'gnome_libsecret');

    // Vault file exists on disk with 0600 mode and ZERO plaintext
    const diskContent = fs.readFileSync(path.join(dir1, VAULT_FILE), 'utf8');
    assert.equal(diskContent.includes('SYNTHETIC-OBS-PASS-99'), false, 'Plaintext password must NEVER appear in vault file');
    const mode = fs.statSync(path.join(dir1, VAULT_FILE)).mode & 0o777;
    assert.equal(mode, 0o600);

    // Challenge-response matches official OBS WebSocket v5 spec
    const authRes = await vaultSecure.computeAuthResponse('chal-abc', 'salt-xyz');
    assert.equal(authRes.ok, true);
    const expectedSecret = crypto.createHash('sha256').update('SYNTHETIC-OBS-PASS-99salt-xyz').digest('base64');
    const expectedAuth = crypto.createHash('sha256').update(`${expectedSecret}chal-abc`).digest('base64');
    assert.equal(authRes.authResponse, expectedAuth);
    // Vault object NEVER exposes a getPassword or decrypt method
    assert.equal(typeof vaultSecure.getPassword, 'undefined');
    assert.equal(typeof vaultSecure.decrypt, 'undefined');

    // 2. Linux basic_text backend MUST BE REJECTED for disk persistence (F04-25)
    const mockBasicText = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'basic_text',
      encryptStringAsync: async (pt: string) => Buffer.from(pt, 'utf8'),
      decryptStringAsync: async (buf: Buffer) => ({ result: buf.toString('utf8'), shouldReEncrypt: false }),
    };
    const vaultBasic = createCredentialVault({ userDataDir: dir2, safeStorage: mockBasicText, platform: 'linux' });
    const stBasic = await vaultBasic.setPassword('SESSION-ONLY-SECRET');
    assert.equal(stBasic.persistentAvailable, false);
    assert.equal(stBasic.storageMode, 'session_memory');
    assert.equal(stBasic.backend, 'basic_text');
    assert.equal(fs.existsSync(path.join(dir2, VAULT_FILE)), false, 'basic_text must NEVER write credentials to disk');

    // Still computes valid in-memory challenge-response during current session
    const authMem = await vaultBasic.computeAuthResponse('c', 's');
    assert.equal(authMem.ok, true);

    // 3. Static IPC & preload boundary check (F04-27)
    const preloadSrc = fs.readFileSync(path.resolve('desktop-app/preload.cjs'), 'utf8');
    const mainSrc = fs.readFileSync(path.resolve('desktop-app/main.cjs'), 'utf8');
    assert.doesNotMatch(preloadSrc, /getPassword|decryptString|ipcRenderer\s*:/);
    assert.match(preloadSrc, /contextBridge\.exposeInMainWorld\('obsMasterSecurity'/);
    assert.match(mainSrc, /assertTrustedSender/);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('04 legacy credential migration: idempotent migration, rollback safety on interruption, zero plaintext residue (F04-26)', async () => {
  const prevLS = (globalThis as any).localStorage;
  const prevWin = (globalThis as any).window;
  try {
    // Case A: Interrupted migration MUST NOT delete legacy secret and MUST NOT leak password in error
    const { map: mapA, storage: storageA } = makeMemStorage({
      [OBS_CONFIG_STORAGE_KEY]: JSON.stringify({ host: '127.0.0.1', port: 4455, password: 'MIGRATE-SECRET-A', autoConnect: false }),
    });
    (globalThis as any).localStorage = storageA;
    const failingBridge: ElectronSecurityBridge = {
      getCredentialStatus: async () => ({ available: true, backend: 'keychain', persistentAvailable: true, storageMode: 'none', hasPassword: false }),
      setCredentialPassword: async () => { throw new Error('Keychain locked'); },
      clearCredentialPassword: async () => ({ available: true, backend: 'keychain', persistentAvailable: true, storageMode: 'none', hasPassword: false }),
      computeObsAuthResponse: async () => ({ ok: false, code: 'NO_PASSWORD' }),
    };
    (globalThis as any).window = { obsMasterSecurity: failingBridge };

    const mgrA = new OBSCredentialManager();
    const resA = await mgrA.migrateLegacyCredentials({ force: true });
    assert.equal(resA.migrated, false);
    assert.equal(resA.removedLegacySecret, false);
    assert.equal(String(resA.error || '').includes('MIGRATE-SECRET-A'), false);
    assert.equal(mapA.get(OBS_CONFIG_STORAGE_KEY)?.includes('MIGRATE-SECRET-A'), true, 'Interrupted migration must preserve origin until verified');

    // Case B: Successful migration verifies vault then strips plaintext from localStorage
    let storedSecret = '';
    const workingBridge: ElectronSecurityBridge = {
      getCredentialStatus: async () => ({
        available: true,
        backend: 'keychain',
        persistentAvailable: true,
        storageMode: storedSecret ? 'os_keychain' : 'none',
        hasPassword: Boolean(storedSecret),
      }),
      setCredentialPassword: async (pw) => {
        storedSecret = pw;
        return { available: true, backend: 'keychain', persistentAvailable: true, storageMode: 'os_keychain', hasPassword: true };
      },
      clearCredentialPassword: async () => {
        storedSecret = '';
        return { available: true, backend: 'keychain', persistentAvailable: true, storageMode: 'none', hasPassword: false };
      },
      computeObsAuthResponse: async () => ({ ok: true, authResponse: 'mock' }),
    };
    (globalThis as any).window = { obsMasterSecurity: workingBridge };

    const resB = await mgrA.migrateLegacyCredentials({ force: true });
    assert.equal(resB.migrated, true);
    assert.equal(resB.removedLegacySecret, true);
    assert.equal(resB.rotationRecommended, true);
    assert.equal(storedSecret, 'MIGRATE-SECRET-A');
    assert.equal(mapA.get(OBS_CONFIG_STORAGE_KEY)?.includes('MIGRATE-SECRET-A'), false, 'Plaintext password must be stripped after verified migration');
    assert.equal(JSON.parse(mapA.get(OBS_CONFIG_STORAGE_KEY)!).host, '127.0.0.1');

    // Idempotent second run
    const resC = await mgrA.migrateLegacyCredentials();
    assert.equal(resC.detectedLegacySecret, false);
  } finally {
    (globalThis as any).localStorage = prevLS;
    (globalThis as any).window = prevWin;
  }
});

test('04 recursive OBS state reconciler handles groups, nested scenes, cycles, incomplete graphs, and UNKNOWN states (F04-16..F04-23)', async () => {
  // Nested scene + group + disabled in non-Program scene
  const graph = await reconcileOBSGraph(
    {
      getVersion: async () => ({ obsVersion: '32.2.0' }),
      getSceneList: async () => ({
        currentProgramSceneName: 'MAIN',
        currentPreviewSceneName: 'PREVIEW',
        scenes: [{ sceneName: 'MAIN' }, { sceneName: 'PREVIEW' }, { sceneName: 'NESTED_A' }, { sceneName: 'CYCLE_B' }],
      }),
      getSceneItemList: async (sceneName) => {
        if (sceneName === 'MAIN') {
          return {
            sceneItems: [
              { sourceName: 'GRP_ON', sceneItemId: 1, sceneItemEnabled: true, isGroup: true, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
              { sourceName: 'GRP_OFF', sceneItemId: 2, sceneItemEnabled: false, isGroup: true, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
              { sourceName: 'NESTED_A', sceneItemId: 3, sceneItemEnabled: true, isGroup: false, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
            ],
          };
        }
        if (sceneName === 'NESTED_A') {
          return {
            sceneItems: [
              { sourceName: 'GFX_NESTED', sceneItemId: 4, sceneItemEnabled: true, inputKind: 'browser_source' },
              { sourceName: 'CYCLE_B', sceneItemId: 5, sceneItemEnabled: true, isGroup: false, sourceType: 'OBS_SOURCE_TYPE_SCENE' },
            ],
          };
        }
        if (sceneName === 'CYCLE_B') {
          // Cycle back to MAIN must terminate cleanly without infinite recursion
          return { sceneItems: [{ sourceName: 'MAIN', sceneItemId: 6, sceneItemEnabled: true, isGroup: false, sourceType: 'OBS_SOURCE_TYPE_SCENE' }] };
        }
        return {
          sceneItems: [
            // Disabled in PREVIEW, but enabled in MAIN via GRP_ON!
            { sourceName: 'GFX_IN_GROUP_ON', sceneItemId: 7, sceneItemEnabled: false, inputKind: 'browser_source' },
          ],
        };
      },
      getGroupSceneItemList: async (groupName) => {
        if (groupName === 'GRP_ON') {
          return { sceneItems: [{ sourceName: 'GFX_IN_GROUP_ON', sceneItemId: 101, sceneItemEnabled: true, inputKind: 'browser_source' }] };
        }
        return { sceneItems: [{ sourceName: 'GFX_IN_GROUP_OFF', sceneItemId: 102, sceneItemEnabled: true, inputKind: 'browser_source' }] };
      },
    },
    1,
    0,
  );

  assert.equal(graph.graphComplete, true);
  assert.equal(evaluateSourceVisibilityInProgram(graph, 'GFX_IN_GROUP_ON'), 'CONFIRMED_VISIBLE');
  assert.equal(evaluateSourceVisibilityInProgram(graph, 'GFX_IN_GROUP_OFF'), 'CONFIRMED_NOT_VISIBLE');
  assert.equal(evaluateSourceVisibilityInProgram(graph, 'GFX_NESTED'), 'CONFIRMED_VISIBLE');
  assert.equal(evaluateSourceVisibilityInProgram(graph, 'NON_EXISTENT'), 'CONFIRMED_NOT_VISIBLE');

  // Transition in progress -> UNKNOWN (F04-21)
  assert.equal(evaluateSourceVisibilityInProgram({ ...graph, transitionInProgress: true }, 'GFX_IN_GROUP_ON'), 'UNKNOWN');
  // Stale freshness -> UNKNOWN (F04-23)
  assert.equal(evaluateSourceVisibilityInProgram(graph, 'GFX_IN_GROUP_ON', { maxFreshnessMs: 100, nowMs: (graph.syncedAt ?? 0) + 500 }), 'UNKNOWN');
  // Incomplete group fetch -> UNKNOWN
  assert.equal(evaluateSourceVisibilityInProgram({ ...graph, graphComplete: false }, 'GFX_IN_GROUP_OFF'), 'UNKNOWN');
});

test('04 safe command dispatch: OUTCOME_UNKNOWN blocks duplicate after disconnect, zero replay on reconnect, request flood cap (F04-29, F04-30, F04-32)', async () => {
  const prevWS = (globalThis as any).WebSocket;
  const prevLS = (globalThis as any).localStorage;
  const { storage } = makeMemStorage();
  (globalThis as any).localStorage = storage;
  (globalThis as any).WebSocket = LabWebSocket;

  const client = new OBSWebSocketService({
    autoConnectOnInit: false,
    maxPendingRequests: 3,
    requestTimeoutMs: 500,
  });

  try {
    // Connect & sync to READY
    const pConn = client.connect({ autoConnect: false });
    const ws1 = LabWebSocket.instances.at(-1)!;
    attachStandardObsResponder(ws1);
    ws1.open();
    ws1.receive({ op: 0, d: { obsWebSocketVersion: '5.6.0', rpcVersion: 1 } });
    ws1.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    assert.equal(await pConn, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(client.getConnectionState(), 'READY');
    assert.equal(client.getStatus().bitrateKnown, false);
    assert.equal(client.getStatus().streamBytes, 97500000);

    // F04-29: Disconnect after sending StartStream -> OUTCOME_UNKNOWN
    ws1.autoReply = null; // server never replies before dropping
    const startResPromise = client.startStream();
    ws1.close(1006, 'Dropped right after StartStream');
    const startRes = await startResPromise;
    assert.equal(startRes.outcome, 'OUTCOME_UNKNOWN');
    assert.equal(client.getDiagnostics().lastCommandOutcome?.outcome, 'OUTCOME_UNKNOWN');

    // F04-30: Reconnect MUST NOT automatically replay StartStream!
    const pConn2 = client.connect({ autoConnect: false });
    const ws2 = LabWebSocket.instances.at(-1)!;
    attachStandardObsResponder(ws2);
    ws2.open();
    ws2.receive({ op: 0, d: { obsWebSocketVersion: '5.6.0', rpcVersion: 1 } });
    ws2.receive({ op: 2, d: { negotiatedRpcVersion: 1 } });
    assert.equal(await pConn2, true);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(ws2.sent.some((m) => m.op === 6 && m.d.requestType === 'StartStream'), false, 'Reconnect must NEVER replay old sensitive commands');

    // F04-32: Max pending request backpressure cap (3)
    ws2.autoReply = null;
    const inflight = [
      client.sendRequest('GetStats'),
      client.sendRequest('GetStats'),
      client.sendRequest('GetStats'),
    ];
    await assert.rejects(client.sendRequest('GetStats'), /Límite de solicitudes OBS simultáneas/);
    client.disconnect();
    await Promise.allSettled(inflight);
  } finally {
    client.disconnect();
    (globalThis as any).WebSocket = prevWS;
    (globalThis as any).localStorage = prevLS;
  }
});

test('04 Graphics Engine HMAC identity proof rejects spoofed server, blocks cross-origin HTTP mutation, and sanitizes diagnostics (F04-28, F04-31)', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs04-hmac-'));
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(dataDir, '.engine-control.token'), token, { mode: 0o600 });
  const dataDirHash = crypto.createHash('sha256').update(path.resolve(dataDir), 'utf8').digest('hex');

  // 1. Spoofed server mimicking public service/protocolVersion/dataDirHash WITHOUT owning the 0600 token
  const spoofServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: 'graphics-engine',
      protocolVersion: 1,
      dataDirHash,
      status: 'READY',
      identityProof: '0'.repeat(64), // forged proof
    }));
  });
  await new Promise<void>((r) => spoofServer.listen(0, '127.0.0.1', r));
  const spoofPort = (spoofServer.address() as any).port;

  // 2. Legitimate Graphics Engine handler with matching control token
  const legitHandler = createGraphicsEngineHandler({
    staticDir: path.resolve('dist'),
    getHealth: () => ({
      ok: true,
      service: 'graphics-engine',
      protocolVersion: 1,
      dataDirHash,
      status: 'READY',
      readiness: true,
    }),
    getState: () => 'READY',
    controlToken: token,
  });
  const legitServer = http.createServer(legitHandler);
  await new Promise<void>((r) => legitServer.listen(0, '127.0.0.1', r));
  const legitPort = (legitServer.address() as any).port;

  try {
    // Spoofed server MUST be rejected as FOREIGN_PORT_CONFLICT
    const spoofProbe = await engineClient.probeEngine({ port: spoofPort, expectedDataDirHash: dataDirHash, dataDir });
    assert.equal(spoofProbe.state, 'FOREIGN_PORT_CONFLICT');

    // Legitimate server passes cryptographic HMAC identity proof
    const legitProbe = await engineClient.probeEngine({ port: legitPort, expectedDataDirHash: dataDirHash, dataDir });
    assert.equal(legitProbe.state, 'VERIFIED');

    // F04-28: Cross-origin HTTP mutation blocked with 403
    const csrfRes = await fetch(`http://127.0.0.1:${legitPort}/api/station/state`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://malicious.example',
      },
      body: JSON.stringify({}),
    });
    assert.equal(csrfRes.status, 403);

    // Diagnostics never leak secrets
    const prevLS = (globalThis as any).localStorage;
    const { storage } = makeMemStorage();
    (globalThis as any).localStorage = storage;
    const svc = new OBSWebSocketService({ autoConnectOnInit: false });
    svc.updateConfig({ password: 'TOP-SECRET-DO-NOT-LOG' });
    const diagJson = JSON.stringify(svc.getDiagnostics());
    const logsJson = JSON.stringify(svc.getLogs());
    assert.equal(diagJson.includes('TOP-SECRET-DO-NOT-LOG'), false);
    assert.equal(logsJson.includes('TOP-SECRET-DO-NOT-LOG'), false);
    svc.disconnect();
    (globalThis as any).localStorage = prevLS;
  } finally {
    await new Promise<void>((r) => spoofServer.close(() => r()));
    await new Promise<void>((r) => legitServer.close(() => r()));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
