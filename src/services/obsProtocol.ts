/**
 * Official OBS WebSocket v5 protocol contract definitions & validators.
 * Reference: obsproject/obs-websocket docs/generated/protocol.md (Protocol v5 / RPC v1, OBS Studio 32.2.0).
 */

export const OBS_WS_PROTOCOL_SPEC_REF = 'obsproject/obs-websocket protocol v5 (rpcVersion 1, compatible OBS Studio 32.2.0)';

export const OBS_WS_SUPPORTED_RPC_VERSION = 1;
export const OBS_WS_MAX_MESSAGE_BYTES = 4 * 1024 * 1024; // 4 MiB anti-flood cap

export const OBS_WS_OP = {
  Hello: 0,
  Identify: 1,
  Identified: 2,
  Reidentify: 3,
  Event: 5,
  Request: 6,
  RequestResponse: 7,
  RequestBatch: 8,
  RequestBatchResponse: 9,
} as const;

/**
 * Official OBS WebSocket v5 WebSocketCloseCode enum.
 */
export const OBS_WS_CLOSE_CODE = {
  DontClose: 0,
  UnknownReason: 4000,
  MessageDecodeError: 4002,
  MissingDataField: 4003,
  InvalidDataFieldType: 4004,
  InvalidDataFieldValue: 4005,
  UnknownOpCode: 4006,
  NotIdentified: 4007,
  AlreadyIdentified: 4008,
  AuthenticationFailed: 4009,
  UnsupportedRpcVersion: 4010,
  SessionInvalidated: 4011,
  UnsupportedFeature: 4012,
} as const;

/**
 * Official OBS WebSocket v5 EventSubscription bitmask (non-high-volume categories only).
 */
export const OBS_WS_EVENT_SUBSCRIPTION = {
  None: 0,
  General: 1 << 0,      // 1: ExitStarted, VendorEvent
  Config: 1 << 1,       // 2: CurrentSceneCollectionChanged, CurrentProfileChanged
  Scenes: 1 << 2,       // 4: SceneListChanged, CurrentProgramSceneChanged, CurrentPreviewSceneChanged, SceneNameChanged
  Inputs: 1 << 3,       // 8: InputSettingsChanged, InputNameChanged, InputRemoved
  Transitions: 1 << 4,  // 16: CurrentSceneTransitionChanged, SceneTransitionListChanged, SceneTransitionStarted, SceneTransitionEnded
  Filters: 1 << 5,      // 32
  Outputs: 1 << 6,      // 64: StreamStateChanged, RecordStateChanged, VirtualcamStateChanged
  SceneItems: 1 << 7,   // 128: SceneItemCreated, SceneItemRemoved, SceneItemListReindexed, SceneItemEnableStateChanged
  MediaInputs: 1 << 8,  // 256
  Vendors: 1 << 9,      // 512
  Ui: 1 << 10,          // 1024: StudioModeStateChanged
} as const;

/** Minimal operational subscription bitmask — excludes High-Volume events (InputVolumeMeters, SceneItemTransformChanged). */
export const OBS_WS_OPERATIONAL_SUBSCRIPTIONS =
  OBS_WS_EVENT_SUBSCRIPTION.General
  | OBS_WS_EVENT_SUBSCRIPTION.Config
  | OBS_WS_EVENT_SUBSCRIPTION.Scenes
  | OBS_WS_EVENT_SUBSCRIPTION.Inputs
  | OBS_WS_EVENT_SUBSCRIPTION.Transitions
  | OBS_WS_EVENT_SUBSCRIPTION.Outputs
  | OBS_WS_EVENT_SUBSCRIPTION.SceneItems
  | OBS_WS_EVENT_SUBSCRIPTION.Ui;

export type OBSConnectionState =
  | 'DISCONNECTED'
  | 'CONNECTING'
  | 'AUTHENTICATING'
  | 'IDENTIFIED'
  | 'SYNCHRONIZING'
  | 'READY'
  | 'DEGRADED'
  | 'RECONNECTING'
  | 'AUTH_FAILED'
  | 'INCOMPATIBLE'
  | 'CIRCUIT_OPEN'
  | 'STOPPING';

export type OBSCommandOutcome =
  | 'COMMAND_SENT'
  | 'COMMAND_ACKNOWLEDGED'
  | 'STATE_CONFIRMED'
  | 'COMMAND_REJECTED'
  | 'OUTCOME_UNKNOWN';

export interface OBSHelloPayload {
  obsWebSocketVersion: string;
  rpcVersion: number;
  authentication?: {
    challenge: string;
    salt: string;
  };
}

export interface OBSIdentifiedPayload {
  negotiatedRpcVersion: number;
}

