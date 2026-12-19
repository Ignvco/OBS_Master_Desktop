/**
 * OBS MASTER V5.0 — Broadcast Guardian Core & Protected Command Dispatcher
 * (Checkpoints 06.4–06.19).
 *
 * Centralizes operational safety policies, TOCTOU-hardened action-bound confirmations,
 * protected StartStream / StopStream / Scene / Transition / Publication dispatch,
 * specialized Emergency Graphics Clear (managed Browser Sources only), and a bounded
 * sanitized Operator Action Audit Trail.
 *
 * Fundamental Principles:
 * - Never auto-starts or auto-stops streams/recordings due to alerts or reconnects.
 * - Never replays sensitive commands across WebSocket reconnects.
 * - Never treats OBS_DISCONNECTED or UNKNOWN visibility as confirmed off-air.
 * - Never blocks offline editorial draft editing (Class B) when OBS is down.
 * - Never claims Guardian controls actions executed directly inside OBS Studio.
 */

import {
  DIRECT_OBS_YOUTUBE_PROFILE,
  EXTERNAL_PLATFORM_PROFILE,
  OPERATION_CLASSIFICATION,
  type ConfirmationGrant,
  type DispatchLifecycleState,
  type EmergencyClearExcludedSource,
  type EmergencyClearReport,
  type GuardianActionId,
  type GuardianDecision,
  type GuardianResult,
  type LiveGraphicProtectionState,
  type OperationalState,
  type OperatorAuditEntry,
  type ProductionProfile,
  type ProductionProfileConfig,
} from './guardianTypes.ts';
import { evaluatePreflight, type PreflightInput, type PreflightReport } from './preflightEngine.ts';
import {
  evaluateSourceVisibilityInProgram,
  type ReconciledSceneGraph,
} from '../obsStateReconciler.ts';
import { nowMonotonicMs } from '../telemetry/telemetryContract.ts';
import { CUSTOM_ID_PATTERN } from '../../utils/componentRegistry.ts';

export interface GuardianContextSnapshot {
  obsConnectionState: string;
  obsConnectionGeneration: number;
  obsAuthenticated: boolean;
  obsSynchronized: boolean;
  obsGraph: ReconciledSceneGraph;
  obsStateFreshnessMs: number | null;
  streamActive: boolean | null;
  streamReconnecting: boolean;
  recordingActive: boolean | null;
  virtualCamActive: boolean | null;
  studioMode: boolean;
  sceneCollectionName: string;
  sceneCollectionKnown: boolean;
  graphicsEngineStatus: 'READY' | 'DEGRADED' | 'OFFLINE' | 'UNKNOWN';
  graphicsEngineFreshnessMs?: number | null;
  graphicsEngineStale?: boolean;
  graphicsEngineStatusReason?: string;
  graphicsEngineInstanceId?: string | null;
  graphicsEngineDataDirHash?: string | null;
  persistenceBlocked: boolean;
  persistenceStatus?: string | null;
  recoveryStatus?: string | null;
  /** Explicit result of live confirm-time OBS revalidation (09H-R1). When false, critical dispatch MUST abort with 0 commands. */
  obsRevalidationConfirmed?: boolean;
  publishedMediaUrls: Set<string>;
  publishedGraphicStates: Record<string, { visibleInOBS?: boolean; obsVisibilityState?: string; linkedSourceName?: string }>;
  stationRevision: number;
  audioSources: PreflightInput['audioSources'];
  targetFps?: number | null;
  activeFps: number | null;
  hostAvailableMemoryGib: number | null;
  hostCpuTempC: number | null;
  activeAlertCount: number;
  criticalAlertCount: number;
}

export interface EvaluateActionParams {
  actionId: GuardianActionId;
  targetKey?: string;
  targetSceneName?: string;
  targetSourceName?: string;
  targetGraphicId?: string;
  targetMediaUrl?: string;
  expectedStationRevision?: number;
  isDraftOnly?: boolean;
  /** Explicit opt-in for protected live publication while a graphic is POTENTIALLY_VISIBLE (07.1.A). */
  allowLivePublication?: boolean;
  /** Content hash of the exact draft payload bound into the single-use confirmation grant. */
  contentHash?: string;
  /** Pre-validated media asset references for protected live publication. */
  mediaAssetsValid?: boolean;
  sharedAcrossScenes?: boolean;
  nestedSceneReference?: boolean;
  confirmationTokenId?: string;
  nowMonoMs?: number;
}

export interface ProtectedDispatchOutcome<T = unknown> {
  actionId: GuardianActionId;
  lifecycleState: DispatchLifecycleState;
  decision: GuardianDecision;
  reasonCode: string;
  message: string;
  confirmationGrant?: ConfirmationGrant;
  data?: T;
}

export interface EmergencyClearInputSettings {
  url?: unknown;
  is_local_file?: unknown;
  local_file?: unknown;
  [key: string]: unknown;
}

export interface EmergencyClearAdapter {
  isConnected: () => boolean;
  /** Optional active connection generation getter to abort writes on session/generation drift (10A-R3). */
  getConnectionGeneration?: () => number;
  /** Optional session instance identifier getter to detect session replacement mid-clear (10A-R3). */
  getSessionInstanceId?: () => string;
  getSceneList: () => Promise<{ scenes?: Array<{ sceneName?: unknown }> } | null | undefined>;
  getSceneItemList: (sceneName: string) => Promise<{ sceneItems?: any[] } | null | undefined>;
  getGroupSceneItemList?: (groupName: string) => Promise<{ sceneItems?: any[] } | null | undefined>;
  /** Optional URL/identity verifier so Emergency Clear does not rely solely on source names (07.1.B / 10A-R3). */
  getInputSettings?: (sourceName: string) => Promise<{ inputSettings?: EmergencyClearInputSettings } | null | undefined>;
  setSceneItemEnabled: (sceneName: string, sceneItemId: number, enabled: boolean, isGroup?: boolean) => Promise<void>;
  /** Optional post-clear state verifier: ACK alone is insufficient to declare ALL_CLEAR (07.1.B / 10A-R2). */
  getSceneItemEnabled?: (containerName: string, sceneItemId: number, isGroup?: boolean) => Promise<{ sceneItemEnabled: boolean }>;
  reconcileAfterClear?: () => Promise<void>;
}

export interface EmergencyClearOptions {
  /** Additional allowed loopback origins (e.g. window.location.origin when running on an ephemeral local port). */
  allowedOrigins?: string[];
  /** Result of the local HTML overlay hide step performed alongside OBS clearing. */
  htmlClearResult?: { ok: boolean; error?: string };
}

export type ManagedOverlayUrlClassification =
  | { verdict: 'MANAGED'; overlayKind: 'standard' | 'custom'; overlayKey: string }
  | { verdict: 'EXTERNAL'; reason: string }
  | { verdict: 'AMBIGUOUS'; reason: string };

const VALID_STANDARD_OVERLAY_TYPES = new Set<string>([
  'banner',
  'lower-third',
  'chapter',
  'section',
  'question',
  'quote',
  'scripture',
  'social',
  'social-pill',
  'logo-bug',
  'ticker',
  'editorial',
  'waiting',
  'break',
  'outro',
]);

const LOOPBACK_HOSTS = new Set<string>(['127.0.0.1', 'localhost', '[::1]', '::1']);

function effectivePort(parsed: URL): string {
  if (parsed.port) return parsed.port;
  return parsed.protocol === 'https:' ? '443' : '80';
}

function collectAllowedLocalPorts(allowedOrigins?: string[]): Set<string> {
  // Always admit standard local Graphics Engine port 3000 for lab & production compatibility.
  const ports = new Set<string>(['3000']);
  const candidates: string[] = [...(allowedOrigins || [])];
  if (typeof window !== 'undefined' && typeof window.location?.origin === 'string') {
    candidates.push(window.location.origin);
  }
  for (const origin of candidates) {
    try {
      const u = new URL(origin);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) {
        ports.add(effectivePort(u));
      }
    } catch {
      /* ignore invalid candidate origins */
    }
  }
  return ports;
}

/**
 * Strict URL-parser classifier for OBS Browser Source ownership verification (10A-R2).
 * Never trusts source name, alias, port, or browser_source kind alone.
 * Distinguishes:
 * - MANAGED: loopback origin on allowed engine port + '/' or '/index.html' + valid ?overlay=<type> OR ?overlayId=<gfx-...>
 * - EXTERNAL: unequivocally foreign origin, disallowed scheme (file:/data:), unrelated local port/path, or unknown overlay id
 * - AMBIGUOUS: empty, missing, unparseable, or contradictory URL (cannot prove safe exclusion or ownership)
 */
