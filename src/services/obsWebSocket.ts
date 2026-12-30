/**
 * OBS MASTER V5.0 — OBS WebSocket v5 Communication & Security Engine (Fase 04).
 *
 * Architectural guarantees:
 * - Official OBS WebSocket v5 protocol contract (rpcVersion 1, OBS Studio 32.2.0 compatible).
 * - Explicit 12-state Connection FSM distinguishing transport, auth, sync, and operational readiness.
 * - Strict connection generation isolation (no stale sockets, timers, hashes, or responses cross sessions).
 * - Resilient bounded reconnection with exponential backoff, jitter, and circuit breaker.
 * - Zero plaintext passwords persisted to localStorage (delegated to Electron safeStorage IPC or volatile session memory).
 * - Recursive read-only OBS operational state reconciliation (scenes, groups via GetGroupSceneItemList, nested scenes, UNKNOWN state).
 * - Safe command dispatch: explicit non-toggle operations, zero auto-retries on sensitive commands, zero replay on reconnect, OUTCOME_UNKNOWN tracking.
 * - Completely independent from the Graphics Engine (OBS outages never affect published overlays).
 */

import type { OBSStatus, OBSConnectionConfig, OBSScene, OBSSceneSource, OBSTelemetryPoint } from '../types/index.ts';
import { SOURCE_ALIASES } from '../constants/obsSources.ts';
import {
  classifyManagedBrowserSourceSettings,
  type EmergencyClearAdapter,
  type EmergencyClearInputSettings,
  type ProtectedTransitionAdapter,
} from './guardian/broadcastGuardian.ts';
import {
  OBS_WS_OP,
  OBS_WS_OPERATIONAL_SUBSCRIPTIONS,
  OBS_WS_SUPPORTED_RPC_VERSION,
  SENSITIVE_OBS_MUTATION_REQUESTS,
  classifyCloseCode,
  isValidStateTransition,
  parseStreamStatusV5,
  sanitizeSecretString,
  validateHelloPayload,
  validateIncomingObsFrame,
  type OBSCommandOutcome,
  type OBSConnectionState,
} from './obsProtocol.ts';
import {
  OBSCredentialManager,
  stripPasswordFromConfig,
  type CredentialMigrationResult,
  type OBSCredentialStatus,
} from './obsCredentials.ts';
import {
  createEmptyReconciledGraph,
  evaluateSourceVisibilityInProgram,
  reconcileOBSGraph,
  reconcileProgramSceneTree,
  type OperationalVisibilityState,
  type ReconciledSceneGraph,
} from './obsStateReconciler.ts';
import { RealBitrateEngine, type BitrateSnapshot } from './telemetry/bitrateEngine.ts';
import { FrameHealthEngine, type FrameHealthSnapshot } from './telemetry/frameHealthEngine.ts';
import { AudioHealthEngine, MONITORED_AUDIO_SOURCES, type AudioHealthSnapshot } from './telemetry/audioHealthEngine.ts';
import { nowMonotonicMs } from './telemetry/telemetryContract.ts';

export interface OBSLogEntry {
  time: string;
  type: 'info' | 'success' | 'warn' | 'error';
  message: string;
}

export interface OBSCommandDispatchResult<T = any> {
  requestId: string;
  requestType: string;
  generation: number;
  outcome: OBSCommandOutcome;
  data?: T;
  error?: string;
}

export interface OBSSyncOutcome {
  ok: boolean;
  generation: number;
  clientSessionId: string;
  connectionState: OBSConnectionState;
  graphComplete: boolean;
  programScene: string;
  sceneCount: number;
  incompleteContainers: string[];
  optionalWarnings: string[];
  rpcErrorCount: number;
  durationMs: number;
  error?: string;
}

export interface OBSVisibilitySyncRecord {
  ok: boolean;
  httpStatus: number;
  code?: string;
  error?: string;
  superseded?: boolean;
  visibilityState: 'OBS_VISIBILITY_CONFIRMED' | 'OBS_VISIBILITY_UNKNOWN';
  obsConnected: boolean;
  clientSessionId: string;
  generation: number;
  sequence: number;
  reason: string;
  attempts: number;
  at: string;
}

export interface OBSCommunicationDiagnostics {
  connectionState: OBSConnectionState;
  connectionGeneration: number;
  connectionId: string | null;
  clientSessionId: string;
  clientSessionStartedAt: number;
  protocolVersion: number | null;
  obsVersion: string | null;
  obsWebSocketVersion: string | null;
  transportConnected: boolean;
  authenticated: boolean;
  synchronized: boolean;
  operationallyReady: boolean;
  connectedAt: string | null;
  lastSuccessfulRequestAt: string | null;
  lastFullReconciledAt: string | null;
  lastCriticalStateVerifiedAt: string | null;
  lastEventAt: string | null;
  pendingRequests: number;
  requestLatencyMs: number | null;
  reconnectAttempts: number;
  circuitOpenUntil: string | null;
  stateFreshnessMs: number | null;
  /** Age of the last full scene-collection inventory reconciliation (NEVER extended by Program/Stream alone). */
  fullInventoryAgeMs?: number | null;
  /** Age of the last bounded read-only verification of Program's direct/group/nested sources. */
  programSourcesFreshnessMs?: number | null;
  stateRevision: number;
  graphComplete: boolean;
  incompleteContainers: string[];
  optionalWarnings: string[];
  transitionInProgress: boolean;
  lastErrorCode: string | null;
  credentialStorageMode: OBSCredentialStatus['storageMode'];
  credentialBackend: string;
  lastVisibilitySync: OBSVisibilitySyncRecord | null;
  lastSyncOutcome: OBSSyncOutcome | null;
  lastCommandOutcome: {
    requestType: string;
    outcome: OBSCommandOutcome;
    at: string;
  } | null;
}

export interface OBSClientOptions {
  connectTimeoutMs?: number;
  authTimeoutMs?: number;
  requestTimeoutMs?: number;
  statsPollIntervalMs?: number;
  criticalVerifyIntervalMs?: number;
  fullResyncIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  circuitBreakerThreshold?: number;
  circuitCooldownMs?: number;
  maxPendingRequests?: number;
  jitterRatio?: number;
  randomFn?: () => number;
  autoConnectOnInit?: boolean;
  credentialManager?: OBSCredentialManager;
}

interface PendingRequestEntry {
  requestId: string;
  requestType: string;
  generation: number;
  sensitive: boolean;
  createdAt: number;
  deadline: number;
  resolve: (data: any) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

export type OBSStatusListener = (status: OBSStatus) => void;
export type OBSLogListener = (log: OBSLogEntry) => void;

export { SOURCE_ALIASES } from '../constants/obsSources.ts';
export type { OBSConnectionState, OBSCommandOutcome } from './obsProtocol.ts';
export type { OperationalVisibilityState, ReconciledSceneGraph } from './obsStateReconciler.ts';
export type { OBSCredentialStatus, CredentialMigrationResult } from './obsCredentials.ts';

function createInitialTelemetry(): OBSTelemetryPoint[] {
  return [];
}

function generateId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

// Same upper bound as Broadcast Guardian. Do not extend upon TCP / GetStats alone.
const OBS_EVIDENCE_TTL_MS = 10_000;

export class OBSWebSocketService {
  private static instance: OBSWebSocketService;

  private readonly opts: Required<Omit<OBSClientOptions, 'credentialManager'>>;
  private readonly credentials: OBSCredentialManager;

  private ws: WebSocket | null = null;
  private readonly clientSessionId = generateId('obs-sess');
  private readonly clientSessionStartedAt = Date.now();
  private activeGeneration = 0;
  // An ACK confirms a command, not the scene currently selected by another operator.
  private readonly sceneEvents = { currentProgramScene: 0, currentPreviewScene: 0 };
  private visibilitySequence = 0;
  private activeConnectionId: string | null = null;
  private connectionState: OBSConnectionState = 'DISCONNECTED';