export interface OBSStreamStatusV5 {
  outputActive: boolean;
  outputReconnecting: boolean;
  outputTimecode: string | null;
  outputDurationMs: number | null;
  outputCongestion: number | null;
  outputBytes: number | null;
  outputSkippedFrames: number | null;
  outputTotalFrames: number | null;
  /**
   * OBS WebSocket v5 GetStreamStatus does NOT define `outputKbitsPerSec`.
   * Always null unless computed explicitly from delta bytes in Phase 05 telemetry.
   */
  bitrateKbps: number | null;
}

export interface OBSCloseClassification {
  category: 'auth_failed' | 'incompatible' | 'protocol_error' | 'recoverable';
  targetState: OBSConnectionState;
  shouldRetry: boolean;
  errorCode: string;
  message: string;
}

export function classifyCloseCode(code: number, reason?: string): OBSCloseClassification {
  const detail = reason ? ` (${reason})` : '';
  if (code === OBS_WS_CLOSE_CODE.AuthenticationFailed) {
    return {
      category: 'auth_failed',
      targetState: 'AUTH_FAILED',
      shouldRetry: false,
      errorCode: 'OBS_AUTH_FAILED',
      message: `Autenticación rechazada por OBS (código 4009)${detail}. Verifica la contraseña configurada.`,
    };
  }
  if (code === OBS_WS_CLOSE_CODE.UnsupportedRpcVersion || code === OBS_WS_CLOSE_CODE.UnsupportedFeature) {
    return {
      category: 'incompatible',
      targetState: 'INCOMPATIBLE',
      shouldRetry: false,
      errorCode: 'OBS_PROTOCOL_INCOMPATIBLE',
      message: `Versión de protocolo OBS WebSocket incompatible (código ${code})${detail}. Se requiere OBS WebSocket v5 (RPC v1).`,
    };
  }
  if (
    code === OBS_WS_CLOSE_CODE.MessageDecodeError
    || code === OBS_WS_CLOSE_CODE.MissingDataField
    || code === OBS_WS_CLOSE_CODE.InvalidDataFieldType
    || code === OBS_WS_CLOSE_CODE.InvalidDataFieldValue
    || code === OBS_WS_CLOSE_CODE.UnknownOpCode
    || code === OBS_WS_CLOSE_CODE.AlreadyIdentified
  ) {
    return {
      category: 'protocol_error',
      targetState: 'DEGRADED',
      shouldRetry: false,
      errorCode: `OBS_PROTOCOL_ERROR_${code}`,
      message: `Error de protocolo OBS WebSocket (código ${code})${detail}.`,
    };
  }
  return {
    category: 'recoverable',
    targetState: 'RECONNECTING',
    shouldRetry: true,
    errorCode: `OBS_WS_CLOSE_${code || 0}`,
    message: `Conexión cerrada con OBS Studio (código ${code || 0})${detail}.`,
  };
}