export function classifyManagedOverlayUrl(
  rawUrl: unknown,
  options?: { allowedOrigins?: string[] },
): ManagedOverlayUrlClassification {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { verdict: 'AMBIGUOUS', reason: 'URL ausente o vacía' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { verdict: 'AMBIGUOUS', reason: 'URL malformada o no analizable' };
  }

  if (parsed.protocol === 'file:' || parsed.protocol === 'data:' || parsed.protocol === 'about:' || parsed.protocol === 'blob:') {
    return { verdict: 'EXTERNAL', reason: `Esquema no admitido (${parsed.protocol})` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { verdict: 'EXTERNAL', reason: `Protocolo no admitido (${parsed.protocol})` };
  }

  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    return { verdict: 'EXTERNAL', reason: 'Origen externo no perteneciente a OBS MASTER' };
  }

  const allowedPorts = collectAllowedLocalPorts(options?.allowedOrigins);
  if (!allowedPorts.has(effectivePort(parsed))) {
    return { verdict: 'EXTERNAL', reason: `Puerto local ajeno (${effectivePort(parsed)})` };
  }

  if (parsed.pathname !== '/' && parsed.pathname !== '/index.html') {
    return { verdict: 'EXTERNAL', reason: `Ruta local ajena (${parsed.pathname})` };
  }

  const overlayParam = parsed.searchParams.get('overlay');
  const overlayIdParam = parsed.searchParams.get('overlayId');

  if (overlayParam !== null && overlayIdParam !== null) {
    return { verdict: 'AMBIGUOUS', reason: 'Parámetros overlay y overlayId simultáneos' };
  }
  if (overlayParam !== null) {
    if (VALID_STANDARD_OVERLAY_TYPES.has(overlayParam)) {
      return { verdict: 'MANAGED', overlayKind: 'standard', overlayKey: overlayParam };
    }
    return { verdict: 'EXTERNAL', reason: 'Identificador overlay no reconocido por OBS MASTER' };
  }
  if (overlayIdParam !== null) {
    if (CUSTOM_ID_PATTERN.test(overlayIdParam)) {
      return { verdict: 'MANAGED', overlayKind: 'custom', overlayKey: overlayIdParam };
    }
    return { verdict: 'EXTERNAL', reason: 'Identificador overlayId fuera del contrato' };
  }
  return { verdict: 'EXTERNAL', reason: 'Sin parámetro overlay/overlayId reconocido' };
}

export function isManagedOverlayUrl(
  url: string | undefined,
  options?: { allowedOrigins?: string[] },
): boolean {
  return classifyManagedOverlayUrl(url, options).verdict === 'MANAGED';
}

/**
 * Classifies OBS `browser_source` `inputSettings` BEFORE interpreting `url` (10A-R3).
 * - When `is_local_file === true`, OBS retains any previous `url` string even though it renders `local_file`;
 *   the source MUST be preserved as EXTERNAL (0 writes).
 * - When `is_local_file` has a non-boolean type, or `local_file` is populated while `is_local_file` is omitted,
 *   or `inputSettings` itself is missing/malformed, the source is classified AMBIGUOUS (preserved untouched + uncertainty).
 * - When `is_local_file === false` or omitted (OBS default) with no non-empty `local_file`, delegates to strict URL parser.
 */
export function classifyManagedBrowserSourceSettings(
  inputSettings: unknown,
  options?: { allowedOrigins?: string[] },
): ManagedOverlayUrlClassification {
  if (!inputSettings || typeof inputSettings !== 'object' || Array.isArray(inputSettings)) {
    return { verdict: 'AMBIGUOUS', reason: 'Configuración inputSettings ausente o malformada' };
  }
  const settings = inputSettings as Record<string, unknown>;
  const isLocalFile = settings.is_local_file;
  const localFile = settings.local_file;

  if (isLocalFile === true) {
    return {
      verdict: 'EXTERNAL',
      reason: 'Archivo local activo en OBS (is_local_file=true); URL residual preservada sin modificar',
    };
  }
  if (isLocalFile !== undefined && typeof isLocalFile !== 'boolean') {
    return {
      verdict: 'AMBIGUOUS',
      reason: 'Propiedad is_local_file con tipo inválido; modo de fuente no verificable',
    };
  }
  if (isLocalFile === undefined) {
    if (typeof localFile === 'string' && localFile.trim().length > 0) {
      return {
        verdict: 'AMBIGUOUS',
        reason: 'Modo de archivo local ambiguo (local_file presente sin is_local_file explícito)',
      };
    }
    if (localFile !== undefined && localFile !== null && localFile !== '') {
      return {
        verdict: 'AMBIGUOUS',
        reason: 'Propiedad local_file con tipo inválido; modo de fuente no verificable',
      };
    }
  }

  return classifyManagedOverlayUrl(settings.url, options);
}

/**
 * Deterministic coordinator for concurrency between Graphic Publication, Visibility Toggles,
 * and Emergency Graphics Clear (10A-R3).
 * - Emergency Clear always has priority: starting a clear immediately bumps `clearEpoch`,
 *   invalidating any in-flight prior publication before it can commit or overwrite cleared state.
 * - A publication started while Emergency Clear is in flight is rejected cleanly without mutating state.
 * - Concurrent Emergency Clear invocations coalesce onto the single in-flight promise (anti-double-click).
 */
export class PublishClearCoordinator {
  private clearEpoch = 0;
  private clearInFlight: Promise<any> | null = null;
  private publishInFlight: Promise<any> | null = null;

  public getClearEpoch(): number {
    return this.clearEpoch;
  }

  public isClearInFlight(): boolean {
    return this.clearInFlight !== null;
  }

  public isPublishInFlight(): boolean {
    return this.publishInFlight !== null;
  }

  public async runPublish<T>(
    executor: (ctx: { clearEpoch: number; assertNotSuperseded: () => void }) => Promise<T>,
  ): Promise<T> {
    if (this.clearInFlight) {
      throw new Error('Despeje de emergencia en curso; espera a que finalice antes de publicar.');
    }
    if (this.publishInFlight) {
      throw new Error('Hay otra publicación en curso.');
    }
    const startEpoch = this.clearEpoch;
    const assertNotSuperseded = () => {
      if (this.clearEpoch !== startEpoch || this.clearInFlight !== null) {
        throw new Error('Publicación cancelada por despeje de emergencia en curso.');
      }
    };
    const task = executor({ clearEpoch: startEpoch, assertNotSuperseded });
    this.publishInFlight = task;
    try {
      return await task;
    } finally {
      if (this.publishInFlight === task) {
        this.publishInFlight = null;
      }
    }
  }

  public async runEmergencyClear<T>(executor: () => Promise<T>): Promise<T> {
    if (this.clearInFlight) {
      return await (this.clearInFlight as Promise<T>);
    }
    // Immediately invalidate any in-flight prior publication or show-graphic action
    this.clearEpoch += 1;
    const task = (async () => {
      // Wait for any in-flight publish to hit its abort checkpoint and settle before writing cleared HTML state
      if (this.publishInFlight) {
        await this.publishInFlight.catch(() => undefined);
      }
      return await executor();
    })();
    this.clearInFlight = task;
    try {
      return await task;
    } finally {
      if (this.clearInFlight === task) {
        this.clearInFlight = null;
      }
    }
  }
}

/**
 * Incompatible concurrent operations matrix (Checkpoint 07.1.C).
 * Prevents racing pairs such as START_STREAM/STOP_STREAM, PUBLISH/DELETE, PUBLISH/RESTORE,
 * SCENE_CHANGE/TRANSITION, and GRAPHICS_CLEAR/GRAPHICS_ACTIVATION.
 */
export const INCOMPATIBLE_OPERATION_PAIRS: Record<GuardianActionId, GuardianActionId[]> = {
  OBSERVE_STATUS: [],
  EXPORT_DIAGNOSTICS: [],
  EDIT_DRAFT: ['RESTORE_BACKUP'],
  ORGANIZE_LIBRARY: ['RESTORE_BACKUP'],
  START_STREAM: ['STOP_STREAM', 'RESTORE_BACKUP'],
  STOP_STREAM: ['START_STREAM', 'RESTORE_BACKUP'],
  PUBLISH_GRAPHIC: ['DELETE_MEDIA_ASSET', 'RESTORE_BACKUP', 'EMERGENCY_GRAPHICS_CLEAR'],
  DELETE_MEDIA_ASSET: ['PUBLISH_GRAPHIC', 'RESTORE_BACKUP'],
  RESTORE_BACKUP: ['PUBLISH_GRAPHIC', 'DELETE_MEDIA_ASSET', 'START_STREAM', 'STOP_STREAM', 'EMERGENCY_GRAPHICS_CLEAR', 'EDIT_DRAFT'],
  SET_PREVIEW_SCENE: ['TRIGGER_TRANSITION'],
  SET_PROGRAM_SCENE: ['TRIGGER_TRANSITION'],
  TRIGGER_TRANSITION: ['SET_PROGRAM_SCENE', 'SET_PREVIEW_SCENE'],
  TOGGLE_SOURCE_VISIBILITY: ['EMERGENCY_GRAPHICS_CLEAR'],
  EMERGENCY_GRAPHICS_CLEAR: ['TOGGLE_SOURCE_VISIBILITY', 'PUBLISH_GRAPHIC', 'RESTORE_BACKUP'],
};

const DEFAULT_MAX_FRESHNESS_MS = 10_000;
const DEFAULT_CONFIRMATION_TTL_MS = 15_000;
const MAX_AUDIT_ENTRIES = 500;

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Derives explicit operational state strictly from reconciled OBS state (Checkpoint 06.5).
 * Disconnected or stale state NEVER maps to OFF_AIR_CONFIRMED.
 */
export function deriveOperationalState(ctx: GuardianContextSnapshot, maxFreshnessMs = DEFAULT_MAX_FRESHNESS_MS): OperationalState {
  if (!ctx.obsAuthenticated || ['DISCONNECTED', 'RECONNECTING', 'AUTH_FAILED', 'INCOMPATIBLE', 'CIRCUIT_OPEN', 'STOPPING'].includes(ctx.obsConnectionState)) {
    return 'OBS_DISCONNECTED';
  }
  if (ctx.obsConnectionState === 'SYNCHRONIZING' || ctx.obsConnectionState === 'IDENTIFIED' || !ctx.obsSynchronized) {
    return 'OBS_SYNCHRONIZING';
  }
  if (ctx.obsStateFreshnessMs === null || ctx.obsStateFreshnessMs > maxFreshnessMs || !ctx.obsGraph.graphComplete || ctx.obsGraph.stale) {
    return 'STATE_UNKNOWN';
  }
  if (ctx.obsGraph.transitionInProgress) {
    return 'TRANSITION_IN_PROGRESS';
  }
  if (ctx.streamActive === true && ctx.streamReconnecting) {
    return 'STREAM_RECONNECTING';
  }
  if (ctx.streamActive === true) {
    return 'ON_AIR_CONFIRMED';
  }
  if (ctx.streamActive === false) {
    return 'OFF_AIR_CONFIRMED';
  }
  return 'STATE_UNKNOWN';
}