  private listeners: Set<OBSStatusListener> = new Set();
  private logListeners: Set<OBSLogListener> = new Set();
  private pendingRequests: Map<string, PendingRequestEntry> = new Map();

  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private authTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private evidenceTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryDelayMs = 5000;
  private resyncDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  private handshake: { generation: number; resolve: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private manualDisconnect = false;
  private consecutiveFailures = 0;
  private reconnectAttempts = 0;
  private circuitOpenUntilMs: number | null = null;

  // Single-flight guards (prevent overlapping polling & concurrent resync races)
  private statsInFlight = false;
  private syncInFlight: Promise<OBSSyncOutcome> | null = null;
  private bufferedEventsDuringSync: Array<{ eventType: string; eventData: any }> = [];

  // Reconciled operational graph & diagnostics timestamps
  private graph: ReconciledSceneGraph = createEmptyReconciledGraph(0);
  private readonly bitrateEngine = new RealBitrateEngine();
  private readonly frameHealthEngine = new FrameHealthEngine(30);
  private readonly audioHealthEngine = new AudioHealthEngine(MONITORED_AUDIO_SOURCES);
  private obsAvailableDiskSpaceMb: number | null = null;
  private streamReconnecting = false;
  private connectedAtMs: number | null = null;
  private lastSuccessfulRequestAtMs: number | null = null;
  private lastFullReconciledAtMs: number | null = null;
  private lastCriticalVerifyAtMs: number | null = null;
  private lastEventAtMs: number | null = null;
  private lastRequestLatencyMs: number | null = null;
  private lastErrorCode: string | null = null;
  private lastVisibilitySync: OBSVisibilitySyncRecord | null = null;
  private lastSyncOutcome: OBSSyncOutcome | null = null;
  private lastCommandOutcome: { requestType: string; outcome: OBSCommandOutcome; at: string } | null = null;
  private uncertainCommands = new Set<string>();
  // 10A-R5: Tracks intermediate foreign OBS operational events during an active protected transition confirmation.
  private activeTransitionGuard: {
    generation: number;
    clientSessionId: string;
    expectedSelfTransitionName: string | null;
    selfTransitionRevisionCount: number;
    foreignEventDetected: boolean;
    lastForeignEventType: string | null;
  } | null = null;

  public logs: OBSLogEntry[] = [];

  private status: OBSStatus = {
    connected: false,
    connecting: false,
    authenticated: false,
    isSimulated: false,
    handshakeStage: 'idle',
    connectionState: 'DISCONNECTED',
    connectionGeneration: 0,
    transportConnected: false,
    protocolAuthenticated: false,
    stateSynchronized: false,
    operationallyReady: false,
    currentProgramScene: '',
    currentPreviewScene: '',
    studioMode: false,
    virtualCamActive: false,
    recordingActive: false,
    streamActive: false,
    scenes: [],
    availableTransitions: [],
    currentTransitionName: undefined,
    lastError: null,
    lastErrorCode: null,
    latencyMs: 0,
    cpuUsagePercent: 0,
    memoryUsageMb: 0,
    kbitsPerSec: 0,
    bitrateKnown: false,
    streamBytes: null,
    streamDurationMs: null,
    streamCongestion: null,
    droppedFrames: 0,
    totalFrames: 0,
    fps: 0,
    renderTimeAverageMs: 0,
    telemetryHistory: createInitialTelemetry(),
  };

  private config: OBSConnectionConfig = {
    host: '127.0.0.1',
    port: 4455,
    password: '',
    autoConnect: true,
    useSsl: false,
  };

  constructor(options?: OBSClientOptions) {
    this.opts = {
      connectTimeoutMs: options?.connectTimeoutMs ?? 4500,
      authTimeoutMs: options?.authTimeoutMs ?? 5000,
      requestTimeoutMs: options?.requestTimeoutMs ?? 5000,
      statsPollIntervalMs: options?.statsPollIntervalMs ?? 1500,
      criticalVerifyIntervalMs: options?.criticalVerifyIntervalMs ?? 5000,
      fullResyncIntervalMs: options?.fullResyncIntervalMs ?? 60_000,
      reconnectBaseDelayMs: options?.reconnectBaseDelayMs ?? 1000,
      reconnectMaxDelayMs: options?.reconnectMaxDelayMs ?? 30000,
      circuitBreakerThreshold: options?.circuitBreakerThreshold ?? 6,
      circuitCooldownMs: options?.circuitCooldownMs ?? 60000,
      maxPendingRequests: options?.maxPendingRequests ?? 64,
      jitterRatio: options?.jitterRatio ?? 0.2,
      randomFn: options?.randomFn ?? Math.random,
      autoConnectOnInit: options?.autoConnectOnInit ?? true,
    };
    this.credentials = options?.credentialManager ?? new OBSCredentialManager();

    // Load ONLY non-sensitive config fields; legacy plaintext password is migrated safely out of localStorage.
    this.config = this.credentials.loadSanitizedConfig(this.config);

    // Kick off non-blocking idempotent legacy credential migration
    const migrationPromise = this.credentials.migrateLegacyCredentials().catch(() => null);

    // Auto-connect on startup only in browser/renderer environment when enabled and not in overlay mode
    const isBrowserEnv = typeof window !== 'undefined';
    const isOverlayMode = isBrowserEnv && new URLSearchParams(window.location.search).has('overlay');
    if (isBrowserEnv && this.opts.autoConnectOnInit && this.config.autoConnect && !isOverlayMode) {
      setTimeout(() => {
        void migrationPromise.finally(() => {
          if (!this.manualDisconnect && this.connectionState === 'DISCONNECTED') {
            void this.connect();
          }
        });
      }, 500);
    }
  }

  public static getInstance(): OBSWebSocketService {
    if (!OBSWebSocketService.instance) {
      OBSWebSocketService.instance = new OBSWebSocketService();
    }
    return OBSWebSocketService.instance;
  }

  // ---------------------------------------------------------------------------
  // State, Config, Credentials & Diagnostics Accessors
  // ---------------------------------------------------------------------------

  public getStatus(): OBSStatus {
    return {
      ...this.status,
      scenes: this.status.scenes.map((sc) => ({
        ...sc,
        sources: sc.sources.map((src) => ({ ...src })),
      })),
    };
  }

  public getConfig(): OBSConnectionConfig {
    // Never expose stored plaintext password through getConfig()
    return { ...stripPasswordFromConfig(this.config), host: this.config.host, port: this.config.port, autoConnect: this.config.autoConnect, useSsl: this.config.useSsl, password: '' };
  }

  public getConnectionState(): OBSConnectionState {
    return this.connectionState;
  }

  public getReconciledGraph(): ReconciledSceneGraph {
    return { ...this.graph };
  }

  public getTelemetrySnapshot(): {
    bitrate: BitrateSnapshot;
    frames: FrameHealthSnapshot;
    audio: AudioHealthSnapshot;
    availableDiskSpaceMb: number | null;
    streamReconnecting: boolean;
    streamCongestion: number | null;
    streamBytes: number | null;
    streamDurationMs: number | null;
  } {
    return {
      bitrate: this.bitrateEngine.getSnapshot(nowMonotonicMs()),
      frames: this.frameHealthEngine.getSnapshot(),
      audio: this.audioHealthEngine.getSnapshot(),
      availableDiskSpaceMb: this.obsAvailableDiskSpaceMb,
      streamReconnecting: this.streamReconnecting,
      streamCongestion: this.status.streamCongestion ?? null,
      streamBytes: this.status.streamBytes ?? null,
      streamDurationMs: this.status.streamDurationMs ?? null,
    };
  }

  public getSourceVisibilityInProgram(sourceName: string, maxFreshnessMs?: number): OperationalVisibilityState {
    if (this.connectionState !== 'READY') {
      return 'UNKNOWN';
    }
    return evaluateSourceVisibilityInProgram(this.graph, sourceName, {
      maxFreshnessMs: maxFreshnessMs ?? OBS_EVIDENCE_TTL_MS,
    });
  }

  /**
   * Bounded read-only revalidation before authorizing critical operations (09F-R1 / 09H-R1).
   * - Never widens the 10 s evidence TTL.
   * - When `options.force === true` (e.g. confirm-time authorization for StartStream/StopStream),
   *   NEVER short-circuits on cached TTL; executes live read-only OBS RPCs (`GetStreamStatus`,
   *   `GetCurrentProgramScene`, Program tree) so silent OBS changes during the confirmation modal
   *   are detected before dispatch without reflexively invalidating a legitimate unchanged confirmation.
   * - If full scene inventory is required (e.g. target scene outside Program) or stale, runs single-flight syncWithOBS().
   */
  public async revalidateCriticalEvidence(options?: {
    targetSourceName?: string;
    targetSceneName?: string;
    force?: boolean;
  }): Promise<boolean> {
    const generation = this.activeGeneration;
    if (!this.hasActiveControl(generation)) return false;

    const now = Date.now();
    const needsFullInventory =
      this.connectionState !== 'READY'
      || !this.graph.synchronized
      || this.graph.stale
      || !this.graph.graphComplete
      || this.graph.syncedAt === null
      || (
        Boolean(options?.targetSceneName)
        && options!.targetSceneName !== this.graph.currentProgramScene
        && now - this.graph.syncedAt > OBS_EVIDENCE_TTL_MS
      );

    if (needsFullInventory) {
      const outcome = await this.syncWithOBS(generation);
      return outcome.ok && this.connectionState === 'READY';
    }

    if (!options?.force) {
      const programSourcesAge =
        this.graph.programSourcesVerifiedAt !== undefined && this.graph.programSourcesVerifiedAt !== null
          ? now - this.graph.programSourcesVerifiedAt
          : Infinity;
      const criticalAge = this.lastCriticalVerifyAtMs !== null ? now - this.lastCriticalVerifyAtMs : Infinity;

      if (criticalAge <= OBS_EVIDENCE_TTL_MS && programSourcesAge <= OBS_EVIDENCE_TTL_MS) {
        return true;
      }
    }

    const ok = await this.verifyProgramAndSources(generation, false);
    return ok && this.connectionState === 'READY';
  }

  public async getCredentialStatus(): Promise<OBSCredentialStatus> {
    return await this.credentials.refreshStatus();
  }

  public async migrateLegacyCredentials(): Promise<CredentialMigrationResult> {
    return await this.credentials.migrateLegacyCredentials({ force: true });
  }

  public async clearStoredPassword(): Promise<OBSCredentialStatus> {
    return await this.credentials.clearPassword();
  }

  public getClientSessionIdentity(): { clientSessionId: string; clientSessionStartedAt: number } {
    return {
      clientSessionId: this.clientSessionId,
      clientSessionStartedAt: this.clientSessionStartedAt,
    };
  }

  public nextVisibilitySequence(): number {
    return ++this.visibilitySequence;
  }

  public recordVisibilitySyncResult(record: OBSVisibilitySyncRecord): void {
    this.lastVisibilitySync = { ...record };
    if (!record.ok && !record.superseded) {
      this.addLog(
        'warn',
        `Sincronización de visibilidad con motor rechazada/fallida (gen #${record.generation}, seq #${record.sequence}, HTTP ${record.httpStatus}, ${record.code ?? 'ERROR'}): ${record.error ?? record.reason}`,
      );
    }
  }

  public getDiagnostics(): OBSCommunicationDiagnostics {
    const cred = this.credentials.getCachedStatus();
    const now = Date.now();
    const verifiedAt =
      this.graph.synchronized && !this.graph.stale && this.graph.graphComplete
        ? (this.lastCriticalVerifyAtMs ?? this.graph.syncedAt)
        : null;
    const fullInvAt =
      this.graph.synchronized && !this.graph.stale && this.graph.graphComplete
        ? this.graph.syncedAt
        : null;
    const programSourcesAt =
      this.graph.synchronized && !this.graph.stale && this.graph.graphComplete
        ? (this.graph.programSourcesVerifiedAt ?? this.graph.syncedAt)
        : null;
    return {
      connectionState: this.connectionState,
      connectionGeneration: this.activeGeneration,
      connectionId: this.activeConnectionId,
      clientSessionId: this.clientSessionId,
      clientSessionStartedAt: this.clientSessionStartedAt,
      protocolVersion: this.status.rpcVersion ?? null,
      obsVersion: this.graph.obsVersion ?? this.status.obsVersion ?? null,
      obsWebSocketVersion: this.status.obsWebSocketVersion ?? null,
      transportConnected: Boolean(this.status.transportConnected),
      authenticated: Boolean(this.status.protocolAuthenticated),
      synchronized: Boolean(this.status.stateSynchronized),
      operationallyReady: Boolean(this.status.operationallyReady),
      connectedAt: this.connectedAtMs ? new Date(this.connectedAtMs).toISOString() : null,
      lastSuccessfulRequestAt: this.lastSuccessfulRequestAtMs ? new Date(this.lastSuccessfulRequestAtMs).toISOString() : null,
      lastFullReconciledAt: this.lastFullReconciledAtMs ? new Date(this.lastFullReconciledAtMs).toISOString() : null,
      lastCriticalStateVerifiedAt: this.lastCriticalVerifyAtMs ? new Date(this.lastCriticalVerifyAtMs).toISOString() : null,
      lastEventAt: this.lastEventAtMs ? new Date(this.lastEventAtMs).toISOString() : null,
      pendingRequests: this.pendingRequests.size,
      requestLatencyMs: this.lastRequestLatencyMs,
      reconnectAttempts: this.reconnectAttempts,
      circuitOpenUntil: this.circuitOpenUntilMs ? new Date(this.circuitOpenUntilMs).toISOString() : null,
      stateFreshnessMs: verifiedAt !== null ? Math.max(0, now - verifiedAt) : null,
      fullInventoryAgeMs: fullInvAt !== null ? Math.max(0, now - fullInvAt) : null,
      programSourcesFreshnessMs: programSourcesAt !== null ? Math.max(0, now - programSourcesAt) : null,
      stateRevision: this.graph.revision,
      graphComplete: this.graph.graphComplete,
      incompleteContainers: [...this.graph.incompleteContainers],
      optionalWarnings: [...(this.graph.optionalWarnings ?? [])],
      transitionInProgress: this.graph.transitionInProgress,
      lastErrorCode: this.lastErrorCode,
      credentialStorageMode: cred.storageMode,
      credentialBackend: cred.backend,
      lastVisibilitySync: this.lastVisibilitySync ? { ...this.lastVisibilitySync } : null,
      lastSyncOutcome: this.lastSyncOutcome ? { ...this.lastSyncOutcome } : null,
      lastCommandOutcome: this.lastCommandOutcome ? { ...this.lastCommandOutcome } : null,
    };
  }

  public subscribe(listener: OBSStatusListener): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public subscribeLogs(listener: OBSLogListener): () => void {
    this.logListeners.add(listener);
    return () => {
      this.logListeners.delete(listener);
    };
  }

  public getLogs(): OBSLogEntry[] {
    return [...this.logs];
  }

  public clearLogs() {
    this.logs = [];
    this.logListeners.forEach((listener) => {
      try {
        listener({
          time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
          type: 'info',
          message: 'Registro de conexión limpiado.',
        });
      } catch {}
    });
  }

  /**
   * Updates non-sensitive OBS connection config and routes any provided password exclusively
   * through OBSCredentialManager (NEVER persisted in plaintext to localStorage).
   */
  public updateConfig(newConfig: Partial<OBSConnectionConfig>) {
    const cleanPatch = stripPasswordFromConfig(newConfig);
    this.config = {
      ...this.config,
      ...cleanPatch,
      password: '',
    };
    this.credentials.saveSanitizedConfig(this.config);

    if (typeof newConfig.password === 'string' && newConfig.password.length > 0) {
      void this.credentials.setPassword(newConfig.password).catch(() => {
        this.addLog('warn', 'No se pudo almacenar la contraseña en el almacén seguro del sistema.');
      });
    }
  }

  public getTargetUrl(): string {
    const rawHost = (this.config.host || '127.0.0.1').trim();
    if (rawHost.startsWith('ws://') || rawHost.startsWith('wss://')) {
      return rawHost;
    }
    const protocol = this.config.useSsl ? 'wss' : 'ws';
    const port = this.config.port || 4455;
    return `${protocol}://${rawHost}:${port}`;
  }

  // ---------------------------------------------------------------------------
  // Internal FSM & Logging Helpers
  // ---------------------------------------------------------------------------

  private addLog(type: 'info' | 'success' | 'warn' | 'error', message: string) {
    const sanitized = sanitizeSecretString(message, this.credentials.getVolatileSecretsForRedaction());
    const entry: OBSLogEntry = {
      time: new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      type,
      message: sanitized,
    };
    this.logs.unshift(entry);
    if (this.logs.length > 80) this.logs.pop();

    this.logListeners.forEach((listener) => {
      try {
        listener(entry);
      } catch (e) {
        console.error('Error in log listener', e);
      }
    });
  }

  private notify() {
    const current = this.getStatus();
    this.listeners.forEach((listener) => {
      try {
        listener(current);
      } catch (err) {
        console.error('Error in OBS status listener', err);
      }
    });
  }

  private transitionState(next: OBSConnectionState, errorMessage?: string | null, errorCode?: string | null) {
    if (!isValidStateTransition(this.connectionState, next)) {
      // Defensive: enforce deterministic state even on unexpected transitions
      this.addLog('warn', `Transición FSM normalizada: ${this.connectionState} -> ${next}`);
    }
    this.connectionState = next;
    this.status.connectionState = next;
    this.status.connectionGeneration = this.activeGeneration;

    const transportUp = next === 'AUTHENTICATING' || next === 'IDENTIFIED' || next === 'SYNCHRONIZING' || next === 'READY' || next === 'DEGRADED';
    const authUp = next === 'IDENTIFIED' || next === 'SYNCHRONIZING' || next === 'READY' || next === 'DEGRADED';
    const synced = next === 'READY' && this.graph.synchronized && !this.graph.stale;

    this.status.transportConnected = transportUp;
    this.status.protocolAuthenticated = authUp;
    this.status.stateSynchronized = synced;
    this.status.operationallyReady = next === 'READY' && synced && this.graph.graphComplete;

    // Preserve backward-compatible boolean status flags for existing React views
    this.status.connected = authUp;
    this.status.authenticated = authUp;
    this.status.connecting = next === 'CONNECTING' || next === 'AUTHENTICATING' || next === 'RECONNECTING';

    if (next === 'CONNECTING') this.status.handshakeStage = 'opening_socket';
    else if (next === 'AUTHENTICATING') this.status.handshakeStage = 'identifying';
    else if (authUp) this.status.handshakeStage = 'authenticated';
    else if (next === 'DISCONNECTED' || next === 'STOPPING') this.status.handshakeStage = 'idle';
    else this.status.handshakeStage = 'failed';

    if (errorMessage !== undefined) {
      this.status.lastError = errorMessage;
    }
    if (errorCode !== undefined) {
      this.lastErrorCode = errorCode;
      this.status.lastErrorCode = errorCode;
    }

    this.notify();
  }

  private cancelEvidenceTimers() {
    if (this.evidenceTimer !== null) clearTimeout(this.evidenceTimer);
    if (this.recoveryTimer !== null) clearTimeout(this.recoveryTimer);
    this.evidenceTimer = null;
    this.recoveryTimer = null;
  }

  private hasActiveControl(generation: number): boolean {
    return generation === this.activeGeneration && !this.manualDisconnect
      && this.ws?.readyState === WebSocket.OPEN && this.status.protocolAuthenticated === true;
  }

  // Retry only read-only reconciliation. No reauthentication, user commands or publications.
  private scheduleGraphRecovery(generation: number) {
    if (!this.hasActiveControl(generation) || this.recoveryTimer !== null) return;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (!this.hasActiveControl(generation) || this.connectionState !== 'DEGRADED') return;
      void this.syncWithOBS(generation);
    }, this.recoveryDelayMs);
    this.recoveryDelayMs = Math.min(this.recoveryDelayMs * 2, 30_000);
  }

  private armEvidenceExpiry(generation: number, verifiedAt: number) {
    this.cancelEvidenceTimers();
    this.recoveryDelayMs = 5000;
    this.evidenceTimer = setTimeout(() => {
      this.evidenceTimer = null;
      if (!this.hasActiveControl(generation) || this.lastCriticalVerifyAtMs !== verifiedAt) return;
      this.lastCriticalVerifyAtMs = null;
      this.graph.programSourcesVerifiedAt = null;
      // Transition to DEGRADED BEFORE notifying invalidation so synchronous listeners observe DEGRADED immediately.
      if (this.connectionState === 'READY') {
        this.graph.stale = true;
        this.graph.synchronized = false;
        this.graph.videoSettings = null;
        this.graph.videoSettingsStatus = 'UNVERIFIED';
        this.graph.videoSettingsReason = 'Evidencia OBS vencida';
        this.status.videoSettings = null;
        this.status.videoSettingsStatus = 'UNVERIFIED';
        this.status.videoSettingsReason = 'Evidencia OBS vencida';
        this.transitionState('DEGRADED', 'Verificación de OBS vencida', 'OBS_EVIDENCE_EXPIRED');
        this.notifyGuardianInvalidate('obs_evidence_expired');
        this.scheduleGraphRecovery(generation);
      } else {
        this.notifyGuardianInvalidate('obs_evidence_expired');
      }
    }, Math.max(1, verifiedAt + OBS_EVIDENCE_TTL_MS + 1 - Date.now()));
  }