export function validateIncomingObsFrame(raw: unknown): { ok: true; op: number; d: Record<string, any> } | { ok: false; code: string; reason: string } {
  if (typeof raw !== 'string') {
    return { ok: false, code: 'NON_TEXT_FRAME', reason: 'Mensaje WebSocket no textual ignorado.' };
  }
  if (raw.length > OBS_WS_MAX_MESSAGE_BYTES) {
    return { ok: false, code: 'MESSAGE_TOO_LARGE', reason: `Mensaje OBS excede el límite seguro (${OBS_WS_MAX_MESSAGE_BYTES} bytes).` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'INVALID_JSON', reason: 'JSON malformado recibido desde OBS WebSocket.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'INVALID_FRAME', reason: 'Trama OBS WebSocket inválida (no es un objeto).' };
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.op !== 'number' || !Number.isInteger(obj.op)) {
    return { ok: false, code: 'INVALID_OPCODE', reason: 'Trama OBS WebSocket sin campo numérico op.' };
  }
  if (!obj.d || typeof obj.d !== 'object' || Array.isArray(obj.d)) {
    return { ok: false, code: 'INVALID_DATA_OBJECT', reason: `Trama OBS op=${obj.op} sin objeto d válido.` };
  }
  return { ok: true, op: obj.op, d: obj.d as Record<string, any> };
}

export function validateHelloPayload(d: Record<string, any>): { ok: true; hello: OBSHelloPayload } | { ok: false; code: string; reason: string } {
  if (typeof d.obsWebSocketVersion !== 'string' || !d.obsWebSocketVersion.trim()) {
    return { ok: false, code: 'INVALID_HELLO_VERSION', reason: 'Hello OBS inválido: falta obsWebSocketVersion.' };
  }
  if (typeof d.rpcVersion !== 'number' || !Number.isInteger(d.rpcVersion)) {
    return { ok: false, code: 'INVALID_HELLO_RPC', reason: 'Hello OBS inválido: falta rpcVersion numérico.' };
  }
  if (d.rpcVersion !== OBS_WS_SUPPORTED_RPC_VERSION) {
    return {
      ok: false,
      code: 'UNSUPPORTED_RPC_VERSION',
      reason: `Protocolo OBS incompatible: servidor anunció rpcVersion=${d.rpcVersion}, cliente requiere rpcVersion=${OBS_WS_SUPPORTED_RPC_VERSION}.`,
    };
  }
  let authentication: OBSHelloPayload['authentication'];
  if (d.authentication !== undefined && d.authentication !== null) {
    if (
      typeof d.authentication !== 'object'
      || typeof d.authentication.challenge !== 'string'
      || !d.authentication.challenge
      || typeof d.authentication.salt !== 'string'
      || !d.authentication.salt
    ) {
      return { ok: false, code: 'INVALID_HELLO_AUTH', reason: 'Hello OBS inválido: objeto authentication incompleto.' };
    }
    authentication = {
      challenge: d.authentication.challenge,
      salt: d.authentication.salt,
    };
  }
  return {
    ok: true,
    hello: {
      obsWebSocketVersion: d.obsWebSocketVersion.trim(),
      rpcVersion: d.rpcVersion,
      authentication,
    },
  };
}

export interface OBSVideoSettingsV5 {
  baseWidth: number;
  baseHeight: number;
  outputWidth: number;
  outputHeight: number;
  fpsNumerator: number;
  fpsDenominator: number;
  /** Rational target FPS (fpsNumerator / fpsDenominator), rounded to 4 decimals for calculations. */
  fps: number;
  /** Human-readable target FPS label (e.g. "30", "29.97", "59.94", "60"). */
  fpsLabel: string;
  /** True when OBS base canvas resolution differs from scaled output resolution. */
  scaled: boolean;
  /** Strictly reflects OBS video configuration; NEVER confirms encoder, pixels, or YouTube ingest. */
  verificationScope: 'OBS_VIDEO_SETTINGS_ONLY';
}

export function formatRationalFps(numerator: number, denominator: number): string {
  const fps = numerator / denominator;
  if (Number.isInteger(fps)) return String(fps);
  // Common NTSC broadcast fractions (29.97, 59.94, 23.976 -> 23.98)
  return Number(fps.toFixed(2)).toString();
}

/**
 * Strictly validates official OBS WebSocket v5 GetVideoSettings response (read-only).
 * Rejects missing, non-integer, non-positive, non-finite, or out-of-range dimensions/FPS.
 */
export function parseVideoSettingsV5(
  raw: Record<string, any> | null | undefined,
): { ok: true; settings: OBSVideoSettingsV5 } | { ok: false; reason: string } {
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) {
    return { ok: false, reason: 'Sin respuesta GetVideoSettings de OBS' };
  }
  const { baseWidth, baseHeight, outputWidth, outputHeight, fpsNumerator, fpsDenominator } = raw;
  const dims = [
    ['baseWidth', baseWidth],
    ['baseHeight', baseHeight],
    ['outputWidth', outputWidth],
    ['outputHeight', outputHeight],
  ] as const;
  for (const [field, val] of dims) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 64 || val > 16384) {
      return { ok: false, reason: `GetVideoSettings inválido (${field}=${String(val)})` };
    }
  }
  if (typeof fpsNumerator !== 'number' || !Number.isInteger(fpsNumerator) || fpsNumerator <= 0) {
    return { ok: false, reason: `GetVideoSettings inválido (fpsNumerator=${String(fpsNumerator)})` };
  }
  if (typeof fpsDenominator !== 'number' || !Number.isInteger(fpsDenominator) || fpsDenominator <= 0) {
    return { ok: false, reason: `GetVideoSettings inválido (fpsDenominator=${String(fpsDenominator)})` };
  }
  const exactFps = fpsNumerator / fpsDenominator;
  if (!Number.isFinite(exactFps) || exactFps < 1 || exactFps > 240) {
    return { ok: false, reason: `GetVideoSettings fuera de rango (${fpsNumerator}/${fpsDenominator})` };
  }
  return {
    ok: true,
    settings: {
      baseWidth,
      baseHeight,
      outputWidth,
      outputHeight,
      fpsNumerator,
      fpsDenominator,
      fps: Number(exactFps.toFixed(4)),
      fpsLabel: formatRationalFps(fpsNumerator, fpsDenominator),
      scaled: baseWidth !== outputWidth || baseHeight !== outputHeight,
      verificationScope: 'OBS_VIDEO_SETTINGS_ONLY',
    },
  };
}