/**
 * Evaluates conservative Live Graphic Protection State (Checkpoint 06.13).
 * Any enabled reachable source in Program (direct, group, or nested scene) is treated as POTENTIALLY_VISIBLE.
 * Disconnected/stale/incomplete state NEVER yields CONFIRMED_NOT_VISIBLE.
 */
export function evaluateGraphicProtectionState(
  ctx: GuardianContextSnapshot,
  graphicId: string,
  options?: { isDraftOnly?: boolean; maxFreshnessMs?: number },
): LiveGraphicProtectionState {
  if (options?.isDraftOnly) return 'DRAFT';
  const record = ctx.publishedGraphicStates[graphicId];
  if (!record) return 'DRAFT';

  // If local persisted flag explicitly says visible or OBS visibility unknown -> never treat as hidden
  if (record.visibleInOBS === true) return 'POTENTIALLY_VISIBLE';

  const opState = deriveOperationalState(ctx, options?.maxFreshnessMs ?? DEFAULT_MAX_FRESHNESS_MS);
  if (opState === 'OBS_DISCONNECTED' || opState === 'OBS_SYNCHRONIZING' || opState === 'STATE_UNKNOWN' || opState === 'TRANSITION_IN_PROGRESS') {
    return 'UNKNOWN';
  }

  if (record.obsVisibilityState === 'OBS_VISIBILITY_UNKNOWN' && !record.linkedSourceName) {
    return 'UNKNOWN';
  }

  if (record.linkedSourceName) {
    const vis = evaluateSourceVisibilityInProgram(ctx.obsGraph, record.linkedSourceName, {
      maxFreshnessMs: options?.maxFreshnessMs ?? DEFAULT_MAX_FRESHNESS_MS,
    });
    if (vis === 'CONFIRMED_VISIBLE') return 'POTENTIALLY_VISIBLE';
    if (vis === 'CONFIRMED_NOT_VISIBLE') return 'CONFIRMED_NOT_VISIBLE';
    return 'UNKNOWN';
  }

  return record.obsVisibilityState === 'OBS_VISIBILITY_CONFIRMED' ? 'CONFIRMED_NOT_VISIBLE' : 'UNKNOWN';
}

export class BroadcastGuardian {
  private profile: ProductionProfileConfig = DIRECT_OBS_YOUTUBE_PROFILE;
  private readonly grants = new Map<string, ConfirmationGrant>();
  private readonly inFlightLocks = new Set<string>();
  private readonly inFlightActions = new Map<GuardianActionId, number>();
  private emergencyClearInFlight: Promise<EmergencyClearReport> | null = null;
  private readonly uncertainOutcomes = new Set<string>();
  private readonly auditTrail: OperatorAuditEntry[] = [];
  private readonly maxFreshnessMs: number;
  private readonly confirmationTtlMs: number;

  constructor(options?: { maxFreshnessMs?: number; confirmationTtlMs?: number; profile?: ProductionProfile }) {
    this.maxFreshnessMs = options?.maxFreshnessMs ?? DEFAULT_MAX_FRESHNESS_MS;
    this.confirmationTtlMs = options?.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
    if (options?.profile) {
      this.setProductionProfile(options.profile);
    }
  }

  public getProductionProfile(): ProductionProfileConfig {
    return { ...this.profile };
  }

  public setProductionProfile(mode: ProductionProfile): ProductionProfileConfig {
    this.profile = mode === 'EXTERNAL_PLATFORM_WORKFLOW'
      ? { ...EXTERNAL_PLATFORM_PROFILE }
      : { ...DIRECT_OBS_YOUTUBE_PROFILE };
    return this.getProductionProfile();
  }

  public runPreflight(ctx: GuardianContextSnapshot, nowWallMs = Date.now()): PreflightReport {
    const programScene = ctx.obsGraph.scenes.find((s) => s.name === ctx.obsGraph.currentProgramScene);
    const boundCount = programScene
      ? programScene.sources.filter((s) => s.type === 'browser_source').length
      : 0;

    return evaluatePreflight({
      profile: this.profile,
      obsConnectionState: ctx.obsConnectionState,
      obsAuthenticated: ctx.obsAuthenticated,
      obsSynchronized: ctx.obsSynchronized,
      obsGraphComplete: ctx.obsGraph.graphComplete,
      obsStateFreshnessMs: ctx.obsStateFreshnessMs,
      maxFreshnessMs: this.maxFreshnessMs,
      currentProgramScene: ctx.obsGraph.currentProgramScene,
      sceneCollectionKnown: ctx.sceneCollectionKnown,
      streamActive: ctx.streamActive,
      recordingActive: ctx.recordingActive,
      virtualCamActive: ctx.virtualCamActive,
      graphicsEngineStatus: ctx.graphicsEngineStatus,
      graphicsEngineFreshnessMs: ctx.graphicsEngineFreshnessMs,
      graphicsEngineStale: ctx.graphicsEngineStale,
      graphicsEngineStatusReason: ctx.graphicsEngineStatusReason,
      persistenceBlocked: ctx.persistenceBlocked,
      persistenceStatus: ctx.persistenceStatus,
      recoveryStatus: ctx.recoveryStatus,
      managedGraphicsBoundCount: boundCount,
      audioSources: ctx.audioSources,
      targetFps: ctx.targetFps ?? ctx.obsGraph.videoSettings?.fps ?? null,
      activeFps: ctx.activeFps,
      hostAvailableMemoryGib: ctx.hostAvailableMemoryGib,
      hostCpuTempC: ctx.hostCpuTempC,
      gpuUtilizationSupported: false,
      activeAlertCount: ctx.activeAlertCount,
      criticalAlertCount: ctx.criticalAlertCount,
      nowWallMs,
    });
  }

  /**
   * Core deterministic policy evaluator (Checkpoint 06.4).
   * Always returns an explainable GuardianResult (never a bare boolean).
   */
  public evaluateAction(ctx: GuardianContextSnapshot, params: EvaluateActionParams): GuardianResult {
    const opClass = OPERATION_CLASSIFICATION[params.actionId];
    const opState = deriveOperationalState(ctx, this.maxFreshnessMs);
    const nowMono = params.nowMonoMs ?? nowMonotonicMs();

    // Class A — Observation: always allowed
    if (opClass === 'A_OBSERVATION') {
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'OBSERVATION_ALLOWED',
        message: 'Operación de solo lectura permitida.',
        operationalState: opState,
      };
    }