  private clearSessionTimers() {
    this.cancelEvidenceTimers();
    this.recoveryDelayMs = 5000;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.authTimer) {
      clearTimeout(this.authTimer);
      this.authTimer = null;
    }
    if (this.resyncDebounceTimer) {
      clearTimeout(this.resyncDebounceTimer);
      this.resyncDebounceTimer = null;
    }
  }

  private clearReconnectTimer() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private resolveHandshake(generation: number, ok: boolean) {
    if (this.handshake && this.handshake.generation === generation) {
      clearTimeout(this.handshake.timer);
      const resolver = this.handshake.resolve;
      this.handshake = null;
      resolver(ok);
    }
  }

  private rejectAllPendingRequests(reason: string, markSensitiveUnknown: boolean) {
    for (const entry of this.pendingRequests.values()) {
      clearTimeout(entry.timeout);
      if (markSensitiveUnknown && entry.sensitive) {
        this.uncertainCommands.add(entry.requestType);
        this.lastCommandOutcome = {
          requestType: entry.requestType,
          outcome: 'OUTCOME_UNKNOWN',
          at: new Date().toISOString(),
        };
      }
      entry.reject(new Error(reason));
    }
    this.pendingRequests.clear();
  }

  // ---------------------------------------------------------------------------
  // Connection Lifecycle & Generation Isolation (04.3, 04.4, 04.5)
  // ---------------------------------------------------------------------------

  private guardianInvalidationHooks: Set<(reason: string) => void> = new Set();
  private guardianReconciledHooks: Set<(generation: number) => void> = new Set();
  private guardianEvidenceRenewedHooks: Set<(generation: number) => void> = new Set();

  public registerGuardianHooks(hooks: {
    onInvalidate?: (reason: string) => void;
    onReconciled?: (generation: number) => void;
    onEvidenceRenewed?: (generation: number) => void;
  }): () => void {
    if (hooks.onInvalidate) this.guardianInvalidationHooks.add(hooks.onInvalidate);
    if (hooks.onReconciled) this.guardianReconciledHooks.add(hooks.onReconciled);
    if (hooks.onEvidenceRenewed) this.guardianEvidenceRenewedHooks.add(hooks.onEvidenceRenewed);
    return () => {
      if (hooks.onInvalidate) this.guardianInvalidationHooks.delete(hooks.onInvalidate);
      if (hooks.onReconciled) this.guardianReconciledHooks.delete(hooks.onReconciled);
      if (hooks.onEvidenceRenewed) this.guardianEvidenceRenewedHooks.delete(hooks.onEvidenceRenewed);
    };
  }

  private notifyGuardianInvalidate(reason: string): void {
    for (const fn of this.guardianInvalidationHooks) {
      try { fn(reason); } catch { /* isolate hook errors */ }
    }
  }

  private notifyGuardianReconciled(generation: number): void {
    for (const fn of this.guardianReconciledHooks) {
      try { fn(generation); } catch { /* isolate hook errors */ }
    }
  }

  private notifyGuardianEvidenceRenewed(generation: number): void {
    for (const fn of this.guardianEvidenceRenewedHooks) {
      try { fn(generation); } catch { /* isolate hook errors */ }
    }
  }

  public async connect(overrideConfig?: Partial<OBSConnectionConfig>): Promise<boolean> {
    if (overrideConfig) {
      if (typeof overrideConfig.password === 'string' && overrideConfig.password.length > 0) {
        await this.credentials.setPassword(overrideConfig.password);
      }
      this.updateConfig({ ...overrideConfig, password: '' });
    }

    // Manual connect resets circuit breaker and manual disconnect flag
    this.manualDisconnect = false;
    this.circuitOpenUntilMs = null;
    this.clearReconnectTimer();

    return await this.openConnectionGeneration(false);
  }

  private async openConnectionGeneration(isAutoReconnect: boolean): Promise<boolean> {
    // Advance generation FIRST so all previous sockets, timers, and async auth tasks become immediately inert.
    const generation = ++this.activeGeneration;
    const connectionId = generateId('obs-conn');
    this.activeConnectionId = connectionId;

    this.clearSessionTimers();
    this.stopStatsPolling();
    this.statsInFlight = false;
    this.syncInFlight = null;
    this.bufferedEventsDuringSync = [];

    if (this.handshake) {
      const old = this.handshake;
      this.handshake = null;
      clearTimeout(old.timer);
      old.resolve(false);
    }

    if (this.ws) {
      const previousWs = this.ws;
      this.ws = null;
      try {
        previousWs.onopen = null;
        previousWs.onmessage = null;
        previousWs.onerror = null;
        previousWs.onclose = null;
        previousWs.close();
      } catch { /* ignore */ }
    }

    this.rejectAllPendingRequests('Conexión OBS reemplazada por nueva sesión.', true);
    if (this.activeTransitionGuard) {
      this.activeTransitionGuard.foreignEventDetected = true;
      this.activeTransitionGuard.lastForeignEventType = 'new_connection_generation';
    }
    this.status.videoSettings = null;
    this.status.videoSettingsStatus = 'UNVERIFIED';
    this.status.videoSettingsReason = 'Nueva sesión OBS en curso';
    this.graph = createEmptyReconciledGraph(generation);
    this.lastFullReconciledAtMs = null;
    this.lastCriticalVerifyAtMs = null;
    this.bitrateEngine.reset('Nueva generación WebSocket');
    this.frameHealthEngine.reset();
    this.audioHealthEngine.reset();
    this.streamReconnecting = false;
    // B01-RC2-001 (09F): Transition state FIRST so status.connectionGeneration === generation
    // BEFORE notifyGuardianInvalidate fires to SharedStation.reportObsVisibility.
    this.transitionState('CONNECTING', null, null);
    this.notifyGuardianInvalidate('obs_new_connection_generation');

    const targetUrl = this.getTargetUrl();
    const isHttps = typeof window !== 'undefined' && window.location.protocol === 'https:';
    this.addLog('info', `${isAutoReconnect ? 'Reintentando' : 'Iniciando'} conexión con OBS Studio (gen #${generation}) en ${targetUrl}...`);

    if (isHttps && targetUrl.startsWith('ws://')) {
      this.addLog('warn', 'Nota del navegador: Esta página está en HTTPS y puede bloquear ws://127.0.0.1.');
    }

    try {
      const ws = new WebSocket(targetUrl);
      if (generation !== this.activeGeneration) {
        try { ws.close(); } catch {}
        return false;
      }
      this.ws = ws;

      const handshakeTotalMs = this.opts.connectTimeoutMs + this.opts.authTimeoutMs;
      const connectedPromise = new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          if (generation !== this.activeGeneration) {
            resolve(false);
            return;
          }
          this.resolveHandshake(generation, false);
          this.handleRecoverableFailure(generation, 'OBS no completó el handshake dentro del tiempo límite.', 'OBS_HANDSHAKE_TIMEOUT');
          try { ws.close(); } catch {}
        }, handshakeTotalMs);
        this.handshake = { generation, resolve, timer };
      });

      this.connectTimer = setTimeout(() => {
        if (generation !== this.activeGeneration) return;
        if (this.connectionState === 'CONNECTING') {
          const errMsg = `Tiempo de espera agotado al conectar a ${targetUrl}. Verifique que OBS Studio esté abierto con WebSocket activo.`;
          this.addLog('warn', errMsg);
          this.resolveHandshake(generation, false);
          this.handleRecoverableFailure(generation, errMsg, 'OBS_CONNECT_TIMEOUT');
          try { ws.close(); } catch {}
        }
      }, this.opts.connectTimeoutMs);

      ws.onopen = () => {
        if (generation !== this.activeGeneration || this.ws !== ws) return;
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        this.addLog('info', `Socket abierto con OBS (gen #${generation}). Esperando Hello (OpCode 0)...`);
        // Start auth/Hello deadline
        this.authTimer = setTimeout(() => {
          if (generation !== this.activeGeneration || this.ws !== ws) return;
          if (this.connectionState === 'CONNECTING' || this.connectionState === 'AUTHENTICATING') {
            this.resolveHandshake(generation, false);
            this.handleRecoverableFailure(generation, 'Tiempo de espera agotado durante la autenticación OBS.', 'OBS_AUTH_TIMEOUT');
            try { ws.close(); } catch {}
          }
        }, this.opts.authTimeoutMs);
      };

      ws.onerror = () => {
        if (generation !== this.activeGeneration || this.ws !== ws) return;
        let detail = `Error de transporte al conectar con OBS Studio en ${targetUrl}.`;
        if (isHttps && targetUrl.startsWith('ws://')) {
          detail += ' Bloqueado por política de contenido mixto (HTTPS -> ws://).';
        }
        this.addLog('error', detail);
        // Close socket cleanly; onclose drives FSM & backoff without double-counting
        try { ws.close(); } catch {}
      };

      ws.onclose = (event) => {
        // Strict generation isolation: stale sockets NEVER mutate active session state
        if (generation !== this.activeGeneration || this.ws !== ws) return;
        this.ws = null;
        this.clearSessionTimers();
        this.stopStatsPolling();
        this.statsInFlight = false;
        this.syncInFlight = null;
        this.graph.stale = true;
        this.graph.synchronized = false;
        if (this.activeTransitionGuard) {
          this.activeTransitionGuard.foreignEventDetected = true;
          this.activeTransitionGuard.lastForeignEventType = 'socket_closed';
        }
        this.notifyGuardianInvalidate('obs_socket_closed');

        this.resolveHandshake(generation, false);
        this.rejectAllPendingRequests('Conexión con OBS cerrada.', true);

        if (this.manualDisconnect || this.connectionState === 'STOPPING') {
          this.transitionState('DISCONNECTED', null, null);
          return;
        }

        const classified = classifyCloseCode(event?.code ?? 0, event?.reason);
        this.addLog(classified.shouldRetry ? 'warn' : 'error', classified.message);

        if (!classified.shouldRetry) {
          // Permanent error (e.g. 4009 AuthenticationFailed or 4010 UnsupportedRpcVersion): NEVER auto-retry
          this.clearReconnectTimer();
          this.transitionState(classified.targetState, classified.message, classified.errorCode);
          return;
        }

        this.handleRecoverableFailure(generation, classified.message, classified.errorCode);
      };

      ws.onmessage = async (event) => {
        if (generation !== this.activeGeneration || this.ws !== ws) return;
        const validated = validateIncomingObsFrame(event?.data);
        if (!validated.ok) {
          this.addLog('warn', `Trama OBS descartada (${validated.code}): ${validated.reason}`);
          this.lastErrorCode = validated.code;
          return;
        }
        try {
          await this.handleMessage(generation, ws, validated.op, validated.d);
        } catch (err: any) {
          if (generation !== this.activeGeneration) return;
          this.addLog('error', `Error interno procesando mensaje OBS: ${err?.message || 'desconocido'}`);
        }
      };

      return await connectedPromise;
    } catch (err: any) {
      if (generation !== this.activeGeneration) return false;
      this.handleRecoverableFailure(generation, err?.message || 'Error de conexión OBS', 'OBS_SOCKET_INIT_ERROR');
      return false;
    }
  }

  private handleRecoverableFailure(generation: number, message: string, errorCode: string) {
    if (generation !== this.activeGeneration) return;
    this.clearSessionTimers();
    this.stopStatsPolling();

    if (this.manualDisconnect || !this.config.autoConnect) {
      this.transitionState('DISCONNECTED', message, errorCode);
      return;
    }

    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.opts.circuitBreakerThreshold) {
      this.circuitOpenUntilMs = Date.now() + this.opts.circuitCooldownMs;
      this.transitionState(
        'CIRCUIT_OPEN',
        `Circuito abierto tras ${this.consecutiveFailures} fallos consecutivos (${message}). Reintentos pausados.`,
        'OBS_CIRCUIT_OPEN',
      );
      this.addLog('warn', `Circuit breaker abierto por ${Math.round(this.opts.circuitCooldownMs / 1000)}s para evitar tormenta de reconexión.`);
      this.scheduleReconnect(generation, this.opts.circuitCooldownMs);
      return;
    }

    this.reconnectAttempts += 1;
    const base = Math.min(
      this.opts.reconnectMaxDelayMs,
      this.opts.reconnectBaseDelayMs * Math.pow(2, Math.max(0, this.consecutiveFailures - 1)),
    );
    const jitterSpan = base * this.opts.jitterRatio;
    const jitterOffset = (this.opts.randomFn() * 2 - 1) * jitterSpan;
    const delayMs = Math.max(100, Math.round(base + jitterOffset));

    this.transitionState('RECONNECTING', message, errorCode);
    this.addLog('info', `Reconexión programada en ${delayMs} ms (intento #${this.reconnectAttempts}).`);
    this.scheduleReconnect(generation, delayMs);
  }

  private scheduleReconnect(sourceGeneration: number, delayMs: number) {
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (sourceGeneration !== this.activeGeneration || this.manualDisconnect || !this.config.autoConnect) {
        return;
      }
      if (this.connectionState === 'CIRCUIT_OPEN') {
        this.consecutiveFailures = 0;
        this.circuitOpenUntilMs = null;
      }
      void this.openConnectionGeneration(true);
    }, delayMs);
  }

  // ---------------------------------------------------------------------------
  // OBS WebSocket v5 Message Handling (04.2, 04.4)
  // ---------------------------------------------------------------------------

  private async handleMessage(generation: number, ws: WebSocket, op: number, d: Record<string, any>) {
    if (generation !== this.activeGeneration || this.ws !== ws) return;

    switch (op) {
      case OBS_WS_OP.Hello: {
        const parsedHello = validateHelloPayload(d);
        if (!parsedHello.ok) {
          this.addLog('error', parsedHello.reason);
          this.resolveHandshake(generation, false);
          this.clearSessionTimers();
          this.ws = null;
          const targetState: OBSConnectionState = parsedHello.code === 'UNSUPPORTED_RPC_VERSION' ? 'INCOMPATIBLE' : 'DEGRADED';
          this.transitionState(targetState, parsedHello.reason, parsedHello.code);
          try { ws.close(1002, parsedHello.code); } catch {}
          return;
        }

        const { obsWebSocketVersion, rpcVersion, authentication } = parsedHello.hello;
        this.status.obsWebSocketVersion = obsWebSocketVersion;
        this.status.rpcVersion = rpcVersion;
        this.status.handshakeStage = 'received_hello';
        this.transitionState('AUTHENTICATING', null, null);
        this.addLog('info', `OBS Hello validado: RPC v${rpcVersion}, obs-websocket v${obsWebSocketVersion}.`);

        let authResponse: string | undefined;
        if (authentication) {
          this.addLog('info', 'OBS requiere autenticación challenge-response SHA-256...');
          const authResult = await this.credentials.computeAuthResponse(authentication.challenge, authentication.salt);
          // Critical generation guard AFTER async await! Stale auth must NEVER touch replacement socket.
          if (generation !== this.activeGeneration || this.ws !== ws) return;
          if (!authResult.ok) {
            this.addLog('warn', 'OBS requiere contraseña y no hay ninguna configurada en el almacén seguro.');
          } else {
            authResponse = authResult.authResponse;
          }
        }

        const identifyPayload: Record<string, any> = {
          op: OBS_WS_OP.Identify,
          d: {
            rpcVersion: OBS_WS_SUPPORTED_RPC_VERSION,
            eventSubscriptions: OBS_WS_OPERATIONAL_SUBSCRIPTIONS,
          },
        };
        if (authResponse) {
          identifyPayload.d.authentication = authResponse;
        }
        this.sendRaw(generation, ws, identifyPayload);
        break;
      }

      case OBS_WS_OP.Identified: {
        if (typeof d.negotiatedRpcVersion !== 'number' || d.negotiatedRpcVersion !== OBS_WS_SUPPORTED_RPC_VERSION) {
          const msg = `OBS negoció rpcVersion=${String(d.negotiatedRpcVersion)} incompatible.`;
          this.addLog('error', msg);
          this.resolveHandshake(generation, false);
          this.clearSessionTimers();
          this.ws = null;
          this.transitionState('INCOMPATIBLE', msg, 'UNSUPPORTED_RPC_VERSION');
          try { ws.close(1002, 'UNSUPPORTED_RPC_VERSION'); } catch {}
          return;
        }

        if (this.authTimer) {
          clearTimeout(this.authTimer);
          this.authTimer = null;
        }
        this.consecutiveFailures = 0;
        this.reconnectAttempts = 0;
        this.circuitOpenUntilMs = null;
        this.connectedAtMs = Date.now();
        this.status.isSimulated = false;

        this.transitionState('IDENTIFIED', null, null);
        this.resolveHandshake(generation, true);
        this.addLog('success', `Sesión autenticada con OBS Studio (gen #${generation}). Iniciando reconciliación de estado...`);

        // Read-only initial synchronization; NEVER replays commands from previous sessions
        await this.syncWithOBS(generation);
        if (generation !== this.activeGeneration || this.ws !== ws) return;
        this.startStatsPolling(generation);
        break;
      }

      case OBS_WS_OP.RequestResponse: {
        const requestId = typeof d.requestId === 'string' ? d.requestId : '';
        const pending = this.pendingRequests.get(requestId);
        if (!pending) return;
        // Never allow cross-session response resolution
        if (pending.generation !== generation) return;

        clearTimeout(pending.timeout);
        this.pendingRequests.delete(requestId);

        const latency = Math.max(0, Date.now() - pending.createdAt);
        this.lastRequestLatencyMs = latency;

        const statusObj = d.requestStatus;
        if (statusObj && statusObj.result === true) {
          this.lastSuccessfulRequestAtMs = Date.now();
          if (pending.sensitive) {
            this.uncertainCommands.delete(pending.requestType);
            this.lastCommandOutcome = {
              requestType: pending.requestType,
              outcome: 'COMMAND_ACKNOWLEDGED',
              at: new Date().toISOString(),
            };
          }
          pending.resolve(d.responseData || {});
        } else {
          const code = statusObj?.code ?? 'desconocido';
          const comment = statusObj?.comment || `OBS Error ${code}`;
          if (pending.sensitive) {
            this.lastCommandOutcome = {
              requestType: pending.requestType,
              outcome: 'COMMAND_REJECTED',
              at: new Date().toISOString(),
            };
          }
          this.addLog('error', `Error en petición OBS ${d.requestType || pending.requestType}: ${comment}`);
          const rpcError = new Error(comment) as Error & { obsStatusCode?: number };
          if (typeof statusObj?.code === 'number') {
            rpcError.obsStatusCode = statusObj.code;
          }
          pending.reject(rpcError);
        }
        break;
      }

      case OBS_WS_OP.Event: {
        if (typeof d.eventType !== 'string' || !d.eventType) return;
        this.lastEventAtMs = Date.now();
        const eventData = d.eventData && typeof d.eventData === 'object' ? d.eventData : {};
        this.handleOBSEvent(generation, d.eventType, eventData);
        break;
      }

      default:
        break;
    }
  }

  // ---------------------------------------------------------------------------
  // Event-Driven State Synchronization & Invalidation (04.10)
  // ---------------------------------------------------------------------------

  private observeTransitionGuardEvent(generation: number, eventType: string, eventData: Record<string, any>) {
    const guard = this.activeTransitionGuard;
    if (!guard || guard.generation !== generation || guard.clientSessionId !== this.clientSessionId) return;

    if (eventType === 'CurrentSceneTransitionChanged') {
      const nextName = typeof eventData.transitionName === 'string' ? eventData.transitionName : null;
      if (
        guard.expectedSelfTransitionName !== null
        && nextName === guard.expectedSelfTransitionName
        && guard.selfTransitionRevisionCount === 0
      ) {
        guard.selfTransitionRevisionCount += 1;
        return;
      }
      guard.foreignEventDetected = true;
      guard.lastForeignEventType = eventType;
      return;
    }

    switch (eventType) {
      case 'CurrentProgramSceneChanged':
      case 'CurrentPreviewSceneChanged':
      case 'SceneTransitionStarted':
      case 'SceneTransitionEnded':
      case 'CurrentSceneTransitionDurationChanged':
      case 'SceneTransitionListChanged':
      case 'StudioModeStateChanged':
      case 'CurrentSceneCollectionChanged':
      case 'CurrentProfileChanged':
      case 'VideoSettingsChanged':
      case 'InputNameChanged':
      case 'InputRemoved':
      case 'InputSettingsChanged':
      case 'SceneListChanged':
      case 'SceneNameChanged':
      case 'SceneItemCreated':
      case 'SceneItemRemoved':
      case 'SceneItemListReindexed':
      case 'SceneItemEnableStateChanged':
      case 'ExitStarted':
        guard.foreignEventDetected = true;
        guard.lastForeignEventType = eventType;
        break;
      default:
        break;
    }
  }

  private handleOBSEvent(generation: number, eventType: string, eventData: Record<string, any>) {
    if (generation !== this.activeGeneration) return;

    // 10A-R5: Observe foreign operational events immediately (even if a background sync is in flight)
    // so intermediate round-trips (e.g. Preview A -> B -> A) or external transitions can never go unseen.
    this.observeTransitionGuardEvent(generation, eventType, eventData);

    // Buffer events received mid-synchronization so initial snapshot never silently misses a change
    if (this.syncInFlight) {
      this.bufferedEventsDuringSync.push({ eventType, eventData });
      return;
    }

    switch (eventType) {
      case 'CurrentProgramSceneChanged':
        if (typeof eventData.sceneName === 'string' && eventData.sceneName) {
          this.sceneEvents.currentProgramScene += 1;
          this.status.currentProgramScene = eventData.sceneName;
          this.graph.currentProgramScene = eventData.sceneName;
          if (typeof eventData.sceneUuid === 'string' && eventData.sceneUuid) {
            this.graph.sceneUuids = { ...(this.graph.sceneUuids ?? {}), [eventData.sceneName]: eventData.sceneUuid };
          }
          this.graph.transitionInProgress = false;
          this.graph.revision += 1;
          this.addLog('info', `Escena al Aire cambiada a: ${eventData.sceneName}`);
          this.notify();
        }
        break;

      case 'CurrentPreviewSceneChanged':
        if (typeof eventData.sceneName === 'string' && eventData.sceneName) {
          this.sceneEvents.currentPreviewScene += 1;
          this.status.currentPreviewScene = eventData.sceneName;
          this.graph.currentPreviewScene = eventData.sceneName;
          if (typeof eventData.sceneUuid === 'string' && eventData.sceneUuid) {
            this.graph.sceneUuids = { ...(this.graph.sceneUuids ?? {}), [eventData.sceneName]: eventData.sceneUuid };
          }
          this.graph.revision += 1;
          this.addLog('info', `Escena en Preview cambiada a: ${eventData.sceneName}`);
          this.notify();
        }
        break;

      case 'SceneTransitionStarted':
        // During an active transition, Program visibility is ambiguous -> UNKNOWN until ended
        this.graph.transitionInProgress = true;
        this.graph.revision += 1;
        this.notify();
        break;

      case 'SceneTransitionEnded':
        this.graph.transitionInProgress = false;
        this.graph.revision += 1;
        this.notify();
        break;

      case 'CurrentSceneTransitionChanged':
        if (typeof eventData.transitionName === 'string') {
          this.status.currentTransitionName = eventData.transitionName;
          this.graph.currentTransitionName = eventData.transitionName;
          this.graph.revision += 1;
          this.notify();
        }
        break;

      case 'CurrentSceneTransitionDurationChanged':
        if (typeof eventData.transitionDuration === 'number' && Number.isFinite(eventData.transitionDuration)) {
          this.graph.currentTransitionDurationMs = Math.round(eventData.transitionDuration);
          this.graph.revision += 1;
          this.notify();
        }
        break;

      case 'SceneTransitionListChanged':
        void this.fetchTransitions().catch(() => undefined);
        break;

      case 'VirtualcamStateChanged':
        if (typeof eventData.outputActive === 'boolean') {
          this.status.virtualCamActive = eventData.outputActive;
          this.graph.virtualCamActive = eventData.outputActive;
          this.uncertainCommands.delete('StartVirtualCam');
          this.uncertainCommands.delete('StopVirtualCam');
          this.uncertainCommands.delete('ToggleVirtualCam');
          this.addLog('info', `Cámara Virtual de OBS: ${this.status.virtualCamActive ? 'ACTIVADA' : 'DETENIDA'}`);
          this.notify();
        }
        break;

      case 'StreamStateChanged':
        if (typeof eventData.outputActive !== 'boolean') {
          this.graph.streamActive = null;
          this.invalidateAndScheduleResync(generation, 'MalformedStreamStateEvent');
          break;
        }
        this.status.streamActive = eventData.outputActive;
        this.graph.streamActive = eventData.outputActive;
        if (!this.status.streamActive) {
          this.streamReconnecting = false;
          this.bitrateEngine.reset('Transmisión detenida');
        }
        this.uncertainCommands.delete('StartStream');
        this.uncertainCommands.delete('StopStream');
        this.uncertainCommands.delete('ToggleStream');
        this.addLog('info', `Emisión en Directo (Stream): ${this.status.streamActive ? 'AL AIRE' : 'DETENIDA'}`);
        this.notify();
        break;

      case 'RecordStateChanged':
        if (typeof eventData.outputActive === 'boolean') {
          this.status.recordingActive = eventData.outputActive;
          this.graph.recordingActive = eventData.outputActive;
          this.uncertainCommands.delete('StartRecord');
          this.uncertainCommands.delete('StopRecord');
          this.uncertainCommands.delete('ToggleRecord');
          this.addLog('info', `Grabación Local de OBS: ${this.status.recordingActive ? 'GRABANDO' : 'DETENIDA'}`);
          this.notify();
        }
        break;

      case 'StudioModeStateChanged':
        if (typeof eventData.studioModeEnabled === 'boolean') {
          this.status.studioMode = eventData.studioModeEnabled;
          this.graph.studioMode = eventData.studioModeEnabled;
          this.graph.revision += 1;
          this.addLog('info', `Modo Estudio de OBS: ${this.status.studioMode ? 'ACTIVADO' : 'DESACTIVADO'}`);
          this.notify();
        } else {
          this.graph.studioMode = null;
          this.invalidateAndScheduleResync(generation, 'MalformedStudioModeEvent');
        }
        break;

      case 'SceneItemEnableStateChanged':
        if (typeof eventData.sceneName === 'string' && typeof eventData.sceneItemId === 'number') {
          this.applySceneItemToggle(generation, eventData.sceneName, eventData.sceneItemId, Boolean(eventData.sceneItemEnabled));
        }
        break;

      case 'InputMuteStateChanged':
        if (typeof eventData.inputName === 'string' && typeof eventData.inputMuted === 'boolean') {
          this.audioHealthEngine.updateMute(eventData.inputName, eventData.inputMuted, nowMonotonicMs());
          this.notify();
        }
        break;

      case 'InputVolumeChanged':
        if (typeof eventData.inputName === 'string') {
          this.audioHealthEngine.updateVolume(
            eventData.inputName,
            typeof eventData.inputVolumeMul === 'number' ? eventData.inputVolumeMul : null,
            typeof eventData.inputVolumeDb === 'number' ? eventData.inputVolumeDb : null,
            nowMonotonicMs(),
          );
          this.notify();
        }
        break;

      case 'InputVolumeMeters':
        if (Array.isArray(eventData.inputs)) {
          const changed = this.audioHealthEngine.ingestVolumeMeters(
            eventData.inputs,
            nowMonotonicMs(),
            Boolean(this.status.streamActive),
          );
          if (changed) this.notify();
        }
        break;

      // Structural invalidations: immediately mark state UNKNOWN/stale and resync (read-only)
      case 'CurrentSceneCollectionChanged':
      case 'CurrentProfileChanged':
      case 'VideoSettingsChanged':
      case 'SceneListChanged':
      case 'SceneNameChanged':
      case 'SceneItemCreated':
      case 'SceneItemRemoved':
      case 'SceneItemListReindexed':
      case 'InputNameChanged':
      case 'InputRemoved':
      case 'InputSettingsChanged':
        if (eventType === 'CurrentProfileChanged' || eventType === 'VideoSettingsChanged' || eventType === 'CurrentSceneCollectionChanged') {
          this.graph.videoSettings = null;
          this.graph.videoSettingsStatus = 'UNVERIFIED';
          this.graph.videoSettingsReason = `Invalidado por ${eventType}; releyendo GetVideoSettings`;
          this.status.videoSettings = null;
          this.status.videoSettingsStatus = 'UNVERIFIED';
          this.status.videoSettingsReason = this.graph.videoSettingsReason;
        }
        if (eventType === 'InputRemoved' && typeof eventData.inputName === 'string') {
          this.audioHealthEngine.handleInputRemoved(eventData.inputName, nowMonotonicMs());
        }
        this.invalidateAndScheduleResync(generation, eventType);
        break;

      case 'ExitStarted':
        this.addLog('warn', 'OBS Studio anunció inicio de cierre (ExitStarted).');
        this.graph.stale = true;
        this.notify();
        break;

      default:
        // Unknown events are safely ignored without crashing
        break;
    }
  }

  private applySceneItemToggle(generation: number, sceneName: string, sceneItemId: number, enabled: boolean) {
    // If toggled item is a group or nested scene, effective visibility of children changed -> full resync
    const sceneDetailed = this.graph.detailedByScene[sceneName];
    const toggledItem = sceneDetailed?.find((it) => it.sceneItemId === sceneItemId && it.containerPath.length === 1);
    const isGroupOrNestedContainer =
      Boolean(toggledItem?.isGroup)
      || toggledItem?.sourceType === 'OBS_SOURCE_TYPE_SCENE'
      || Boolean(this.graph.groupItems[sceneName]);

    this.updateSourceState(sceneName, sceneItemId, enabled);

    if (isGroupOrNestedContainer) {
      this.invalidateAndScheduleResync(generation, 'ContainerEnableStateChanged');
    }
  }

  private invalidateAndScheduleResync(generation: number, reason: string) {
    if (generation !== this.activeGeneration) return;
    this.cancelEvidenceTimers();
    this.lastCriticalVerifyAtMs = null;
    this.graph.stale = true;
    this.graph.synchronized = false;
    this.graph.programSourcesVerifiedAt = null;
    this.status.stateSynchronized = false;
    this.status.operationallyReady = false;
    if (this.connectionState === 'READY') {
      this.transitionState('DEGRADED', `Estado OBS invalidado (${reason}); reconciliando...`, 'OBS_STATE_INVALIDATED');
    } else {
      this.notify();
    }
    this.notifyGuardianInvalidate(`obs_${reason}`);

    if (this.resyncDebounceTimer) {
      clearTimeout(this.resyncDebounceTimer);
    }
    this.resyncDebounceTimer = setTimeout(() => {
      this.resyncDebounceTimer = null;
      if (!this.hasActiveControl(generation)) return;
      this.addLog('info', `Reconciliando estado OBS tras evento ${reason}...`);
      void this.syncWithOBS(generation);
    }, 30);
  }

  // ---------------------------------------------------------------------------
  // Request Transport & Safe Dispatch (04.4, 04.11)
  // ---------------------------------------------------------------------------

  private sendRaw(generation: number, ws: WebSocket, data: unknown) {
    if (generation !== this.activeGeneration || this.ws !== ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  public sendRequest<T = any>(requestType: string, requestData?: Record<string, any>, options?: { timeoutMs?: number }): Promise<T> {
    return new Promise((resolve, reject) => {
      const generation = this.activeGeneration;
      const ws = this.ws;
      const authReady = this.connectionState === 'IDENTIFIED'
        || this.connectionState === 'SYNCHRONIZING'
        || this.connectionState === 'READY'
        || this.connectionState === 'DEGRADED';

      if (!ws || ws.readyState !== WebSocket.OPEN || !authReady) {
        reject(new Error('OBS está desconectado. No se envió la acción.'));
        return;
      }

      if (this.pendingRequests.size >= this.opts.maxPendingRequests) {
        reject(new Error(`Límite de solicitudes OBS simultáneas alcanzado (${this.opts.maxPendingRequests}).`));
        return;
      }

      const sensitive = SENSITIVE_OBS_MUTATION_REQUESTS.has(requestType);
      if (sensitive && this.uncertainCommands.has(requestType)) {
        reject(new Error(`Resultado previo de ${requestType} desconocido tras desconexión; sincroniza el estado de OBS antes de repetir la acción.`));
        return;
      }

      const requestId = generateId('req');
      const createdAt = Date.now();
      const timeoutMs = options?.timeoutMs ?? this.opts.requestTimeoutMs;
      const deadline = createdAt + timeoutMs;

      const timeout = setTimeout(() => {
        const entry = this.pendingRequests.get(requestId);
        if (!entry || entry.generation !== generation) return;
        this.pendingRequests.delete(requestId);
        if (entry.sensitive) {
          this.uncertainCommands.add(entry.requestType);
          this.lastCommandOutcome = {
            requestType: entry.requestType,
            outcome: 'OUTCOME_UNKNOWN',
            at: new Date().toISOString(),
          };
        }
        this.addLog('error', `Tiempo de espera agotado para petición OBS: ${requestType}`);
        reject(new Error(`Timeout en petición ${requestType}`));
      }, timeoutMs);

      this.pendingRequests.set(requestId, {
        requestId,
        requestType,
        generation,
        sensitive,
        createdAt,
        deadline,
        resolve,
        reject,
        timeout,
      });

      if (sensitive) {
        this.lastCommandOutcome = {
          requestType,
          outcome: 'COMMAND_SENT',
          at: new Date().toISOString(),
        };
      }

      this.sendRaw(generation, ws, {
        op: OBS_WS_OP.Request,
        d: {
          requestType,
          requestId,
          requestData: requestData || {},
        },
      });
    });
  }

  public async dispatchSafeCommand<T = any>(
    requestType: string,
    requestData?: Record<string, any>,
    options?: { requireReady?: boolean },
  ): Promise<OBSCommandDispatchResult<T>> {
    const generation = this.activeGeneration;
    if (options?.requireReady && this.connectionState !== 'READY') {
      return {
        requestId: '',
        requestType,
        generation,
        outcome: 'COMMAND_REJECTED',
        error: `OBS no está en estado READY (actual: ${this.connectionState}).`,
      };
    }

    try {
      const data = await this.sendRequest<T>(requestType, requestData);
      this.lastCommandOutcome = {
        requestType,
        outcome: 'STATE_CONFIRMED',
        at: new Date().toISOString(),
      };
      return {
        requestId: generateId('ack'),
        requestType,
        generation,
        outcome: 'STATE_CONFIRMED',
        data,
      };
    } catch (err: any) {
      const outcome: OBSCommandOutcome = this.uncertainCommands.has(requestType) ? 'OUTCOME_UNKNOWN' : 'COMMAND_REJECTED';
      return {
        requestId: '',
        requestType,
        generation,
        outcome,
        error: err?.message || 'Error ejecutando comando OBS',
      };
    }
  }

  // ---------------------------------------------------------------------------
  // Read-Only State Synchronization (04.9, 04.10)
  // ---------------------------------------------------------------------------

  public async fetchTransitions(): Promise<string[]> {
    const data = await this.sendRequest<{ transitions?: { transitionName: string }[]; currentSceneTransitionName?: string }>('GetSceneTransitionList');
    const names = (data.transitions || [])
      .map((item) => item.transitionName)
      .filter((name): name is string => typeof name === 'string' && name.length > 0);
    const uniqueNames = [...new Set(names)];
    this.status.availableTransitions = uniqueNames;
    this.status.currentTransitionName = data.currentSceneTransitionName;
    this.graph.availableTransitions = uniqueNames;
    this.graph.currentTransitionName = data.currentSceneTransitionName ?? null;
    this.notify();
    return uniqueNames;
  }

  public async syncWithOBS(expectedGeneration?: number): Promise<OBSSyncOutcome> {
    const generation = expectedGeneration ?? this.activeGeneration;
    if (generation !== this.activeGeneration) {
      return {
        ok: false,
        generation,
        clientSessionId: this.clientSessionId,
        connectionState: this.connectionState,
        graphComplete: false,
        programScene: this.graph.currentProgramScene,
        sceneCount: this.graph.scenes.length,
        incompleteContainers: [...this.graph.incompleteContainers],
        optionalWarnings: [...(this.graph.optionalWarnings ?? [])],
        rpcErrorCount: 0,
        durationMs: 0,
        error: 'Generación OBS obsoleta',
      };
    }
    if (this.syncInFlight) return await this.syncInFlight;

    const controlSocket = this.ws;
    const stillCurrent = () => this.ws === controlSocket && this.hasActiveControl(generation);
    const syncStartMono = nowMonotonicMs();
    const task: Promise<OBSSyncOutcome> = (async () => {
      if (this.connectionState === 'IDENTIFIED' || this.connectionState === 'READY' || this.connectionState === 'DEGRADED') {
        this.transitionState('SYNCHRONIZING', null, null);
      }

      try {
        const reconciled = await reconcileOBSGraph(
          {
            getVersion: () => this.sendRequest('GetVersion'),
            getSceneList: () => this.sendRequest('GetSceneList'),
            getSceneItemList: (sceneName) => this.sendRequest('GetSceneItemList', { sceneName }),
            getGroupSceneItemList: (sceneName) => this.sendRequest('GetGroupSceneItemList', { sceneName }),
            getInputSettings: (inputName) => this.sendRequest('GetInputSettings', { inputName }),
            getSceneTransitionList: () => this.sendRequest('GetSceneTransitionList'),
            getCurrentSceneTransition: () => this.sendRequest('GetCurrentSceneTransition'),
            getSceneCollectionList: () => this.sendRequest('GetSceneCollectionList'),
            getStudioModeEnabled: () => this.sendRequest('GetStudioModeEnabled'),
            getStreamStatus: () => this.sendRequest('GetStreamStatus'),
            getRecordStatus: () => this.sendRequest('GetRecordStatus'),
            getVirtualCamStatus: () => this.sendRequest('GetVirtualCamStatus'),
            getVideoSettings: () => this.sendRequest('GetVideoSettings'),
          },
          generation,
          this.graph.revision,
          stillCurrent,
        );

        if (!stillCurrent()) {
          return {
            ok: false,
            generation,
            clientSessionId: this.clientSessionId,
            connectionState: this.connectionState,
            graphComplete: false,
            programScene: '',
            sceneCount: 0,
            incompleteContainers: [],
            optionalWarnings: [],
            rpcErrorCount: 0,
            durationMs: Math.max(0, Math.round(nowMonotonicMs() - syncStartMono)),
            error: 'Sesión OBS reemplazada durante la reconciliación',
          };
        }

        this.graph = reconciled;
        if (reconciled.obsVersion) this.status.obsVersion = reconciled.obsVersion;
        this.status.videoSettings = reconciled.videoSettings ?? null;
        this.status.videoSettingsStatus = reconciled.videoSettingsStatus ?? 'UNVERIFIED';
        this.status.videoSettingsReason = reconciled.videoSettingsReason ?? null;
        if (reconciled.currentProgramScene) this.status.currentProgramScene = reconciled.currentProgramScene;
        if (reconciled.currentPreviewScene) this.status.currentPreviewScene = reconciled.currentPreviewScene;
        if (reconciled.scenes.length > 0) this.status.scenes = reconciled.scenes;
        this.status.availableTransitions = reconciled.availableTransitions;
        this.status.currentTransitionName = reconciled.currentTransitionName ?? undefined;
        if (reconciled.studioMode !== null) this.status.studioMode = reconciled.studioMode;
        if (reconciled.streamActive !== null) this.status.streamActive = reconciled.streamActive;
        if (reconciled.recordingActive !== null) this.status.recordingActive = reconciled.recordingActive;
        if (reconciled.virtualCamActive !== null) this.status.virtualCamActive = reconciled.virtualCamActive;

        await this.queryStats(generation);
        if (!stillCurrent()) {
          return {
            ok: false,
            generation,
            clientSessionId: this.clientSessionId,
            connectionState: this.connectionState,
            graphComplete: false,
            programScene: '',
            sceneCount: 0,
            incompleteContainers: [],
            optionalWarnings: [],
            rpcErrorCount: 0,
            durationMs: Math.max(0, Math.round(nowMonotonicMs() - syncStartMono)),
            error: 'Sesión OBS reemplazada tras queryStats',
          };
        }

        const durationMs = Math.max(0, Math.round(nowMonotonicMs() - syncStartMono));
        const stamp = reconciled.syncedAt;
        if (reconciled.graphComplete && (stamp === null || Date.now() - stamp > OBS_EVIDENCE_TTL_MS)) {
          reconciled.graphComplete = false;
          reconciled.incompleteContainers.push('expired');
        }
        if (reconciled.graphComplete && stamp !== null) {
          this.uncertainCommands.clear();
          this.lastFullReconciledAtMs = stamp;
          this.lastCriticalVerifyAtMs = stamp;
          this.armEvidenceExpiry(generation, stamp);
        } else {
          this.lastCriticalVerifyAtMs = null;
          reconciled.synchronized = false;
          reconciled.stale = true;
        }
        const outcome: OBSSyncOutcome = {
          ok: reconciled.graphComplete,
          generation,
          clientSessionId: this.clientSessionId,
          connectionState: reconciled.graphComplete ? 'READY' : 'DEGRADED',
          graphComplete: reconciled.graphComplete,
          programScene: reconciled.currentProgramScene,
          sceneCount: reconciled.scenes.length,
          incompleteContainers: [...reconciled.incompleteContainers],
          optionalWarnings: [...(reconciled.optionalWarnings ?? [])],
          rpcErrorCount: reconciled.rpcErrors?.length ?? 0,
          durationMs,
          ...(reconciled.graphComplete ? {} : { error: `Reconciliación incompleta: ${reconciled.incompleteContainers.join(', ') || 'sin escena Program'}` }),
        };
        this.lastSyncOutcome = outcome;

        if (reconciled.graphComplete) {
          const warnNote = outcome.optionalWarnings.length > 0 ? ` (opcionales N/D: ${outcome.optionalWarnings.join(', ')})` : '';
          this.addLog('success', `Reconciliación OBS completa en ${durationMs} ms (gen #${generation}, Program="${reconciled.currentProgramScene}", ${reconciled.scenes.length} escenas)${warnNote}.`);
        } else {
          this.addLog('warn', `Reconciliación OBS incompleta en ${durationMs} ms (gen #${generation}, contenedores pendientes: ${reconciled.incompleteContainers.join(', ') || 'Program vacío'}).`);
        }

        this.transitionState(reconciled.graphComplete ? 'READY' : 'DEGRADED', outcome.error ?? null, reconciled.graphComplete ? null : 'OBS_GRAPH_INCOMPLETE');
        if (!reconciled.graphComplete) {
          this.cancelEvidenceTimers();
          this.notifyGuardianInvalidate('obs_graph_incomplete');
          this.scheduleGraphRecovery(generation);
        }
        return outcome;
      } catch (err: any) {
        const durationMs = Math.max(0, Math.round(nowMonotonicMs() - syncStartMono));
        const errMsg = err?.message || 'error';
        if (!stillCurrent()) {
          return {
            ok: false,
            generation,
            clientSessionId: this.clientSessionId,
            connectionState: this.connectionState,
            graphComplete: false,
            programScene: '',
            sceneCount: 0,
            incompleteContainers: [],
            optionalWarnings: [],
            rpcErrorCount: 1,
            durationMs,
            error: errMsg,
          };
        }
        this.graph.stale = true;
        this.graph.synchronized = false;
        this.lastCriticalVerifyAtMs = null;
        const outcome: OBSSyncOutcome = {
          ok: false,
          generation,
          clientSessionId: this.clientSessionId,
          connectionState: this.status.authenticated ? 'DEGRADED' : this.connectionState,
          graphComplete: false,
          programScene: this.graph.currentProgramScene,
          sceneCount: this.graph.scenes.length,
          incompleteContainers: [...this.graph.incompleteContainers],
          optionalWarnings: [...(this.graph.optionalWarnings ?? [])],
          rpcErrorCount: 1,
          durationMs,
          error: errMsg,
        };
        this.lastSyncOutcome = outcome;
        if (this.status.authenticated) {
          this.transitionState('DEGRADED', `Sincronización OBS incompleta: ${errMsg}`, 'OBS_SYNC_FAILED');
        }
        this.cancelEvidenceTimers();
        this.notifyGuardianInvalidate('obs_sync_failed');
        this.scheduleGraphRecovery(generation);
        this.addLog('warn', `Reconciliación OBS fallida en ${durationMs} ms (gen #${generation}): ${errMsg}`);
        return outcome;
      }
    })();

    this.syncInFlight = task;
    try {
      return await task;
    } finally {
      if (this.syncInFlight === task) {
        this.syncInFlight = null;
      }
      // 09F-R1: Drain buffered events FIRST so any structural invalidation arriving mid-reconciliation
      // supersedes this snapshot BEFORE notifyGuardianReconciled can falsely emit OBS_VISIBILITY_CONFIRMED.
      if (generation === this.activeGeneration && this.bufferedEventsDuringSync.length > 0) {
        const queued = this.bufferedEventsDuringSync.splice(0, this.bufferedEventsDuringSync.length);
        for (const ev of queued) {
          this.handleOBSEvent(generation, ev.eventType, ev.eventData);
        }
      }
      // 09D.2 / 09F — Notify reconciled ONLY when the active generation reached full READY + synchronized + complete graph.
      if (
        this.hasActiveControl(generation)
        && this.connectionState === 'READY'
        && this.graph.synchronized
        && !this.graph.stale
        && this.graph.graphComplete
      ) {
        this.notifyGuardianReconciled(generation);
      }
    }
  }

  private updateSourceState(sceneName: string, sceneItemId: number, enabled: boolean, isGroupContainer = false) {
    const isGroup = isGroupContainer || Boolean(this.graph.groupItems[sceneName]);
    if (isGroup) {
      if (this.graph.groupItems[sceneName]) {
        this.graph.groupItems[sceneName] = this.graph.groupItems[sceneName].map((it) =>
          it.sceneItemId === sceneItemId ? { ...it, enabled, effectiveEnabled: enabled } : it,
        );
      }
      for (const [scName, items] of Object.entries(this.graph.detailedByScene)) {
        let touched = false;
        const nextItems = items.map((it) => {
          if (it.sceneItemId === sceneItemId && it.containerPath.includes(sceneName)) {
            touched = true;
            return { ...it, enabled, effectiveEnabled: enabled };
          }
          return it;
        });
        if (touched) {
          this.graph.detailedByScene[scName] = nextItems;
          this.status.scenes = this.status.scenes.map((sc) =>
            sc.name === scName
              ? {
                  ...sc,
                  sources: sc.sources.map((src) =>
                    Number(src.id) === sceneItemId ? { ...src, enabled } : src,
                  ),
                }
              : sc,
          );
          this.graph.scenes = this.graph.scenes.map((sc) =>
            sc.name === scName
              ? {
                  ...sc,
                  sources: sc.sources.map((src) =>
                    Number(src.id) === sceneItemId ? { ...src, enabled } : src,
                  ),
                }
              : sc,
          );
        }
      }
      this.graph.revision += 1;
      this.notify();
      return;
    }

    this.status.scenes = this.status.scenes.map((sc) => {
      if (sc.name === sceneName) {
        return {
          ...sc,
          sources: sc.sources.map((src) =>
            Number(src.id) === sceneItemId ? { ...src, enabled } : src,
          ),
        };
      }
      return sc;
    });

    this.graph.scenes = this.graph.scenes.map((sc) => {
      if (sc.name === sceneName) {
        return {
          ...sc,
          sources: sc.sources.map((src) =>
            Number(src.id) === sceneItemId ? { ...src, enabled } : src,
          ),
        };
      }
      return sc;
    });

    if (this.graph.detailedByScene[sceneName]) {
      this.graph.detailedByScene[sceneName] = this.graph.detailedByScene[sceneName].map((it) =>
        it.sceneItemId === sceneItemId && it.containerPath.length === 1
          ? { ...it, enabled, effectiveEnabled: enabled }
          : it,
      );
      this.graph.revision += 1;
    }

    this.notify();
  }

  /**
   * Single-flight telemetry query honoring official OBS WebSocket v5 GetStreamStatus contract.
   */
  public async queryStats(expectedGeneration?: number): Promise<void> {
    const generation = expectedGeneration ?? this.activeGeneration;
    if (generation !== this.activeGeneration) return;
    if (this.statsInFlight) return;

    this.statsInFlight = true;
    try {
      const start = performance.now();
      const stats = await this.sendRequest<Record<string, any>>('GetStats');
      if (generation !== this.activeGeneration) return;
      const monoNow = nowMonotonicMs();
      const latency = Math.round(monoNow - start);

      if (stats && typeof stats.cpuUsage === 'number') {
        this.status.latencyMs = latency;
        this.status.cpuUsagePercent = Number(stats.cpuUsage.toFixed(1));
        this.status.memoryUsageMb = Math.round(stats.memoryUsage || 0);
        this.status.fps = Number((stats.activeFps || 0).toFixed(1));
        this.status.renderTimeAverageMs = Number((stats.averageFrameRenderTime || 0).toFixed(1));
        if (typeof stats.availableDiskSpace === 'number' && Number.isFinite(stats.availableDiskSpace)) {
          this.obsAvailableDiskSpaceMb = Number(stats.availableDiskSpace.toFixed(1));
        }
      }

      let streamParsed: ReturnType<typeof parseStreamStatusV5> = null;
      try {
        const streamRaw = await this.sendRequest<Record<string, any>>('GetStreamStatus');
        if (generation !== this.activeGeneration) return;
        streamParsed = parseStreamStatusV5(streamRaw);
        if (streamParsed) {
          this.status.streamActive = streamParsed.outputActive;
          this.graph.streamActive = streamParsed.outputActive;
          this.streamReconnecting = streamParsed.outputReconnecting;
          this.status.streamBytes = streamParsed.outputBytes;
          this.status.streamDurationMs = streamParsed.outputDurationMs;
          this.status.streamCongestion = streamParsed.outputCongestion;
          this.status.droppedFrames = streamParsed.outputSkippedFrames ?? 0;
          this.status.totalFrames = streamParsed.outputTotalFrames ?? 0;

          // Phase 05: Real bitrate derivation from delta outputBytes / delta outputDurationMs
          const derived = this.bitrateEngine.ingest({
            sessionId: this.activeConnectionId || `gen-${generation}`,
            connectionGeneration: generation,
            outputActive: streamParsed.outputActive,
            outputReconnecting: streamParsed.outputReconnecting,
            outputBytes: streamParsed.outputBytes,
            outputDurationMs: streamParsed.outputDurationMs,
            sampledAtMonotonicMs: nowMonotonicMs(),
          });
          this.status.bitrateKnown = derived.quality === 'VALID' && derived.instantKbps !== null;
          this.status.kbitsPerSec = derived.quality === 'VALID' && derived.instantKbps !== null ? Math.round(derived.instantKbps) : 0;
        } else {
          // 09F-R1: Malformed GetStreamStatus (missing boolean outputActive) MUST NOT keep stale false.
          this.graph.streamActive = null;
        }
      } catch {
        // Stream status unavailable; keep existing known/unknown markers without inventing data
      }

      // Phase 05 / 09H: Separate Rendering Lag, Encoding Lag, and Stream Output Drops using verified OBS targetFps (never hardcoded 30)
      this.frameHealthEngine.ingest({
        sessionId: this.activeConnectionId || `gen-${generation}`,
        targetFps: this.graph.videoSettings?.fps ?? null,
        activeFps: typeof stats?.activeFps === 'number' ? stats.activeFps : null,
        averageFrameRenderTimeMs: typeof stats?.averageFrameRenderTime === 'number' ? stats.averageFrameRenderTime : null,
        renderSkippedFrames: typeof stats?.renderSkippedFrames === 'number' ? stats.renderSkippedFrames : null,
        renderTotalFrames: typeof stats?.renderTotalFrames === 'number' ? stats.renderTotalFrames : null,
        outputSkippedFrames: typeof stats?.outputSkippedFrames === 'number' ? stats.outputSkippedFrames : null,
        outputTotalFrames: typeof stats?.outputTotalFrames === 'number' ? stats.outputTotalFrames : null,
        streamActive: Boolean(streamParsed?.outputActive),
        streamSkippedFrames: streamParsed?.outputSkippedFrames ?? null,
        streamTotalFrames: streamParsed?.outputTotalFrames ?? null,
        sampledAtMonotonicMs: monoNow,
      });

      // Read-only poll of monitored OBS audio inputs (only when present in reconciled scenes)
      const presentInputs = new Set<string>();
      for (const sc of this.status.scenes) {
        for (const src of sc.sources) presentInputs.add(src.name);
      }
      if (this.status.scenes.length > 0) {
        this.audioHealthEngine.markSourcePresence(presentInputs, monoNow);
        for (const audioName of MONITORED_AUDIO_SOURCES) {
          if (!presentInputs.has(audioName)) continue;
          try {
            const muteRes = await this.sendRequest<{ inputMuted?: boolean }>('GetInputMute', { inputName: audioName });
            if (generation !== this.activeGeneration) return;
            if (typeof muteRes?.inputMuted === 'boolean') {
              this.audioHealthEngine.updateMute(audioName, muteRes.inputMuted, nowMonotonicMs());
            }
            const volRes = await this.sendRequest<{ inputVolumeMul?: number; inputVolumeDb?: number }>('GetInputVolume', { inputName: audioName });
            if (generation !== this.activeGeneration) return;
            this.audioHealthEngine.updateVolume(
              audioName,
              typeof volRes?.inputVolumeMul === 'number' ? volRes.inputVolumeMul : null,
              typeof volRes?.inputVolumeDb === 'number' ? volRes.inputVolumeDb : null,
              nowMonotonicMs(),
            );
          } catch {
            // Optional audio input query error ignored safely
          }
        }
      }

      // B01-RC2-002 / 09F-R1: Bounded real-RPC operational freshness verification for stable sessions.
      // Never fakes full-inventory syncedAt from TCP/ping or Program/Stream alone; verifies
      // GetCurrentProgramScene + valid boolean GetStreamStatus + active Program subtree (direct, groups, nested scenes).
      const wallNow = Date.now();
      if (
        this.connectionState === 'READY'
        && this.graph.synchronized
        && !this.graph.stale
        && this.graph.graphComplete
        && !this.syncInFlight
        && streamParsed !== null
      ) {
        const lastVerify = this.lastCriticalVerifyAtMs ?? this.graph.syncedAt ?? 0;
        const lastFull = this.lastFullReconciledAtMs ?? this.graph.syncedAt ?? 0;
        if (wallNow - lastFull >= this.opts.fullResyncIntervalMs) {
          // Periodic conservative full graph re-reconciliation over long broadcasts (single-flight)
          void this.syncWithOBS(generation);
        } else if (wallNow - lastVerify >= this.opts.criticalVerifyIntervalMs) {
          await this.verifyProgramAndSources(generation, streamParsed !== null);
        }
      }

      const timeStr = new Date().toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const newPoint: OBSTelemetryPoint = {
        time: timeStr,
        cpu: this.status.cpuUsagePercent,
        bitrate: this.status.kbitsPerSec,
        droppedFrames: this.status.droppedFrames,
        fps: this.status.fps,
        memoryMb: this.status.memoryUsageMb,
      };
      const history = this.status.telemetryHistory || [];
      this.status.telemetryHistory = [...history.slice(-19), newPoint];
      this.notify();
    } catch {
      // Transient polling error ignored safely
    } finally {
      this.statsInFlight = false;
    }
  }

  /**
   * Read-only bounded verification of active Program scene, boolean StreamStatus, and
   * Program's reachable sources (direct items, OBS groups, and nested scenes).
   * Never extends full-inventory `graph.syncedAt`; renews `lastCriticalVerifyAtMs` and
   * `graph.programSourcesVerifiedAt` ONLY when every required read-only RPC succeeds.
   */
  private async verifyProgramAndSources(generation: number, streamAlreadyVerified = false): Promise<boolean> {
    const controlSocket = this.ws;
    const checkedGraph = this.graph;
    const stillValid = () =>
      this.ws === controlSocket
      && this.hasActiveControl(generation)
      && this.graph === checkedGraph
      && this.connectionState === 'READY'
      && !this.syncInFlight
      && !this.graph.stale
      && this.graph.synchronized
      && this.graph.graphComplete;

    if (!stillValid()) return false;

    try {
      if (!streamAlreadyVerified) {
        const streamRaw = await this.sendRequest<Record<string, any>>('GetStreamStatus');
        if (!stillValid()) return false;
        const parsed = parseStreamStatusV5(streamRaw);
        if (!parsed) {
          this.graph.streamActive = null;
          this.notify();
          return false;
        }
        const prevStreamActive = this.graph.streamActive;
        const prevReconnecting = this.streamReconnecting;
        this.status.streamActive = parsed.outputActive;
        this.graph.streamActive = parsed.outputActive;
        this.streamReconnecting = parsed.outputReconnecting;
        if (prevStreamActive !== parsed.outputActive || prevReconnecting !== parsed.outputReconnecting) {
          // 09H-R1: Silent stream state drift observed during live RPC without a WebSocket event.
          // Advance graph revision so any pending confirmation grant bound to prior state is invalidated.
          this.graph.revision += 1;
          this.notify();
        }
      }

      const progRes = await this.sendRequest<{ currentProgramSceneName?: string }>('GetCurrentProgramScene');
      if (!stillValid()) return false;
      const liveProgram = typeof progRes?.currentProgramSceneName === 'string' ? progRes.currentProgramSceneName : '';
      if (!liveProgram) return false;

      if (liveProgram !== this.graph.currentProgramScene) {
        this.invalidateAndScheduleResync(generation, 'ProgramSceneDriftDetected');
        return false;
      }

      const knownSceneNames = new Set(this.graph.scenes.map((s) => s.name));
      if (!knownSceneNames.has(liveProgram)) {
        this.invalidateAndScheduleResync(generation, 'ProgramSceneNotInInventory');
        return false;
      }

      const tree = await reconcileProgramSceneTree(
        {
          getSceneItemList: (sceneName) => this.sendRequest('GetSceneItemList', { sceneName }),
          getGroupSceneItemList: (sceneName) => this.sendRequest('GetGroupSceneItemList', { sceneName }),
          getInputSettings: (inputName) => this.sendRequest('GetInputSettings', { inputName }),
        },
        liveProgram,
        knownSceneNames,
        stillValid,
      );
      if (!stillValid()) return false;

      if (!tree.complete) {
        this.graph.graphComplete = false;
        this.graph.stale = true;
        this.graph.synchronized = false;
        this.graph.programSourcesVerifiedAt = null;
        this.graph.incompleteContainers = [...tree.incompleteContainers];
        this.lastCriticalVerifyAtMs = null;
        this.cancelEvidenceTimers();
        this.transitionState(
          'DEGRADED',
          `Verificación de fuentes de Program incompleta: ${tree.incompleteContainers.join(', ')}`,
          'OBS_PROGRAM_SOURCES_UNVERIFIED',
        );
        this.notifyGuardianInvalidate('obs_program_sources_unverified');
        this.scheduleGraphRecovery(generation);
        return false;
      }

      const verifiedAt = Date.now();
      this.graph.detailedByScene[liveProgram] = tree.items;
      if (Object.keys(tree.groupItems).length > 0) {
        this.graph.groupItems = { ...this.graph.groupItems, ...tree.groupItems };
      }
      this.graph.scenes = this.graph.scenes.map((sc) =>
        sc.name === liveProgram ? { ...sc, sources: tree.flatSources } : sc,
      );
      this.status.scenes = this.status.scenes.map((sc) =>
        sc.name === liveProgram ? { ...sc, sources: tree.flatSources.map((src) => ({ ...src })) } : sc,
      );
      // Update ONLY Program-subtree freshness & critical verify timestamp; NEVER extend full-inventory graph.syncedAt.
      this.graph.programSourcesVerifiedAt = verifiedAt;
      this.lastCriticalVerifyAtMs = verifiedAt;
      this.armEvidenceExpiry(generation, verifiedAt);
      this.notifyGuardianEvidenceRenewed(generation);
      return true;
    } catch {
      // Verification failed: intentionally do NOT refresh lastCriticalVerifyAtMs or programSourcesVerifiedAt
      return false;
    }
  }

  private startStatsPolling(generation: number) {
    this.stopStatsPolling();
    this.statsTimer = setInterval(() => {
      if (generation !== this.activeGeneration || !this.status.authenticated) {
        this.stopStatsPolling();
        return;
      }
      if (!this.statsInFlight) {
        void this.queryStats(generation);
      }
    }, this.opts.statsPollIntervalMs);
  }

  private stopStatsPolling() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
  }

  public disconnect() {
    this.manualDisconnect = true;
    const prevGen = this.activeGeneration;
    this.activeGeneration += 1;
    this.activeConnectionId = null;

    this.transitionState('STOPPING', null, null);
    this.clearSessionTimers();
    this.clearReconnectTimer();
    this.stopStatsPolling();
    this.statsInFlight = false;
    this.syncInFlight = null;
    this.bufferedEventsDuringSync = [];

    this.resolveHandshake(prevGen, false);

    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        ws.close();
      } catch { /* ignore */ }
    }

    this.rejectAllPendingRequests('Desconectado manualmente', false);
    if (this.activeTransitionGuard) {
      this.activeTransitionGuard.foreignEventDetected = true;
      this.activeTransitionGuard.lastForeignEventType = 'manual_disconnect';
    }
    this.graph = createEmptyReconciledGraph(this.activeGeneration);
    this.status.videoSettings = null;
    this.status.videoSettingsStatus = 'UNVERIFIED';
    this.status.videoSettingsReason = 'OBS desconectado manualmente';
    this.bitrateEngine.reset('Desconectado manualmente');
    this.frameHealthEngine.reset();
    this.audioHealthEngine.reset();
    this.streamReconnecting = false;
    this.notifyGuardianInvalidate('obs_manual_disconnect');
    this.transitionState('DISCONNECTED', null, null);
    this.addLog('info', 'Desconectado de OBS Studio.');
  }

  // ---------------------------------------------------------------------------
  // Explicit & Backward-Compatible Operational Commands (04.11)
  // ---------------------------------------------------------------------------

  private async selectScene(bus: 'Program' | 'Preview', sceneName: string): Promise<boolean> {
    const key = bus === 'Program' ? 'currentProgramScene' : 'currentPreviewScene';
    const generation = this.activeGeneration;
    const socket = this.ws;
    const before = this.sceneEvents[key];
    const checkSession = () => {
      if (socket !== this.ws || !this.hasActiveControl(generation)) {
        throw new Error('Cambió la sesión OBS. Verifica la escena actual antes de continuar.');
      }
    };

    await this.sendRequest(`SetCurrent${bus}Scene`, { sceneName });
    checkSession();

    // OBS may omit the event, e.g. when selecting the same scene. Read once;
    // never replay a scene mutation or discard a newer event during the read.
    if (this.sceneEvents[key] === before) {
      const scenes = await this.sendRequest<{
        currentProgramSceneName?: string;
        currentPreviewSceneName?: string | null;
      }>('GetSceneList');
      checkSession();
      if (this.sceneEvents[key] === before) {
        const actual = bus === 'Program' ? scenes.currentProgramSceneName : scenes.currentPreviewSceneName;
        if (!actual) throw new Error(`OBS no informó la escena actual de ${bus}.`);
        if (this.status[key] !== actual || this.graph[key] !== actual) {
          this.status[key] = actual;
          this.graph[key] = actual;
          this.graph.revision += 1;
          this.notify();
        }
      }
    }

    if (this.status[key] !== sceneName || this.graph[key] !== sceneName) {
      throw new Error(`La escena solicitada ya no está en ${bus}. Comprueba el estado de OBS.`);
    }
    if (bus === 'Program') this.addLog('success', `Escena en Program confirmada: ${sceneName}`);
    return true;
  }

  public async setProgramScene(sceneName: string): Promise<boolean> {
    return this.selectScene('Program', sceneName);
  }

  public async setPreviewScene(sceneName: string): Promise<boolean> {
    return this.selectScene('Preview', sceneName);
  }

  public async executeTransition(transitionName: string = 'Fade'): Promise<boolean> {
    if (!this.status.studioMode) throw new Error('Activa Modo Estudio para realizar transiciones.');
    const names = await this.fetchTransitions();
    if (!names.includes(transitionName)) {
      throw new Error(`«${transitionName}» no está instalada en OBS. Disponibles: ${names.join(', ') || 'ninguna'}.`);
    }
    if (this.status.currentTransitionName !== transitionName) {
      await this.sendRequest('SetCurrentSceneTransition', { transitionName });
      this.status.currentTransitionName = transitionName;
    }
    await this.sendRequest('TriggerStudioModeTransition');
    return true;
  }

  /**
   * Builds a session-pinned OBS WebSocket v5 adapter for Option B protected transitions (10A-R4 / 10A-R5).
   * - Enforces exact session/generation pinning before & after every RPC (never writes to next session).
   * - Live read-only revalidation runs GetSceneList LAST (after GetStudioModeEnabled, GetSceneTransitionList,
   *   GetCurrentSceneTransition, and GetSceneCollectionList) so Program/Preview cannot drift stale across
   *   later awaits.
   * - Never falls back to cached sceneCollectionName or currentTransitionDurationMs as fresh proof;
   *   distinguishes optional unsupported (OBS status code 204) from read/transport failures.
   * - Tracks intermediate foreign OBS operational events (including Preview round-trips back to the original
   *   scene name) while permitting only our own single self-initiated CurrentSceneTransitionChanged event.
   * - Enforces synchronous (zero-await) final checks right before SetCurrentSceneTransition and
   *   TriggerStudioModeTransition; never retries or queues TriggerStudioModeTransition on disconnect/timeout.
   * - Verifies effective Program after transition with bounded read-only polling (never declares success on bare ACK).
   */
  public createProtectedTransitionAdapter(options?: {
    postVerifyTimeoutMs?: number;
    postVerifyPollMs?: number;
  }): ProtectedTransitionAdapter {
    const pinnedGeneration = this.activeGeneration;
    const pinnedSessionId = this.clientSessionId;
    const pollMs = Math.max(30, options?.postVerifyPollMs ?? 75);
    // Keep the original target's identity even if OBS events replace the live map.
    const previewUuid = this.graph.sceneUuids?.[this.graph.currentPreviewScene];

    const guard = {
      generation: pinnedGeneration,
      clientSessionId: pinnedSessionId,
      expectedSelfTransitionName: null as string | null,
      selfTransitionRevisionCount: 0,
      foreignEventDetected: false,
      lastForeignEventType: null as string | null,
    };
    this.activeTransitionGuard = guard;

    const assertPinned = (op: string): void => {
      if (
        !this.status.connected
        || !this.hasActiveControl(pinnedGeneration)
        || this.activeGeneration !== pinnedGeneration
        || this.clientSessionId !== pinnedSessionId
      ) {
        throw new Error(
          `Sesión OBS interrumpida o generación cambiada durante ${op} (esperada #${pinnedGeneration}, actual #${this.activeGeneration})`,
        );
      }
    };

    const isOptionalUnsupportedError = (err: unknown): boolean => {
      const code = (err as { obsStatusCode?: unknown } | null)?.obsStatusCode;
      return code === 204;
    };

    return {
      isConnected: () => Boolean(this.status.connected),
      getSessionState: () => ({
        evidenceCurrent: this.status.operationallyReady === true
          && this.graph.synchronized && this.graph.graphComplete && !this.graph.stale
          && this.lastCriticalVerifyAtMs !== null
          && Date.now() - this.lastCriticalVerifyAtMs <= OBS_EVIDENCE_TTL_MS,
        clientSessionId: this.clientSessionId,
        obsConnectionGeneration: this.activeGeneration,
        obsGraphRevision: this.graph.revision,
        studioMode: this.graph.studioMode,
        currentProgramScene: this.graph.currentProgramScene,
        currentProgramSceneId: this.graph.sceneUuids?.[this.graph.currentProgramScene] ?? undefined,
        currentPreviewScene: this.graph.currentPreviewScene,
        currentPreviewSceneId: this.graph.sceneUuids?.[this.graph.currentPreviewScene] ?? undefined,
        currentTransitionName: this.graph.currentTransitionName,
        currentTransitionDurationMs: this.graph.currentTransitionDurationMs ?? null,
        sceneCollectionName: this.graph.sceneCollectionName ?? null,
        transitionInProgress: this.graph.transitionInProgress,
        foreignEventDetected: guard.foreignEventDetected,
        selfTransitionRevisionCount: guard.selfTransitionRevisionCount,
      }),
      revalidateLiveState: async () => {
        assertPinned('revalidateLiveState');

        // 1. Studio Mode
        const studioRes = await this.sendRequest<{ studioModeEnabled?: boolean }>('GetStudioModeEnabled');
        assertPinned('GetStudioModeEnabled');
        if (typeof studioRes?.studioModeEnabled !== 'boolean') {
          throw new Error('GetStudioModeEnabled no devolvió studioModeEnabled booleano.');
        }

        // 2. Available Transitions & Current Transition Name
        const transRes = await this.sendRequest<{
          currentSceneTransitionName?: string;
          transitions?: Array<{ transitionName?: string }>;
        }>('GetSceneTransitionList');
        assertPinned('GetSceneTransitionList');
        const availableTransitions = [...new Set(
          (transRes?.transitions || [])
            .map((t) => (typeof t?.transitionName === 'string' ? t.transitionName : ''))
            .filter(Boolean),
        )];
        const currentTransitionName =
          typeof transRes?.currentSceneTransitionName === 'string' ? transRes.currentSceneTransitionName : null;

        // 3. Current Transition Duration (NEVER return cached duration as fresh proof; only 204 is optional unsupported)
        let currentTransitionDurationMs: number | null = null;
        try {
          const curTr = await this.sendRequest<{ transitionDuration?: number | null }>('GetCurrentSceneTransition');
          assertPinned('GetCurrentSceneTransition');
          if (typeof curTr?.transitionDuration === 'number' && Number.isFinite(curTr.transitionDuration) && curTr.transitionDuration >= 0) {
            currentTransitionDurationMs = Math.round(curTr.transitionDuration);
          }
        } catch (err: any) {
          if (!isOptionalUnsupportedError(err)) throw err;
        }

        // 4. Scene Collection (NEVER return cached collection as fresh proof; only 204 is optional unsupported)
        let sceneCollectionName: string | null = null;
        try {
          const colRes = await this.sendRequest<{ currentSceneCollectionName?: string }>('GetSceneCollectionList');
          assertPinned('GetSceneCollectionList');
          if (typeof colRes?.currentSceneCollectionName === 'string' && colRes.currentSceneCollectionName.trim()) {
            sceneCollectionName = colRes.currentSceneCollectionName.trim();
          }
        } catch (err: any) {
          if (!isOptionalUnsupportedError(err)) throw err;
        }

        // 5. GetSceneList LAST so Program/Preview/scenes are read as close to write dispatch as possible
        const sceneListRes = await this.sendRequest<{
          currentProgramSceneName?: string;
          currentProgramSceneUuid?: string;
          currentPreviewSceneName?: string;
          currentPreviewSceneUuid?: string;
          scenes?: Array<{ sceneName?: string; sceneUuid?: string }>;
        }>('GetSceneList');
        assertPinned('GetSceneList');
        if (!sceneListRes || !Array.isArray(sceneListRes.scenes)) {
          throw new Error('GetSceneList malformado durante revalidación.');
        }
        const scenes = sceneListRes.scenes
          .map((s) => (typeof s?.sceneName === 'string' ? s.sceneName : ''))
          .filter(Boolean);
        const currentProgramSceneName = typeof sceneListRes.currentProgramSceneName === 'string' ? sceneListRes.currentProgramSceneName : '';
        const currentPreviewSceneName = typeof sceneListRes.currentPreviewSceneName === 'string' ? sceneListRes.currentPreviewSceneName : '';
        const progEntry = sceneListRes.scenes.find((s) => s?.sceneName === currentProgramSceneName);
        const prevEntry = sceneListRes.scenes.find((s) => s?.sceneName === currentPreviewSceneName);
        const currentProgramSceneId =
          typeof sceneListRes.currentProgramSceneUuid === 'string' && sceneListRes.currentProgramSceneUuid
            ? sceneListRes.currentProgramSceneUuid
            : typeof progEntry?.sceneUuid === 'string' && progEntry.sceneUuid
              ? progEntry.sceneUuid
              : undefined;
        const currentPreviewSceneId =
          typeof sceneListRes.currentPreviewSceneUuid === 'string' && sceneListRes.currentPreviewSceneUuid
            ? sceneListRes.currentPreviewSceneUuid
            : typeof prevEntry?.sceneUuid === 'string' && prevEntry.sceneUuid
              ? prevEntry.sceneUuid
              : undefined;

        return {
          clientSessionId: this.clientSessionId,
          obsConnectionGeneration: this.activeGeneration,
          obsGraphRevision: this.graph.revision,
          studioModeEnabled: studioRes.studioModeEnabled,
          currentProgramSceneName,
          currentProgramSceneId,
          currentPreviewSceneName,
          currentPreviewSceneId,
          scenes,
          currentTransitionName,
          availableTransitions,
          currentTransitionDurationMs,
          sceneCollectionName,
        };
      },
      setCurrentSceneTransition: async (transitionName: string) => {
        // Synchronous final local check (ZERO awaits before sendRequest)
        assertPinned('SetCurrentSceneTransition');
        if (guard.foreignEventDetected) {
          throw new Error(`Evento OBS ajeno (${guard.lastForeignEventType ?? 'desconocido'}) detectado justo antes de SetCurrentSceneTransition.`);
        }
        guard.expectedSelfTransitionName = transitionName;
        await this.sendRequest('SetCurrentSceneTransition', { transitionName });
        assertPinned('post-SetCurrentSceneTransition');
        this.status.currentTransitionName = transitionName;
        this.graph.currentTransitionName = transitionName;
        this.notify();
      },
      triggerStudioModeTransition: async () => {
        // Synchronous final local check (ZERO awaits before sendRequest)
        try {
          assertPinned('TriggerStudioModeTransition');
        } catch (err: any) {
          return { acked: false, uncertain: false, reason: String(err?.message || 'Sesión OBS interrumpida') };
        }
        if (guard.foreignEventDetected) {
          return {
            acked: false,
            uncertain: false,
            reason: `Evento OBS ajeno (${guard.lastForeignEventType ?? 'desconocido'}) detectado justo antes de TriggerStudioModeTransition.`,
          };
        }
        // Disarm event guard synchronously right before dispatching TriggerStudioModeTransition
        // (subsequent SceneTransitionStarted/CurrentProgramSceneChanged belong to this trigger)
        if (this.activeTransitionGuard === guard) {
          this.activeTransitionGuard = null;
        }
        try {
          await this.sendRequest('TriggerStudioModeTransition');
          return { acked: true };
        } catch (err: any) {
          const msg = String(err?.message || 'Error ejecutando TriggerStudioModeTransition');
          const uncertain =
            this.uncertainCommands.has('TriggerStudioModeTransition')
            || /timeout|tiempo|cerrad|desconect|OUTCOME_UNKNOWN|sesión/i.test(msg);
          return { acked: false, uncertain, reason: msg };
        }
      },
      verifyEffectiveProgramScene: async (expectedProgramScene, originalProgramScene, verifyOpts) => {
        const defaultTimeout = Math.min(4000, Math.max(1500, (verifyOpts?.durationMs ?? 300) + 900));
        const timeoutMs = options?.postVerifyTimeoutMs ?? defaultTimeout;
        const deadline = Date.now() + timeoutMs;
        let lastObserved: string | null = null;

        while (Date.now() <= deadline) {
          try {
            assertPinned('verifyEffectiveProgramScene');
          } catch (err: any) {
            return { verdict: 'UNCERTAIN', reason: String(err?.message || 'Sesión perdida al verificar Program') };
          }
          try {
            const listRes = await this.sendRequest<{
              currentProgramSceneName?: string;
              currentProgramSceneUuid?: string;
              scenes?: Array<{ sceneName?: string; sceneUuid?: string }>;
            }>('GetSceneList');
            assertPinned('post-verifyEffectiveProgramScene');
            const effective = typeof listRes?.currentProgramSceneName === 'string' ? listRes.currentProgramSceneName : '';
            if (effective) {
              lastObserved = effective;
              if (effective === expectedProgramScene) {
                if (previewUuid) {
                  const reported = listRes.currentProgramSceneUuid;
                  const listed = listRes.scenes?.find(s => s.sceneName === effective)?.sceneUuid;
                  if ((reported || listed) !== previewUuid || (listed && listed !== previewUuid)) {
                    return { verdict: 'UNCERTAIN', reason: 'El UUID de Program no confirma la escena autorizada.' };
                  }
                }
                this.status.currentProgramScene = effective;
                this.graph.currentProgramScene = effective;
                this.graph.transitionInProgress = false;
                this.notify();
                return { verdict: 'CONFIRMED', effectiveProgramScene: effective };
              }
              if (effective !== originalProgramScene && effective !== expectedProgramScene) {
                return {
                  verdict: 'UNEXPECTED_PROGRAM',
                  effectiveProgramScene: effective,
                  reason: `OBS reportó Program=«${effective}» distinto del destino esperado «${expectedProgramScene}».`,
                };
              }
            }
          } catch (err: any) {
            return {
              verdict: 'UNCERTAIN',
              reason: `Error consultando Program efectivo: ${String(err?.message || 'desconocido')}`,
            };
          }
          if (Date.now() >= deadline) break;
          await new Promise<void>((r) => setTimeout(r, pollMs));
        }

        return {
          verdict: 'UNEXPECTED_PROGRAM',
          effectiveProgramScene: lastObserved,
          reason: `Tiempo agotado (${timeoutMs} ms) sin confirmar Program=«${expectedProgramScene}» (último observado: «${lastObserved ?? 'desconocido'}»).`,
        };
      },
      reconcileReadOnly: async () => {
        if (this.status.connected && this.hasActiveControl(this.activeGeneration)) {
          await this.syncWithOBS(this.activeGeneration);
        }
      },
      dispose: () => {
        if (this.activeTransitionGuard === guard) {
          this.activeTransitionGuard = null;
        }
      },
    };
  }

  // Explicit non-toggle output commands (preferred per Checkpoint 04.11)
  public async startStream(): Promise<OBSCommandDispatchResult> {
    return await this.dispatchSafeCommand('StartStream', {}, { requireReady: true });
  }

  public async stopStream(): Promise<OBSCommandDispatchResult> {
    return await this.dispatchSafeCommand('StopStream', {}, { requireReady: true });
  }

  public async startRecord(): Promise<OBSCommandDispatchResult> {
    return await this.dispatchSafeCommand('StartRecord', {}, { requireReady: true });
  }

  public async stopRecord(): Promise<OBSCommandDispatchResult> {
    return await this.dispatchSafeCommand('StopRecord', {}, { requireReady: true });
  }

  public async startVirtualCam(): Promise<OBSCommandDispatchResult> {
    return await this.dispatchSafeCommand('StartVirtualCam', {}, { requireReady: true });
  }

  public async stopVirtualCam(): Promise<OBSCommandDispatchResult> {
    return await this.dispatchSafeCommand('StopVirtualCam', {}, { requireReady: true });
  }

  public async toggleVirtualCam(): Promise<boolean> {
    const res = await this.sendRequest<{ outputActive: boolean }>('ToggleVirtualCam');
    if (typeof res.outputActive !== 'boolean') throw new Error('OBS no confirmó el estado de cámara virtual.');
    this.status.virtualCamActive = res.outputActive;
    this.graph.virtualCamActive = res.outputActive;
    this.notify();
    return res.outputActive;
  }

  public async toggleStream(): Promise<boolean> {
    const res = await this.sendRequest<{ outputActive: boolean }>('ToggleStream');
    if (typeof res.outputActive !== 'boolean') throw new Error('OBS no confirmó el estado de emisión.');
    this.status.streamActive = res.outputActive;
    this.graph.streamActive = res.outputActive;
    this.notify();
    return res.outputActive;
  }

  public async toggleRecord(): Promise<boolean> {
    const res = await this.sendRequest<{ outputActive: boolean }>('ToggleRecord');
    if (typeof res.outputActive !== 'boolean') throw new Error('OBS no confirmó el estado de grabación.');
    this.status.recordingActive = res.outputActive;
    this.graph.recordingActive = res.outputActive;
    this.notify();
    return res.outputActive;
  }

  public async toggleStudioMode(): Promise<boolean> {
    const newState = !this.status.studioMode;
    await this.sendRequest('SetStudioModeEnabled', { studioModeEnabled: newState });
    this.status.studioMode = newState;
    this.graph.studioMode = newState;
    this.notify();
    return newState;
  }

  public async setSourceVisibility(sceneName: string, sourceName: string, enabled: boolean, type?: string): Promise<boolean> {
    const target = sceneName || this.status.currentProgramScene;
    if (!target) throw new Error('No hay escena de programa confirmada.');
    const response = await this.sendRequest<{ sceneItems: any[] }>('GetSceneItemList', { sceneName: target });
    if (!Array.isArray(response.sceneItems)) throw new Error('OBS no entregó la lista de fuentes.');
    const aliases = [sourceName, ...(type ? SOURCE_ALIASES[type] || [] : [])]
      .map((s) => s.trim().toLocaleLowerCase());
    const matched = response.sceneItems.filter((item) => aliases.includes(String(item.sourceName).trim().toLocaleLowerCase()));
    if (matched.length !== 1) {
      throw new Error(
        matched.length > 1
          ? `Más de una fuente coincide con ${sourceName}; asígnala de forma única.`
          : `No se encontró «${sourceName}» en «${target}». Configura la fuente OBS (ej. ${SOURCE_ALIASES[type || '']?.[0] || sourceName}).`,
      );
    }
    const item = matched[0];
    await this.sendRequest('SetSceneItemEnabled', { sceneName: target, sceneItemId: item.sceneItemId, sceneItemEnabled: enabled });
    this.updateSourceState(target, Number(item.sceneItemId), enabled);
    return true;
  }

  public async browserSourceUrl(sourceName: string): Promise<string> {
    const data = await this.sendRequest<{
      inputSettings?: { url?: string; is_local_file?: unknown; local_file?: unknown };
      inputKind?: string;
    }>('GetInputSettings', { inputName: sourceName });
    if (data.inputSettings?.is_local_file === true) {
      throw new Error(`La fuente «${sourceName}» está en modo archivo local (is_local_file=true), sin URL activa.`);
    }
    const url = data.inputSettings?.url;
    if (typeof url !== 'string' || !url) throw new Error(`OBS no confirmó la URL de «${sourceName}».`);
    return url;
  }

  public async createCustomBrowserSource(sceneName: string, sourceName: string, url: string): Promise<void> {
    if (!this.status.connected) throw new Error('Conecta OBS primero.');
    if (!this.status.scenes.some((scene) => scene.name === sceneName)) throw new Error('Escena no disponible en OBS.');
    await this.sendRequest('CreateInput', {
      sceneName,
      inputName: sourceName,
      inputKind: 'browser_source',
      inputSettings: { url, width: 1920, height: 1080, reroute_audio: false },
      sceneItemEnabled: false,
    });
    await this.syncWithOBS();
  }

  /**
   * Builds a real OBS WebSocket v5 adapter for `broadcastGuardian.executeEmergencyGraphicsClear` (10A-R2 / 10A-R3).
   * - Pins active connection generation & session ID so a disconnect or reconnect NEVER writes to the next session.
   * - Never converts malformed responses or errors into empty lists.
   * - Verifies Browser Source active mode (is_local_file) & URL via GetInputSettings, traverses scenes & groups,
   *   synchronizes client state (including grouped items), verifies post-clear visibility via OBS container readback,
   *   and rejects reconcileAfterClear if session is lost or final synchronization is incomplete.
   */
  public createEmergencyClearAdapter(options?: { verifyPostClear?: boolean }): EmergencyClearAdapter {
    const verifyPostClear = options?.verifyPostClear !== false;
    const pinnedGeneration = this.activeGeneration;
    const pinnedSessionId = this.clientSessionId;

    const assertPinnedSession = (operation: string): void => {
      if (
        !this.status.connected
        || !this.hasActiveControl(pinnedGeneration)
        || this.activeGeneration !== pinnedGeneration
        || this.clientSessionId !== pinnedSessionId
      ) {
        throw new Error(
          `Sesión OBS interrumpida o generación cambiada durante ${operation} (esperada #${pinnedGeneration}, actual #${this.activeGeneration})`,
        );
      }
    };

    return {
      isConnected: () => Boolean(this.status.connected),
      getConnectionGeneration: () => this.activeGeneration,
      getSessionInstanceId: () => this.clientSessionId,
      getSceneList: async () => {
        assertPinnedSession('GetSceneList');
        const res = await this.sendRequest<{ scenes?: Array<{ sceneName?: unknown }> }>('GetSceneList');
        assertPinnedSession('GetSceneList');
        return res;
      },
      getSceneItemList: async (sceneName: string) => {
        assertPinnedSession(`GetSceneItemList(${sceneName})`);
        const res = await this.sendRequest<{ sceneItems?: any[] }>('GetSceneItemList', { sceneName });
        assertPinnedSession(`GetSceneItemList(${sceneName})`);
        return res;
      },
      getGroupSceneItemList: async (groupName: string) => {
        assertPinnedSession(`GetGroupSceneItemList(${groupName})`);
        const res = await this.sendRequest<{ sceneItems?: any[] }>('GetGroupSceneItemList', { sceneName: groupName });
        assertPinnedSession(`GetGroupSceneItemList(${groupName})`);
        return res;
      },
      getInputSettings: async (sourceName: string) => {
        assertPinnedSession(`GetInputSettings(${sourceName})`);
        const res = await this.sendRequest<{ inputSettings?: EmergencyClearInputSettings }>('GetInputSettings', { inputName: sourceName });
        assertPinnedSession(`GetInputSettings(${sourceName})`);
        return res;
      },
      setSceneItemEnabled: async (containerName: string, sceneItemId: number, enabled: boolean, isGroup?: boolean) => {
        assertPinnedSession(`SetSceneItemEnabled(${containerName}#${sceneItemId})`);
        await this.sendRequest('SetSceneItemEnabled', {
          sceneName: containerName,
          sceneItemId,
          sceneItemEnabled: enabled,
        });
        assertPinnedSession(`post-SetSceneItemEnabled(${containerName}#${sceneItemId})`);
        this.updateSourceState(containerName, Number(sceneItemId), enabled, Boolean(isGroup));
      },
      ...(verifyPostClear
        ? {
            getSceneItemEnabled: async (containerName: string, sceneItemId: number, isGroup?: boolean) => {
              assertPinnedSession(`verificación posterior(${containerName}#${sceneItemId})`);
              const res = isGroup
                ? await this.sendRequest<{ sceneItems?: any[] }>('GetGroupSceneItemList', { sceneName: containerName })
                : await this.sendRequest<{ sceneItems?: any[] }>('GetSceneItemList', { sceneName: containerName });
              assertPinnedSession(`verificación posterior(${containerName}#${sceneItemId})`);
              if (!res || typeof res !== 'object' || !Array.isArray(res.sceneItems)) {
                throw new Error(`Respuesta malformada en verificación posterior de ${containerName} (falta lista sceneItems)`);
              }
              const found = res.sceneItems.find((it) => Number(it?.sceneItemId) === Number(sceneItemId));
              if (!found || typeof found.sceneItemEnabled !== 'boolean') {
                throw new Error(`No se pudo confirmar estado posterior de item ${sceneItemId} en ${containerName}`);
              }
              return { sceneItemEnabled: found.sceneItemEnabled };
            },
          }
        : {}),
      reconcileAfterClear: async () => {
        assertPinnedSession('reconcileAfterClear');
        const outcome = await this.syncWithOBS(pinnedGeneration);
        assertPinnedSession('post-reconcileAfterClear');
        if (!outcome.ok || !outcome.graphComplete) {
          throw new Error(outcome.error || 'Reconciliación posterior incompleta tras despeje de emergencia');
        }
      },
    };
  }

  /**
   * Legacy compatibility helper (kept strictly settings/URL-verified, never mutating external or local-file browser sources).
   * Production UI controls MUST go through `broadcastGuardian.executeEmergencyGraphicsClear`.
   */
  public async hideOverlaySources(
    _components: Record<string, { name: string }>,
    _linkedNames: string[] = [],
    options?: { allowedOrigins?: string[] },
  ): Promise<{ hidden: number; failures: string[] }> {
    if (!this.status.connected) throw new Error('OBS desconectado. No se pudieron controlar sus fuentes.');
    const pinnedGeneration = this.activeGeneration;
    const failures: string[] = [];
    let hidden = 0;
    const seenGroups = new Set<string>();
    const seenPairs = new Set<string>();
    const settingsCache = new Map<
      string,
      ReturnType<typeof classifyManagedBrowserSourceSettings> | { verdict: 'ERROR'; reason: string }
    >();

    const verifySourceSettings = async (sourceName: string) => {
      const cached = settingsCache.get(sourceName);
      if (cached) return cached;
      try {
        const res = await this.sendRequest<{ inputSettings?: EmergencyClearInputSettings }>('GetInputSettings', { inputName: sourceName });
        const cls = classifyManagedBrowserSourceSettings(res?.inputSettings, { allowedOrigins: options?.allowedOrigins });
        settingsCache.set(sourceName, cls);
        return cls;
      } catch (err: any) {
        const out = { verdict: 'ERROR' as const, reason: String(err?.message || 'error GetInputSettings') };
        settingsCache.set(sourceName, out);
        return out;
      }
    };

    const clearContainer = async (containerName: string, items: any[], isGroup: boolean) => {
      for (const item of items) {
        if (!this.status.connected || this.activeGeneration !== pinnedGeneration) {
          failures.push('Sesión OBS interrumpida durante despeje');
          return;
        }
        if (item?.isGroup === true && typeof item.sourceName === 'string' && item.sourceName.trim()) {
          if (!seenGroups.has(item.sourceName)) {
            seenGroups.add(item.sourceName);
            try {
              const gRes = await this.sendRequest<{ sceneItems?: any[] }>('GetGroupSceneItemList', { sceneName: item.sourceName });
              if (!gRes || !Array.isArray(gRes.sceneItems)) {
                failures.push(`${containerName}/${item.sourceName}: respuesta GetGroupSceneItemList malformada`);
                continue;
              }
              await clearContainer(item.sourceName, gRes.sceneItems, true);
            } catch (ge: any) {
              failures.push(`${containerName}/${item.sourceName}: ${ge.message}`);
            }
          }
          continue;
        }
        if (typeof item?.sceneItemId !== 'number' || !Number.isInteger(item.sceneItemId)) continue;
        const itemId = item.sceneItemId;
        const key = `${containerName}::${itemId}`;
        if (seenPairs.has(key)) continue;
        seenPairs.add(key);
        if (item?.inputKind !== 'browser_source' || item?.sceneItemEnabled !== true || typeof item?.sourceName !== 'string') continue;

        const cls = await verifySourceSettings(item.sourceName);
        if (cls.verdict === 'EXTERNAL') continue;
        if (cls.verdict !== 'MANAGED') {
          failures.push(`${containerName}/${item.sourceName}: ${cls.reason}`);
          continue;
        }
        try {
          await this.sendRequest('SetSceneItemEnabled', { sceneName: containerName, sceneItemId: itemId, sceneItemEnabled: false });
          this.updateSourceState(containerName, itemId, false, isGroup);
          hidden += 1;
        } catch (e: any) {
          failures.push(`${containerName}/${item.sourceName}: ${e.message}`);
        }
      }
    };

    const list = await this.sendRequest<{ scenes?: { sceneName?: string }[] }>('GetSceneList');
    if (!list || !Array.isArray(list.scenes)) {
      failures.push('GetSceneList: respuesta malformada (falta lista scenes)');
      return { hidden, failures };
    }
    for (const scene of list.scenes) {
      if (!scene || typeof scene.sceneName !== 'string' || !scene.sceneName.trim()) {
        failures.push('GetSceneList: entrada de escena malformada');
        continue;
      }
      try {
        const items = await this.sendRequest<{ sceneItems?: any[] }>('GetSceneItemList', { sceneName: scene.sceneName });
        if (!items || !Array.isArray(items.sceneItems)) {
          failures.push(`${scene.sceneName}: respuesta GetSceneItemList malformada`);
          continue;
        }
        await clearContainer(scene.sceneName, items.sceneItems, false);
      } catch (e: any) {
        failures.push(`${scene.sceneName}: ${e.message}`);
      }
    }
    return { hidden, failures };
  }
}

export const obsService = OBSWebSocketService.getInstance();