/**
 * Parses official OBS WebSocket v5 GetStreamStatus response without fabricating `outputKbitsPerSec`.
 */
export function parseStreamStatusV5(raw: Record<string, any> | null | undefined): OBSStreamStatusV5 | null {
  if (!raw || typeof raw !== 'object' || typeof raw.outputActive !== 'boolean') {
    return null;
  }
  return {
    outputActive: raw.outputActive,
    outputReconnecting: typeof raw.outputReconnecting === 'boolean' ? raw.outputReconnecting : false,
    outputTimecode: typeof raw.outputTimecode === 'string' ? raw.outputTimecode : null,
    outputDurationMs: typeof raw.outputDuration === 'number' && Number.isFinite(raw.outputDuration) ? raw.outputDuration : null,
    outputCongestion: typeof raw.outputCongestion === 'number' && Number.isFinite(raw.outputCongestion) ? raw.outputCongestion : null,
    outputBytes: typeof raw.outputBytes === 'number' && Number.isFinite(raw.outputBytes) ? raw.outputBytes : null,
    outputSkippedFrames: typeof raw.outputSkippedFrames === 'number' && Number.isFinite(raw.outputSkippedFrames) ? raw.outputSkippedFrames : null,
    outputTotalFrames: typeof raw.outputTotalFrames === 'number' && Number.isFinite(raw.outputTotalFrames) ? raw.outputTotalFrames : null,
    // Official v5 GetStreamStatus does NOT provide outputKbitsPerSec; unknown must stay null, never invented as 0.
    bitrateKbps: null,
  };
}

/**
 * Valid FSM transitions for OBSConnectionState.
 */
const ALLOWED_TRANSITIONS: Record<OBSConnectionState, ReadonlySet<OBSConnectionState>> = {
  DISCONNECTED: new Set(['CONNECTING', 'STOPPING']),
  CONNECTING: new Set(['AUTHENTICATING', 'IDENTIFIED', 'RECONNECTING', 'AUTH_FAILED', 'INCOMPATIBLE', 'DEGRADED', 'CIRCUIT_OPEN', 'DISCONNECTED', 'STOPPING']),
  AUTHENTICATING: new Set(['IDENTIFIED', 'RECONNECTING', 'AUTH_FAILED', 'INCOMPATIBLE', 'DEGRADED', 'CIRCUIT_OPEN', 'DISCONNECTED', 'STOPPING']),
  IDENTIFIED: new Set(['SYNCHRONIZING', 'READY', 'DEGRADED', 'RECONNECTING', 'DISCONNECTED', 'STOPPING']),
  SYNCHRONIZING: new Set(['READY', 'DEGRADED', 'RECONNECTING', 'DISCONNECTED', 'STOPPING']),
  READY: new Set(['SYNCHRONIZING', 'DEGRADED', 'RECONNECTING', 'DISCONNECTED', 'STOPPING']),
  DEGRADED: new Set(['SYNCHRONIZING', 'READY', 'RECONNECTING', 'CONNECTING', 'DISCONNECTED', 'STOPPING']),
  RECONNECTING: new Set(['CONNECTING', 'CIRCUIT_OPEN', 'DISCONNECTED', 'STOPPING']),
  AUTH_FAILED: new Set(['CONNECTING', 'DISCONNECTED', 'STOPPING']),
  INCOMPATIBLE: new Set(['CONNECTING', 'DISCONNECTED', 'STOPPING']),
  CIRCUIT_OPEN: new Set(['CONNECTING', 'RECONNECTING', 'DISCONNECTED', 'STOPPING']),
  STOPPING: new Set(['DISCONNECTED']),
};

export function isValidStateTransition(from: OBSConnectionState, to: OBSConnectionState): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from]?.has(to) ?? false;
}

/**
 * Operations that mutate live OBS state (never auto-retried, never replayed on reconnect).
 */
export const SENSITIVE_OBS_MUTATION_REQUESTS: ReadonlySet<string> = new Set([
  'StartStream',
  'StopStream',
  'ToggleStream',
  'StartRecord',
  'StopRecord',
  'ToggleRecord',
  'StartVirtualCam',
  'StopVirtualCam',
  'ToggleVirtualCam',
  'SetCurrentProgramScene',
  'SetCurrentPreviewScene',
  'SetSceneItemEnabled',
  'SetInputSettings',
  'SetStudioModeEnabled',
  'SetCurrentSceneTransition',
  'TriggerStudioModeTransition',
  'CreateInput',
]);

export function sanitizeSecretString(input: string, secrets: string[]): string {
  let out = input;
  for (const secret of secrets) {
    if (secret && secret.length >= 2) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}