    // Class B — Editorial (drafts, library organization): ALWAYS allowed even if OBS is offline!
    if (opClass === 'B_EDITORIAL') {
      if (ctx.persistenceBlocked) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'PERSISTENCE_RECOVERY_LOCKED',
          message: 'Persistencia bloqueada por recuperación pendiente (RECOVERY_LOCKED).',
          operationalState: opState,
        };
      }
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'EDITORIAL_DRAFT_ALLOWED',
        message: 'Edición de borrador segura permitida independientemente del estado de OBS.',
        operationalState: opState,
      };
    }

    // Block repeating an operation whose previous outcome is UNKNOWN until reconciled
    if (this.uncertainOutcomes.has(params.actionId)) {
      return {
        decision: 'STATE_UNKNOWN',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'PREVIOUS_OUTCOME_UNKNOWN',
        message: `El resultado previo de ${params.actionId} es desconocido tras desconexión; reconcilia el estado OBS antes de repetir.`,
        operationalState: opState,
      };
    }

    // Class E — Emergency Graphics Clear: fast path, NEVER blocked by optional telemetry alerts
    if (params.actionId === 'EMERGENCY_GRAPHICS_CLEAR') {
      if (!ctx.obsAuthenticated || opState === 'OBS_DISCONNECTED') {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'OBS_DISCONNECTED_FOR_PANIC',
          message: 'OBS WebSocket desconectado: no se puede confirmar el despeje de fuentes OBS (no se declara ALL CLEAR).',
          operationalState: opState,
        };
      }
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'EMERGENCY_CLEAR_AUTHORIZED',
        message: 'Despeje de emergencia autorizado únicamente para Browser Sources administradas por OBS MASTER.',
        operationalState: opState,
        requiredConnectionGeneration: ctx.obsConnectionGeneration,
        requiredStateRevision: ctx.obsGraph.revision,
      };
    }

    // Class D — Critical Operations
    if (params.actionId === 'START_STREAM') {
      if (ctx.obsRevalidationConfirmed === false) {
        if (params.confirmationTokenId) {
          this.grants.delete(params.confirmationTokenId);
        }
        return {
          decision: 'STATE_UNKNOWN',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'OBS_CONFIRM_REVALIDATION_FAILED',
          message: 'No se pudo revalidar en vivo el estado real de OBS al confirmar StartStream; operación cancelada (0 envíos). Solicita una nueva confirmación.',
          operationalState: 'STATE_UNKNOWN',
        };
      }
      if (opState === 'OBS_DISCONNECTED' || opState === 'OBS_SYNCHRONIZING' || opState === 'STATE_UNKNOWN') {
        return {
          decision: 'STATE_UNKNOWN',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: opState === 'OBS_DISCONNECTED' ? 'OBS_DISCONNECTED' : 'OBS_STATE_STALE_OR_UNKNOWN',
          message: `No se puede iniciar transmisión: estado OBS no confirmado (${opState}).`,
          operationalState: opState,
        };
      }
      if (opState === 'ON_AIR_CONFIRMED' || opState === 'STREAM_RECONNECTING') {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'STREAM_ALREADY_ACTIVE',
          message: 'OBS confirma que la transmisión ya está activa (ON AIR).',
          operationalState: opState,
        };
      }
      if (opState === 'TRANSITION_IN_PROGRESS') {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'TRANSITION_IN_PROGRESS',
          message: 'No se puede iniciar transmisión mientras hay una transición OBS en progreso.',
          operationalState: opState,
        };
      }
      const preflight = this.runPreflight(ctx);
      if (!preflight.readyToStart) {
        const failed = preflight.checks.filter((c) => c.blocking).map((c) => c.checkId).join(', ');
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'PREFLIGHT_BLOCKED',
          message: `Preflight incompleto; comprobaciones requeridas fallidas: ${failed}.`,
          operationalState: opState,
        };
      }
      return this.requireOrVerifyConfirmation(ctx, params, opClass, opState, nowMono, 'Confirmación explícita requerida para iniciar transmisión en vivo (StartStream).');
    }

    if (params.actionId === 'STOP_STREAM') {
      if (ctx.obsRevalidationConfirmed === false) {
        if (params.confirmationTokenId) {
          this.grants.delete(params.confirmationTokenId);
        }
        return {
          decision: 'STATE_UNKNOWN',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'OBS_CONFIRM_REVALIDATION_FAILED',
          message: 'No se pudo revalidar en vivo el estado real de OBS al confirmar StopStream; operación cancelada (0 envíos). Solicita una nueva confirmación.',
          operationalState: 'STATE_UNKNOWN',
        };
      }
      if (opState === 'OBS_DISCONNECTED' || opState === 'OBS_SYNCHRONIZING' || opState === 'STATE_UNKNOWN') {
        return {
          decision: 'STATE_UNKNOWN',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'OBS_STATE_UNKNOWN_FOR_STOP',
          message: `No se puede confirmar detención de transmisión en estado ${opState}.`,
          operationalState: opState,
        };
      }
      if (opState === 'OFF_AIR_CONFIRMED') {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'STREAM_ALREADY_STOPPED',
          message: 'OBS confirma que la transmisión ya se encuentra detenida (OFF AIR).',
          operationalState: opState,
        };
      }
      return this.requireOrVerifyConfirmation(ctx, params, opClass, opState, nowMono, 'Confirmación reforzada requerida para detener transmisión activa (StopStream).');
    }

    if (params.actionId === 'DELETE_MEDIA_ASSET') {
      if (ctx.persistenceBlocked) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'PERSISTENCE_RECOVERY_LOCKED',
          message: 'Persistencia bloqueada por recuperación pendiente.',
          operationalState: opState,
        };
      }
      if (params.targetMediaUrl && ctx.publishedMediaUrls.has(params.targetMediaUrl)) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'MEDIA_IN_USE_PUBLISHED',
          message: 'No se puede eliminar un recurso multimedia referenciado por una gráfica publicada.',
          operationalState: opState,
        };
      }
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'MEDIA_UNUSED_ALLOWED',
        message: 'Recurso no referenciado por gráficas publicadas; eliminación permitida.',
        operationalState: opState,
      };
    }

    if (params.actionId === 'RESTORE_BACKUP') {
      if (!ctx.persistenceBlocked) {
        for (const id of Object.keys(ctx.publishedGraphicStates)) {
          const gState = evaluateGraphicProtectionState(ctx, id, { maxFreshnessMs: this.maxFreshnessMs });
          if (gState === 'POTENTIALLY_VISIBLE' || gState === 'UNKNOWN') {
            return {
              decision: 'DENY',
              actionId: params.actionId,
              operationClass: opClass,
              reasonCode: gState === 'POTENTIALLY_VISIBLE' ? 'RESTORE_BLOCKED_GRAPHIC_VISIBLE' : 'RESTORE_BLOCKED_VISIBILITY_UNKNOWN',
              message: `Restauración bloqueada: gráfica «${id}» en estado ${gState}. Retírala y confirma en OBS antes de restaurar.`,
              operationalState: opState,
            };
          }
        }
      }
      return this.requireOrVerifyConfirmation(ctx, params, opClass, opState, nowMono, 'Confirmación explícita requerida para restaurar respaldo completo de la estación.');
    }

    // Class C — Audiovisual Operations
    if (params.actionId === 'PUBLISH_GRAPHIC') {
      if (ctx.persistenceBlocked) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'PERSISTENCE_RECOVERY_LOCKED',
          message: 'Publicación bloqueada por journal corrupto pendiente.',
          operationalState: opState,
        };
      }
      if (params.expectedStationRevision !== undefined && params.expectedStationRevision !== ctx.stationRevision) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'STALE_EDITORIAL_REVISION',
          message: `Revisión editorial obsoleta (esperada ${params.expectedStationRevision}, actual ${ctx.stationRevision}).`,
          operationalState: opState,
        };
      }
      if (params.targetGraphicId) {
        const prot = evaluateGraphicProtectionState(ctx, params.targetGraphicId, { maxFreshnessMs: this.maxFreshnessMs });
        if (prot === 'POTENTIALLY_VISIBLE') {
          // 07.1.A — Distinguish DIRECT_PUBLISHED_MUTATION (always DENY) from EXPLICIT_PROTECTED_PUBLICATION
          if (!params.allowLivePublication) {
            return {
              decision: 'DENY',
              actionId: params.actionId,
              operationClass: opClass,
              reasonCode: 'PUBLISHED_GRAPHIC_POTENTIALLY_VISIBLE',
              message: `La gráfica «${params.targetGraphicId}» está potencialmente visible en Program. Retírala del aire o utiliza Publicación Protegida explícita.`,
              operationalState: opState,
            };
          }
          // Protected live publication requires confirmed operational state, exact revision, contentHash, and valid assets
          if (opState !== 'ON_AIR_CONFIRMED' && opState !== 'OFF_AIR_CONFIRMED') {
            return {
              decision: 'STATE_UNKNOWN',
              actionId: params.actionId,
              operationClass: opClass,
              reasonCode: 'LIVE_PUBLICATION_STATE_UNCONFIRMED',
              message: `Publicación protegida en vivo bloqueada: estado operativo no confirmado (${opState}).`,
              operationalState: opState,
            };
          }
          if (params.expectedStationRevision === undefined || !params.contentHash || params.mediaAssetsValid === false) {
            return {
              decision: 'DENY',
              actionId: params.actionId,
              operationClass: opClass,
              reasonCode: 'LIVE_PUBLICATION_PRECONDITIONS_MISSING',
              message: 'Publicación protegida en vivo requiere revisión editorial exacta, hash de contenido y recursos multimedia válidos.',
              operationalState: opState,
            };
          }
          return this.requireOrVerifyConfirmation(
            ctx,
            params,
            opClass,
            opState,
            nowMono,
            `Publicación protegida en vivo sobre gráfica visible «${params.targetGraphicId}» (rev ${ctx.stationRevision}, hash ${params.contentHash.slice(0, 8)}). La revisión previa se conservará en el historial.`,
          );
        }
        if (prot === 'UNKNOWN') {
          return {
            decision: 'STATE_UNKNOWN',
            actionId: params.actionId,
            operationClass: opClass,
            reasonCode: 'GRAPHIC_VISIBILITY_UNKNOWN',
            message: `Visibilidad en OBS desconocida para «${params.targetGraphicId}». No se trata UNKNOWN como fuera del aire.`,
            operationalState: opState,
          };
        }
      }
      return this.requireOrVerifyConfirmation(ctx, params, opClass, opState, nowMono, 'Confirmación requerida para publicar borrador sobre snapshot publicado.');
    }

    // OBS Scene / Transition / Visibility (Class C)
    if (opState === 'OBS_DISCONNECTED' || opState === 'OBS_SYNCHRONIZING' || opState === 'STATE_UNKNOWN') {
      return {
        decision: 'STATE_UNKNOWN',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'OBS_STATE_NOT_CONFIRMED',
        message: `Operación OBS rechazada: estado operativo ${opState}.`,
        operationalState: opState,
      };
    }

    if (opState === 'TRANSITION_IN_PROGRESS' && (params.actionId === 'SET_PROGRAM_SCENE' || params.actionId === 'TRIGGER_TRANSITION')) {
      return {
        decision: 'DENY',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'TRANSITION_IN_PROGRESS',
        message: 'Hay una transición de escena en curso en OBS; espera a que finalice.',
        operationalState: opState,
      };
    }

    if (!ctx.sceneCollectionKnown) {
      return {
        decision: 'STATE_UNKNOWN',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'SCENE_COLLECTION_UNKNOWN',
        message: 'La colección de escenas cambió o no está confirmada; sincronizando OBS.',
        operationalState: opState,
      };
    }

    if (params.actionId === 'SET_PREVIEW_SCENE' || params.actionId === 'SET_PROGRAM_SCENE') {
      const sceneExists = Boolean(params.targetSceneName && ctx.obsGraph.scenes.some((s) => s.name === params.targetSceneName));
      if (!sceneExists) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'SCENE_NOT_FOUND',
          message: `La escena «${params.targetSceneName || ''}» no existe en la colección reconciliada de OBS.`,
          operationalState: opState,
        };
      }
      // Routine Preview switch or Program switch when OFF AIR -> ALLOW without modal friction!
      if (params.actionId === 'SET_PREVIEW_SCENE' || opState === 'OFF_AIR_CONFIRMED') {
        return {
          decision: 'ALLOW',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'ROUTINE_SCENE_SWITCH_ALLOWED',
          message: 'Cambio de escena permitido.',
          operationalState: opState,
          requiredConnectionGeneration: ctx.obsConnectionGeneration,
          requiredStateRevision: ctx.obsGraph.revision,
        };
      }
      // Direct Program switch while ON AIR without Studio Mode -> protect against accidental live cut
      if (!ctx.studioMode) {
        return this.requireOrVerifyConfirmation(ctx, params, opClass, opState, nowMono, `Cambio directo a Program («${params.targetSceneName}») mientras estás ON AIR sin Modo Estudio.`);
      }
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'PROGRAM_SCENE_ALLOWED',
        message: 'Cambio de Program permitido.',
        operationalState: opState,
        requiredConnectionGeneration: ctx.obsConnectionGeneration,
        requiredStateRevision: ctx.obsGraph.revision,
      };
    }

    if (params.actionId === 'TRIGGER_TRANSITION') {
      if (!ctx.studioMode) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'STUDIO_MODE_DISABLED',
          message: 'Activa Modo Estudio en OBS antes de ejecutar una transición.',
          operationalState: opState,
        };
      }
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'TRANSITION_ALLOWED',
        message: 'Transición Studio Mode autorizada.',
        operationalState: opState,
        requiredConnectionGeneration: ctx.obsConnectionGeneration,
        requiredStateRevision: ctx.obsGraph.revision,
      };
    }

    if (params.actionId === 'TOGGLE_SOURCE_VISIBILITY') {
      const targetScene = params.targetSceneName || ctx.obsGraph.currentProgramScene;
      const items = ctx.obsGraph.detailedByScene[targetScene] || [];
      const matched = params.targetSourceName
        ? items.filter((it) => it.name.trim().toLocaleLowerCase() === params.targetSourceName!.trim().toLocaleLowerCase())
        : [];
      if (matched.length === 0) {
        return {
          decision: 'DENY',
          actionId: params.actionId,
          operationClass: opClass,
          reasonCode: 'SOURCE_NOT_FOUND',
          message: `La fuente «${params.targetSourceName || ''}» no existe o fue eliminada de «${targetScene}».`,
          operationalState: opState,
        };
      }
      if (params.sharedAcrossScenes || params.nestedSceneReference) {
        return this.requireOrVerifyConfirmation(ctx, params, opClass, opState, nowMono, `La fuente «${params.targetSourceName}» es compartida o pertenece a una escena anidada; confirma la operación.`);
      }
      return {
        decision: 'ALLOW',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'SOURCE_VISIBILITY_ALLOWED',
        message: 'Cambio de visibilidad de fuente permitido.',
        operationalState: opState,
        requiredConnectionGeneration: ctx.obsConnectionGeneration,
        requiredStateRevision: ctx.obsGraph.revision,
      };
    }

    return {
      decision: 'DENY',
      actionId: params.actionId,
      operationClass: opClass,
      reasonCode: 'UNHANDLED_ACTION',
      message: 'Acción no autorizada por política por defecto (fail-closed).',
      operationalState: opState,
    };
  }

  private requireOrVerifyConfirmation(
    ctx: GuardianContextSnapshot,
    params: EvaluateActionParams,
    opClass: GuardianResult['operationClass'],
    opState: OperationalState,
    nowMono: number,
    promptMessage: string,
  ): GuardianResult {
    const targetKey = params.targetKey || params.targetGraphicId || params.targetSceneName || params.targetSourceName || 'global';
    if (!params.confirmationTokenId) {
      return {
        decision: 'REQUIRE_CONFIRMATION',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'CONFIRMATION_REQUIRED',
        message: promptMessage,
        operationalState: opState,
        requiredConnectionGeneration: ctx.obsConnectionGeneration,
        requiredStateRevision: ctx.obsGraph.revision,
        confirmationTtlMs: this.confirmationTtlMs,
        expiresAtMonoMs: nowMono + this.confirmationTtlMs,
      };
    }

    const grant = this.grants.get(params.confirmationTokenId);
    if (!grant) {
      return {
        decision: 'DENY',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'CONFIRMATION_INVALID',
        message: 'Token de confirmación inexistente o revocado.',
        operationalState: opState,
      };
    }
    if (grant.used) {
      return {
        decision: 'DENY',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'CONFIRMATION_REUSED',
        message: 'La confirmación ya fue utilizada y no puede reutilizarse.',
        operationalState: opState,
      };
    }
    if (nowMono > grant.expiresAtMonoMs) {
      return {
        decision: 'DENY',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'CONFIRMATION_EXPIRED',
        message: 'La confirmación expiró; solicita una nueva verificación.',
        operationalState: opState,
      };
    }
    if (grant.actionId !== params.actionId || grant.targetKey !== targetKey) {
      return {
        decision: 'DENY',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'CONFIRMATION_SCOPE_MISMATCH',
        message: 'La confirmación pertenece a otra acción u objetivo.',
        operationalState: opState,
      };
    }
    if (
      grant.requiredConnectionGeneration !== ctx.obsConnectionGeneration
      || grant.requiredStateRevision !== ctx.obsGraph.revision
      || grant.requiredProgramScene !== ctx.obsGraph.currentProgramScene
      || grant.requiredCollection !== ctx.sceneCollectionName
      || (grant.requiredContentHash !== undefined && grant.requiredContentHash !== params.contentHash)
      || (grant.requiredStationRevision !== undefined && grant.requiredStationRevision !== ctx.stationRevision)
      || (
        params.actionId !== 'STOP_STREAM'
        && grant.requiredGraphicsInstanceId !== undefined
        && grant.requiredGraphicsInstanceId !== (ctx.graphicsEngineInstanceId ?? null)
      )
      || (
        params.actionId !== 'STOP_STREAM'
        && grant.requiredGraphicsDataDirHash !== undefined
        && grant.requiredGraphicsDataDirHash !== (ctx.graphicsEngineDataDirHash ?? null)
      )
    ) {
      return {
        decision: 'DENY',
        actionId: params.actionId,
        operationClass: opClass,
        reasonCode: 'CONFIRMATION_STALE_CONTEXT',
        message: 'El estado operativo o el contenido cambió después de confirmar (generación, revisión, Program, colección o hash); re-confirma.',
        operationalState: opState,
      };
    }

    return {
      decision: 'ALLOW',
      actionId: params.actionId,
      operationClass: opClass,
      reasonCode: 'CONFIRMED_AND_FRESH',
      message: 'Confirmación vinculada válida y estado operativo vigente.',
      operationalState: opState,
      requiredConnectionGeneration: ctx.obsConnectionGeneration,
      requiredStateRevision: ctx.obsGraph.revision,
    };
  }

  /**
   * Issues a single-use, expiring, action+target+state-bound confirmation grant (Checkpoint 06.6).
   */
  public issueConfirmation(
    ctx: GuardianContextSnapshot,
    actionId: GuardianActionId,
    targetKey = 'global',
    nowMono = nowMonotonicMs(),
    binding?: { contentHash?: string; stationRevision?: number },
  ): ConfirmationGrant {
    const grant: ConfirmationGrant = {
      tokenId: makeId('cfm'),
      actionId,
      targetKey,
      requiredConnectionGeneration: ctx.obsConnectionGeneration,
      requiredStateRevision: ctx.obsGraph.revision,
      requiredProgramScene: ctx.obsGraph.currentProgramScene,
      requiredCollection: ctx.sceneCollectionName,
      ...(binding?.contentHash !== undefined ? { requiredContentHash: binding.contentHash } : {}),
      ...(binding?.stationRevision !== undefined ? { requiredStationRevision: binding.stationRevision } : {}),
      ...(actionId !== 'STOP_STREAM' && ctx.graphicsEngineInstanceId !== undefined
        ? { requiredGraphicsInstanceId: ctx.graphicsEngineInstanceId }
        : {}),
      ...(actionId !== 'STOP_STREAM' && ctx.graphicsEngineDataDirHash !== undefined && ctx.graphicsEngineDataDirHash !== null
        ? { requiredGraphicsDataDirHash: ctx.graphicsEngineDataDirHash }
        : {}),
      issuedAtMonoMs: nowMono,
      expiresAtMonoMs: nowMono + this.confirmationTtlMs,
      used: false,
    };
    this.grants.set(grant.tokenId, grant);
    // Keep grant registry bounded
    if (this.grants.size > 100) {
      const oldest = this.grants.keys().next().value;
      if (oldest) this.grants.delete(oldest);
    }
    return { ...grant };
  }

  /**
   * Revokes all pending confirmations on disconnect, scene collection change, or manual cancel.
   */
  public invalidateAllConfirmations(): void {
    this.grants.clear();
  }

  /**
   * Clears uncertain command markers ONLY after authoritative OBS reconciliation completes.
   */
  public markStateReconciled(): void {
    this.uncertainOutcomes.clear();
  }

  /**
   * Protected Command Dispatcher (Checkpoints 06.6, 06.7, 06.10, 06.11, 06.17).
   * Enforces double-click mutex, immediate pre-dispatch TOCTOU re-validation, single-use grant consumption,
   * zero automatic retry, OUTCOME_UNKNOWN tracking, and sanitized operator audit trail.
   */
  public async dispatchProtected<T>(
    getLatestContext: () => GuardianContextSnapshot,
    params: EvaluateActionParams,
    executor: () => Promise<T>,
    reconciler?: () => Promise<boolean>,
  ): Promise<ProtectedDispatchOutcome<T>> {
    const requestedAt = new Date().toISOString();
    const targetKey = params.targetKey || params.targetGraphicId || params.targetSceneName || params.targetSourceName || 'global';
    const lockKey = `${params.actionId}::${targetKey}`;
    const ctxBefore = getLatestContext();
    const opClass = OPERATION_CLASSIFICATION[params.actionId];

    // Prevent double-click / concurrent duplicate dispatch
    if (this.inFlightLocks.has(lockKey)) {
      this.recordAudit({
        actionId: params.actionId,
        operationClass: opClass,
        requestedAt,
        targetType: targetKey,
        decision: 'DENY',
        reasonCode: 'DUPLICATE_IN_FLIGHT',
        connectionGeneration: ctxBefore.obsConnectionGeneration,
        stateRevision: ctxBefore.obsGraph.revision,
        confirmationStatus: 'DENIED',
        dispatchStatus: 'REJECTED',
        result: 'Operación duplicada bloqueada mientras existe otra en curso.',
        completedAt: new Date().toISOString(),
      });
      return {
        actionId: params.actionId,
        lifecycleState: 'REJECTED',
        decision: 'DENY',
        reasonCode: 'DUPLICATE_IN_FLIGHT',
        message: 'Ya existe una ejecución en curso para esta operación (protección doble clic).',
      };
    }

    // Prevent conflicting incompatible operations running simultaneously (Checkpoint 07.1.C)
    const conflicts = INCOMPATIBLE_OPERATION_PAIRS[params.actionId] || [];
    const activeConflict = conflicts.find((other) => (this.inFlightActions.get(other) ?? 0) > 0);
    if (activeConflict) {
      this.recordAudit({
        actionId: params.actionId,
        operationClass: opClass,
        requestedAt,
        targetType: targetKey,
        decision: 'DENY',
        reasonCode: 'CONFLICTING_OPERATION_IN_FLIGHT',
        connectionGeneration: ctxBefore.obsConnectionGeneration,
        stateRevision: ctxBefore.obsGraph.revision,
        confirmationStatus: 'DENIED',
        dispatchStatus: 'REJECTED',
        result: `Operación incompatible en curso (${activeConflict}); bloqueado ${params.actionId}.`,
        completedAt: new Date().toISOString(),
      });
      return {
        actionId: params.actionId,
        lifecycleState: 'REJECTED',
        decision: 'DENY',
        reasonCode: 'CONFLICTING_OPERATION_IN_FLIGHT',
        message: `Conflicto operacional: ${activeConflict} está en curso; espera a que finalice antes de ejecutar ${params.actionId}.`,
      };
    }

    // Re-evaluate policy immediately before dispatch (TOCTOU mitigation)
    const evalResult = this.evaluateAction(ctxBefore, params);

    if (evalResult.decision === 'REQUIRE_CONFIRMATION') {
      const grant = this.issueConfirmation(
        ctxBefore,
        params.actionId,
        targetKey,
        params.nowMonoMs,
        params.contentHash !== undefined || params.expectedStationRevision !== undefined
          ? { contentHash: params.contentHash, stationRevision: ctxBefore.stationRevision }
          : undefined,
      );
      this.recordAudit({
        actionId: params.actionId,
        operationClass: opClass,
        requestedAt,
        targetType: targetKey,
        decision: 'REQUIRE_CONFIRMATION',
        reasonCode: evalResult.reasonCode,
        connectionGeneration: ctxBefore.obsConnectionGeneration,
        stateRevision: ctxBefore.obsGraph.revision,
        confirmationStatus: 'REQUIRED',
        dispatchStatus: 'CONFIRMATION_REQUIRED',
        result: evalResult.message,
        completedAt: new Date().toISOString(),
      });
      return {
        actionId: params.actionId,
        lifecycleState: 'CONFIRMATION_REQUIRED',
        decision: 'REQUIRE_CONFIRMATION',
        reasonCode: evalResult.reasonCode,
        message: evalResult.message,
        confirmationGrant: grant,
      };
    }

    if (evalResult.decision !== 'ALLOW') {
      const confStatus: OperatorAuditEntry['confirmationStatus'] =
        evalResult.reasonCode === 'CONFIRMATION_EXPIRED' ? 'EXPIRED'
          : evalResult.reasonCode === 'CONFIRMATION_REUSED' ? 'REUSED'
            : evalResult.reasonCode === 'CONFIRMATION_STALE_CONTEXT' ? 'STALE_CONTEXT'
              : 'DENIED';
      this.recordAudit({
        actionId: params.actionId,
        operationClass: opClass,
        requestedAt,
        targetType: targetKey,
        decision: evalResult.decision,
        reasonCode: evalResult.reasonCode,
        connectionGeneration: ctxBefore.obsConnectionGeneration,
        stateRevision: ctxBefore.obsGraph.revision,
        confirmationStatus: confStatus,
        dispatchStatus: 'REJECTED',
        result: evalResult.message,
        completedAt: new Date().toISOString(),
      });
      return {
        actionId: params.actionId,
        lifecycleState: 'REJECTED',
        decision: evalResult.decision,
        reasonCode: evalResult.reasonCode,
        message: evalResult.message,
      };
    }

    // Consume single-use confirmation token BEFORE invoking executor
    let confStatus: OperatorAuditEntry['confirmationStatus'] = 'NOT_REQUIRED';
    if (params.confirmationTokenId) {
      const grant = this.grants.get(params.confirmationTokenId);
      if (grant) {
        grant.used = true;
        confStatus = 'CONFIRMED';
      }
    }

    this.inFlightLocks.add(lockKey);
    this.inFlightActions.set(params.actionId, (this.inFlightActions.get(params.actionId) ?? 0) + 1);
    try {
      const data = await executor();
      let finalState: DispatchLifecycleState = 'CONFIRMED';
      let resultMsg = 'Operación reconocida y confirmada.';

      if (reconciler) {
        const confirmed = await reconciler();
        if (!confirmed) {
          finalState = 'ACKNOWLEDGED';
          resultMsg = 'OBS acusó recibo (ACK), pero el estado final aún no se ha confirmado completamente.';
        }
      }

      this.recordAudit({
        actionId: params.actionId,
        operationClass: opClass,
        requestedAt,
        targetType: targetKey,
        decision: 'ALLOW',
        reasonCode: evalResult.reasonCode,
        connectionGeneration: ctxBefore.obsConnectionGeneration,
        stateRevision: ctxBefore.obsGraph.revision,
        confirmationStatus: confStatus,
        dispatchStatus: finalState,
        result: resultMsg,
        completedAt: new Date().toISOString(),
      });

      return {
        actionId: params.actionId,
        lifecycleState: finalState,
        decision: 'ALLOW',
        reasonCode: evalResult.reasonCode,
        message: resultMsg,
        data,
      };
    } catch (err: any) {
      const errMsg = String(err?.message || 'Error en ejecución OBS');
      const isUncertain = /desconect|cerrada|timeout|OUTCOME_UNKNOWN/i.test(errMsg);
      const lifecycle: DispatchLifecycleState = isUncertain ? 'OUTCOME_UNKNOWN' : 'REJECTED';
      if (isUncertain && (opClass === 'D_CRITICAL' || opClass === 'C_AUDIOVISUAL')) {
        this.uncertainOutcomes.add(params.actionId);
      }
      this.recordAudit({
        actionId: params.actionId,
        operationClass: opClass,
        requestedAt,
        targetType: targetKey,
        decision: 'ALLOW',
        reasonCode: isUncertain ? 'OUTCOME_UNKNOWN' : 'EXECUTOR_REJECTED',
        connectionGeneration: ctxBefore.obsConnectionGeneration,
        stateRevision: ctxBefore.obsGraph.revision,
        confirmationStatus: confStatus,
        dispatchStatus: lifecycle,
        result: errMsg.slice(0, 240),
        completedAt: new Date().toISOString(),
      });
      return {
        actionId: params.actionId,
        lifecycleState: lifecycle,
        decision: 'ALLOW',
        reasonCode: isUncertain ? 'OUTCOME_UNKNOWN' : 'EXECUTOR_REJECTED',
        message: errMsg,
      };
    } finally {
      this.inFlightLocks.delete(lockKey);
      const prevCnt = this.inFlightActions.get(params.actionId) ?? 0;
      if (prevCnt <= 1) this.inFlightActions.delete(params.actionId);
      else this.inFlightActions.set(params.actionId, prevCnt - 1);
    }
  }

  /**
   * Specialized Emergency Graphics Clear / Panic (Checkpoint 06.15 / 07.1.B / 10A-R2).
   * - Strictly verifies Browser Source URL identity via URL parser BEFORE mutating OBS when getInputSettings is available.
   * - Never relies solely on source name, alias, port, or browser_source kind.
   * - Preserves cameras, audio, backgrounds, external browsers, initially hidden sources, drafts, and outputs.
   * - Deduplicates by (containerName, sceneItemId), prevents concurrent double execution, verifies post-clear readback,
   *   and records exactly ONE audit entry per operation.
   * - Returns ALL_CLEAR only with complete verified evidence; PARTIAL on any failure or unverified identity; OBS_DISCONNECTED when offline.
   */
  public async executeEmergencyGraphicsClear(
    adapter: EmergencyClearAdapter,
    managedAliases: Set<string>,
    ctx: GuardianContextSnapshot,
    options?: EmergencyClearOptions,
  ): Promise<EmergencyClearReport> {
    if (this.emergencyClearInFlight) {
      return await this.emergencyClearInFlight;
    }

    const run = this.runEmergencyGraphicsClearInternal(adapter, managedAliases, ctx, options);
    this.emergencyClearInFlight = run;
    this.inFlightActions.set('EMERGENCY_GRAPHICS_CLEAR', (this.inFlightActions.get('EMERGENCY_GRAPHICS_CLEAR') ?? 0) + 1);
    try {
      return await run;
    } finally {
      if (this.emergencyClearInFlight === run) {
        this.emergencyClearInFlight = null;
      }
      const prev = this.inFlightActions.get('EMERGENCY_GRAPHICS_CLEAR') ?? 0;
      if (prev <= 1) this.inFlightActions.delete('EMERGENCY_GRAPHICS_CLEAR');
      else this.inFlightActions.set('EMERGENCY_GRAPHICS_CLEAR', prev - 1);
    }
  }

  private async runEmergencyGraphicsClearInternal(
    adapter: EmergencyClearAdapter,
    managedAliases: Set<string>,
    ctx: GuardianContextSnapshot,
    options?: EmergencyClearOptions,
  ): Promise<EmergencyClearReport> {
    const requestedAt = new Date().toISOString();
    const htmlCleared = options?.htmlClearResult ? options.htmlClearResult.ok : undefined;
    const htmlClearError = options?.htmlClearResult && !options.htmlClearResult.ok
      ? (options.htmlClearResult.error || 'Error al persistir estado HTML oculto')
      : undefined;

    if (!adapter.isConnected()) {
      const failures = ['OBS WebSocket desconectado; no se pudo verificar ni despejar fuentes OBS.'];
      if (htmlClearError) {
        failures.push(`HTML local: ${htmlClearError}`);
      }
      const report: EmergencyClearReport = {
        status: 'OBS_DISCONNECTED',
        attemptedManagedSources: 0,
        hiddenSources: 0,
        failures,
        untouchedNonManagedSources: 0,
        identityVerifiedCount: 0,
        postClearVerified: false,
        alreadyHiddenManagedSources: 0,
        excludedSources: [],
        uncertainSources: [],
        ...(htmlCleared !== undefined ? { htmlCleared } : {}),
        ...(htmlClearError !== undefined ? { htmlClearError } : {}),
        cameraTouched: false,
        audioTouched: false,
        streamTouched: false,
        recordingTouched: false,
        publishedContentPreserved: true,
        completedAt: new Date().toISOString(),
      };
      this.recordAudit({
        actionId: 'EMERGENCY_GRAPHICS_CLEAR',
        operationClass: 'E_EMERGENCY',
        requestedAt,
        targetType: 'managed_browser_sources',
        decision: 'DENY',
        reasonCode: 'OBS_DISCONNECTED_FOR_PANIC',
        connectionGeneration: ctx.obsConnectionGeneration,
        stateRevision: ctx.obsGraph.revision,
        confirmationStatus: 'NOT_REQUIRED',
        dispatchStatus: 'REJECTED',
        result: htmlCleared === true
          ? 'OBS desconectado; gráficas HTML ocultadas localmente, sin confirmación de OBS (no se declaró ALL_CLEAR).'
          : 'OBS desconectado; no se declaró ALL_CLEAR.',
        completedAt: report.completedAt,
      });
      return report;
    }

    const normalizedAliases = new Set([...managedAliases].map((a) => a.trim().toLocaleLowerCase()).filter(Boolean));
    const startGeneration = adapter.getConnectionGeneration
      ? adapter.getConnectionGeneration()
      : ctx.obsConnectionGeneration;
    const startSessionId = adapter.getSessionInstanceId
      ? adapter.getSessionInstanceId()
      : undefined;

    let attempted = 0;
    let hidden = 0;
    let untouchedNonManaged = 0;
    let alreadyHiddenManaged = 0;
    let identityVerifiedCount = 0;
    let postClearVerified = true;
    let sessionInterrupted = false;
    const failures: string[] = [];
    const excludedSources: EmergencyClearExcludedSource[] = [];
    const uncertainSources: EmergencyClearExcludedSource[] = [];
    const seenGroups = new Set<string>();
    const seenContainerItems = new Set<string>();
    const inputSettingsCache = new Map<
      string,
      { ok: true; inputSettings: unknown } | { ok: false; error: string }
    >();

    const sanitizeFailureDetail = (raw: unknown): string =>
      String(raw || 'error desconocido').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 220);

    const checkSessionIntact = (stage: string): boolean => {
      if (sessionInterrupted) return false;
      if (!adapter.isConnected()) {
        sessionInterrupted = true;
        postClearVerified = false;
        failures.push(`Sesión OBS desconectada durante ${stage}; se abortan operaciones restantes sin reintentar en la siguiente sesión.`);
        return false;
      }
      if (adapter.getConnectionGeneration) {
        const curGen = adapter.getConnectionGeneration();
        if (curGen !== startGeneration) {
          sessionInterrupted = true;
          postClearVerified = false;
          failures.push(`Cambio de generación OBS durante ${stage} (#${startGeneration} -> #${curGen}); escrituras restantes abortadas para proteger la sesión siguiente.`);
          return false;
        }
      }
      if (adapter.getSessionInstanceId && startSessionId !== undefined) {
        const curSid = adapter.getSessionInstanceId();
        if (curSid !== startSessionId) {
          sessionInterrupted = true;
          postClearVerified = false;
          failures.push(`Sesión OBS reemplazada durante ${stage}; escrituras restantes abortadas.`);
          return false;
        }
      }
      return true;
    };

    if (htmlClearError) {
      failures.push(`HTML local: ${sanitizeFailureDetail(htmlClearError)}`);
    }

    const resolveInputSettings = async (
      sourceName: string,
    ): Promise<{ ok: true; inputSettings: unknown } | { ok: false; error: string }> => {
      const cached = inputSettingsCache.get(sourceName);
      if (cached) return cached;
      try {
        const res = await adapter.getInputSettings!(sourceName);
        if (!res || typeof res !== 'object' || Array.isArray(res) || !('inputSettings' in res)) {
          const entry: { ok: false; error: string } = {
            ok: false,
            error: 'respuesta GetInputSettings malformada (falta inputSettings)',
          };
          inputSettingsCache.set(sourceName, entry);
          return entry;
        }
        const entry: { ok: true; inputSettings: unknown } = { ok: true, inputSettings: res.inputSettings };
        inputSettingsCache.set(sourceName, entry);
        return entry;
      } catch (err: any) {
        const entry: { ok: false; error: string } = {
          ok: false,
          error: sanitizeFailureDetail(err?.message || 'error al leer GetInputSettings'),
        };
        inputSettingsCache.set(sourceName, entry);
        return entry;
      }
    };

    const clearItemsInContainer = async (containerName: string, items: any[], isGroupContainer: boolean) => {
      for (const item of items) {
        if (!checkSessionIntact(`inspección de ${containerName}`)) return;

        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          postClearVerified = false;
          untouchedNonManaged += 1;
          uncertainSources.push({
            container: containerName,
            sourceName: '(elemento inválido)',
            sceneItemId: -1,
            reason: 'Entrada de elemento malformada en sceneItems',
          });
          failures.push(`${containerName}: entrada de elemento malformada en sceneItems; conservada sin modificar.`);
          continue;
        }

        const hasValidName = typeof item.sourceName === 'string' && item.sourceName.trim().length > 0;
        const sourceName = hasValidName ? item.sourceName.trim() : '';

        if (item.isGroup === true) {
          if (!hasValidName) {
            postClearVerified = false;
            untouchedNonManaged += 1;
            uncertainSources.push({
              container: containerName,
              sourceName: '(grupo sin nombre)',
              sceneItemId: Number.isInteger(item.sceneItemId) ? item.sceneItemId : -1,
              reason: 'Grupo con sourceName ausente o inválido',
            });
            failures.push(`${containerName}: grupo con nombre ausente o inválido; no se pudo inspeccionar.`);
            continue;
          }
          if (!seenGroups.has(sourceName)) {
            seenGroups.add(sourceName);
            if (adapter.getGroupSceneItemList) {
              try {
                const groupRes = await adapter.getGroupSceneItemList(sourceName);
                if (!checkSessionIntact(`GetGroupSceneItemList(${sourceName})`)) return;
                if (!groupRes || typeof groupRes !== 'object' || !Array.isArray(groupRes.sceneItems)) {
                  postClearVerified = false;
                  failures.push(`group:${sourceName}: respuesta malformada de GetGroupSceneItemList (propiedad sceneItems ausente o no es un arreglo).`);
                  continue;
                }
                await clearItemsInContainer(sourceName, groupRes.sceneItems, true);
              } catch (err: any) {
                postClearVerified = false;
                failures.push(`group:${sourceName}: ${sanitizeFailureDetail(err?.message || 'error al leer grupo')}`);
              }
            } else {
              postClearVerified = false;
              failures.push(`group:${sourceName}: adaptador sin soporte GetGroupSceneItemList`);
            }
          }
          continue;
        }

        const hasValidId = typeof item.sceneItemId === 'number' && Number.isInteger(item.sceneItemId) && item.sceneItemId >= 0;
        const hasValidEnabled = typeof item.sceneItemEnabled === 'boolean';
        const isBrowserSource = item.inputKind === 'browser_source';
        const hasUnknownKind = typeof item.inputKind !== 'string' || !item.inputKind.trim();

        if (!hasValidId || !hasValidName || !hasValidEnabled) {
          if (isBrowserSource || hasUnknownKind) {
            postClearVerified = false;
            untouchedNonManaged += 1;
            const label = hasValidName ? sourceName : '(sin nombre)';
            const idNum = hasValidId ? item.sceneItemId : -1;
            const reason = 'Identidad o estado del elemento incompleto/inválido (sceneItemId/sourceName/sceneItemEnabled)';
            uncertainSources.push({ container: containerName, sourceName: label, sceneItemId: idNum, reason });
            failures.push(`${containerName}/${label}: ${reason}; fuente conservada sin modificar.`);
          } else {
            untouchedNonManaged += 1;
          }
          continue;
        }

        const itemId = item.sceneItemId;
        const dedupKey = `${containerName}::${itemId}`;
        if (seenContainerItems.has(dedupKey)) {
          continue;
        }
        seenContainerItems.add(dedupKey);

        if (!isBrowserSource) {
          // Strictly preserve camera, audio, background, media, and any non-browser source!
          untouchedNonManaged += 1;
          continue;
        }

        const aliasMatch = normalizedAliases.has(sourceName.toLocaleLowerCase());
        let isManaged = false;

        if (adapter.getInputSettings) {
          if (!checkSessionIntact(`GetInputSettings(${sourceName})`)) return;
          // 10A-R3: Strictly verify active mode (is_local_file) AND parsed URL BEFORE any mutation. Never fall back to alias!
          const settings = await resolveInputSettings(sourceName);
          if (!checkSessionIntact(`post-GetInputSettings(${sourceName})`)) return;
          if (!settings.ok) {
            postClearVerified = false;
            untouchedNonManaged += 1;
            const reason = `No se pudo verificar configuración (${settings.error})`;
            uncertainSources.push({ container: containerName, sourceName, sceneItemId: itemId, reason });
            failures.push(`${containerName}/${sourceName}: ${reason}; fuente preservada sin modificar.`);
            continue;
          }
          const classification = classifyManagedBrowserSourceSettings(settings.inputSettings, {
            allowedOrigins: options?.allowedOrigins,
          });
          if (classification.verdict === 'MANAGED') {
            isManaged = true;
            identityVerifiedCount += 1;
          } else if (classification.verdict === 'EXTERNAL') {
            isManaged = false;
            untouchedNonManaged += 1;
            excludedSources.push({
              container: containerName,
              sourceName,
              sceneItemId: itemId,
              reason: classification.reason,
            });
            continue;
          } else {
            // AMBIGUOUS settings or URL: never touch; report uncertainty!
            postClearVerified = false;
            untouchedNonManaged += 1;
            uncertainSources.push({
              container: containerName,
              sourceName,
              sceneItemId: itemId,
              reason: classification.reason,
            });
            failures.push(`${containerName}/${sourceName}: configuración no verificable (${classification.reason}); fuente preservada sin modificar.`);
            continue;
          }
        } else {
          // Legacy unit-test adapter without getInputSettings (F06-29 compatibility only)
          isManaged = aliasMatch;
          if (!isManaged) {
            untouchedNonManaged += 1;
            excludedSources.push({
              container: containerName,
              sourceName,
              sceneItemId: itemId,
              reason: 'Fuente browser_source fuera del listado administrado',
            });
            continue;
          }
        }

        if (!item.sceneItemEnabled) {
          // Preserve already-hidden sources without issuing redundant SetSceneItemEnabled commands
          alreadyHiddenManaged += 1;
          continue;
        }

        // Guard immediately before write so a session drop or generation change NEVER mutates the next session!
        if (!checkSessionIntact(`SetSceneItemEnabled(${containerName}/${sourceName})`)) return;

        attempted += 1;
        try {
          await adapter.setSceneItemEnabled(containerName, itemId, false, isGroupContainer);
          if (adapter.getSceneItemEnabled) {
            if (!checkSessionIntact(`lectura posterior(${containerName}/${sourceName})`)) return;
            const verify = await adapter.getSceneItemEnabled(containerName, itemId, isGroupContainer);
            if (!verify || typeof verify.sceneItemEnabled !== 'boolean' || verify.sceneItemEnabled !== false) {
              postClearVerified = false;
              failures.push(`${containerName}/${sourceName}: la verificación posterior reportó la fuente aún habilitada o no confirmable`);
              continue;
            }
          }
          hidden += 1;
        } catch (err: any) {
          postClearVerified = false;
          failures.push(`${containerName}/${sourceName}: ${sanitizeFailureDetail(err?.message || 'rechazado')}`);
        }
      }
    };

    try {
      if (checkSessionIntact('GetSceneList')) {
        const list = await adapter.getSceneList();
        if (checkSessionIntact('post-GetSceneList')) {
          if (!list || typeof list !== 'object' || !Array.isArray(list.scenes)) {
            postClearVerified = false;
            failures.push('GetSceneList: respuesta malformada (propiedad scenes ausente o no es un arreglo).');
          } else {
            for (const sc of list.scenes) {
              if (!checkSessionIntact('recorrido de escenas')) break;
              if (!sc || typeof sc !== 'object' || typeof sc.sceneName !== 'string' || !sc.sceneName.trim()) {
                postClearVerified = false;
                failures.push('GetSceneList: entrada de escena malformada (sceneName ausente o inválido); omitida.');
                continue;
              }
              const sceneName = sc.sceneName.trim();
              try {
                const itemsRes = await adapter.getSceneItemList(sceneName);
                if (!checkSessionIntact(`GetSceneItemList(${sceneName})`)) break;
                if (!itemsRes || typeof itemsRes !== 'object' || !Array.isArray(itemsRes.sceneItems)) {
                  postClearVerified = false;
                  failures.push(`${sceneName}: respuesta malformada de GetSceneItemList (propiedad sceneItems ausente o no es un arreglo).`);
                  continue;
                }
                await clearItemsInContainer(sceneName, itemsRes.sceneItems, false);
              } catch (err: any) {
                postClearVerified = false;
                failures.push(`${sceneName}: ${sanitizeFailureDetail(err?.message || 'error')}`);
              }
            }
          }
        }
      }
    } catch (err: any) {
      postClearVerified = false;
      failures.push(`GetSceneList: ${sanitizeFailureDetail(err?.message || 'error')}`);
    }

    // 10A-R3: Final reconciliation MUST NOT discard rejections or silently succeed on session loss.
    if (adapter.reconcileAfterClear) {
      if (sessionInterrupted || !checkSessionIntact('reconcileAfterClear')) {
        postClearVerified = false;
        if (!failures.some((f) => /reconciliación/i.test(f))) {
          failures.push('Reconciliación posterior omitida por pérdida de sesión o cambio de generación.');
        }
      } else {
        try {
          await adapter.reconcileAfterClear();
          if (!checkSessionIntact('post-reconcileAfterClear')) {
            postClearVerified = false;
          }
        } catch (err: any) {
          postClearVerified = false;
          failures.push(`Reconciliación posterior fallida: ${sanitizeFailureDetail(err?.message || 'error')}`);
        }
      }
    }

    // Final session integrity check before declaring ALL_CLEAR
    if (!sessionInterrupted) {
      checkSessionIntact('confirmación final');
    }

    const htmlConfirmed = htmlCleared !== false;
    const globalVerified =
      failures.length === 0
      && uncertainSources.length === 0
      && postClearVerified
      && !sessionInterrupted
      && htmlConfirmed;

    const status: EmergencyClearReport['status'] = globalVerified
      ? 'ALL_CLEAR'
      : 'PARTIAL';

    const completedAt = new Date().toISOString();
    this.recordAudit({
      actionId: 'EMERGENCY_GRAPHICS_CLEAR',
      operationClass: 'E_EMERGENCY',
      requestedAt,
      targetType: 'managed_browser_sources',
      decision: 'ALLOW',
      reasonCode: status,
      connectionGeneration: startGeneration,
      stateRevision: ctx.obsGraph.revision,
      confirmationStatus: 'NOT_REQUIRED',
      dispatchStatus: status === 'ALL_CLEAR' ? 'CONFIRMED' : 'ACKNOWLEDGED',
      result: `${status}: ${hidden}/${attempted} fuentes ocultadas, ${alreadyHiddenManaged} ya ocultas, ${excludedSources.length} excluidas, ${uncertainSources.length} inciertas, ${failures.length} fallos.`,
      completedAt,
    });

    return {
      status,
      attemptedManagedSources: attempted,
      hiddenSources: hidden,
      failures,
      untouchedNonManagedSources: untouchedNonManaged,
      identityVerifiedCount,
      postClearVerified: globalVerified,
      alreadyHiddenManagedSources: alreadyHiddenManaged,
      excludedSources,
      uncertainSources,
      ...(htmlCleared !== undefined ? { htmlCleared } : {}),
      ...(htmlClearError !== undefined ? { htmlClearError } : {}),
      cameraTouched: false,
      audioTouched: false,
      streamTouched: false,
      recordingTouched: false,
      publishedContentPreserved: true,
      completedAt,
    };
  }

  private recordAudit(entry: OperatorAuditEntry): void {
    this.auditTrail.unshift({ ...entry });
    if (this.auditTrail.length > MAX_AUDIT_ENTRIES) {
      this.auditTrail.pop();
    }
  }

  public getAuditTrail(): OperatorAuditEntry[] {
    return this.auditTrail.map((e) => ({ ...e }));
  }

  public getEstimatedAuditMemoryBytes(): number {
    return this.auditTrail.length * 320;
  }
}

export const broadcastGuardian = new BroadcastGuardian();
