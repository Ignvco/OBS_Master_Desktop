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

export const PROTECTED_TRANSITION_TTL_MS = 15_000;

export type ProtectedTransitionIntentState =
  | 'PENDING'
  | 'CONFIRMING'
  | 'CONFIRMED'
  | 'CANCELLED'
  | 'EXPIRED'
  | 'INVALIDATED'
  | 'REJECTED'
  | 'PARTIAL'
  | 'OUTCOME_UNKNOWN';

export interface ProtectedTransitionContextSnapshot {
  connected: boolean;
  authenticated: boolean;
  synchronized: boolean;
  graphComplete: boolean;
  stale: boolean;
  stateFreshnessMs: number | null;
  maxFreshnessMs?: number;
  clientSessionId: string;
  obsConnectionGeneration: number;
  obsGraphRevision: number;
  sceneCollectionName: string | null;
  sceneNames: string[];
  programScene: string;
  programSceneId?: string;
  previewScene: string;
  previewSceneId?: string;
  transitionName: string;
  activeObsTransitionName?: string | null;
  transitionDurationMs: number | null;
  availableTransitions: string[];
  transitionInProgress: boolean;
  studioMode: boolean;
  isProtectedMode: boolean;
  productionProfile: ProductionProfile;
}

export interface ProtectedTransitionIntent {
  intentId: string;
  createdAtWallMs: number;
  createdAtMonoMs: number;
  expiresAtMonoMs: number;
  ttlMs: number;
  clientSessionId: string;
  obsConnectionGeneration: number;
  obsGraphRevision: number;
  sceneCollectionName: string | null;
  programScene: string;
  programSceneId: string;
  previewScene: string;
  previewSceneId: string;
  transitionName: string;
  transitionDurationMs: number | null;
  productionProfile: ProductionProfile;
  studioMode: true;
  isProtectedMode: true;
  state: ProtectedTransitionIntentState;
}

export interface ProtectedTransitionLiveState {
  clientSessionId: string;
  obsConnectionGeneration: number;
  obsGraphRevision: number;
  studioModeEnabled: boolean;
  currentProgramSceneName: string;
  currentProgramSceneId?: string | null;
  currentPreviewSceneName: string;
  currentPreviewSceneId?: string | null;
  scenes: string[];
  currentTransitionName: string | null;
  availableTransitions: string[];
  currentTransitionDurationMs: number | null;
  sceneCollectionName: string | null;
}

export interface ProtectedTransitionAdapter {
  isConnected: () => boolean;
  getSessionState: () => {
    /** The OBS adapter reports graph readiness separately from transport authentication. */
    evidenceCurrent?: boolean;
    clientSessionId: string;
    obsConnectionGeneration: number;
    obsGraphRevision: number;
    studioMode: boolean | null;
    currentProgramScene: string;
    currentProgramSceneId?: string | null;
    currentPreviewScene: string;
    currentPreviewSceneId?: string | null;
    currentTransitionName: string | null;
    currentTransitionDurationMs: number | null;
    sceneCollectionName: string | null;
    transitionInProgress: boolean;
    /** True if any non-self-transition OBS event arrived since adapter creation (detects intermediate drift even on name round-trip). */
    foreignEventDetected?: boolean;
    /** Number of self-initiated CurrentSceneTransitionChanged events observed for the target transition. */
    selfTransitionRevisionCount?: number;
  };
  revalidateLiveState: () => Promise<ProtectedTransitionLiveState>;
  setCurrentSceneTransition: (transitionName: string) => Promise<void>;
  triggerStudioModeTransition: () => Promise<{ acked: true } | { acked: false; uncertain: boolean; reason: string }>;
  verifyEffectiveProgramScene: (
    expectedProgramScene: string,
    originalProgramScene: string,
    options?: { durationMs?: number | null },
  ) => Promise<
    | { verdict: 'CONFIRMED'; effectiveProgramScene: string }
    | { verdict: 'UNEXPECTED_PROGRAM'; effectiveProgramScene: string | null; reason: string }
    | { verdict: 'UNCERTAIN'; reason: string }
  >;
  reconcileReadOnly?: () => Promise<void>;
  dispose?: () => void;
}

export interface ProtectedTransitionExecutionResult {
  intentId: string;
  outcome: Exclude<ProtectedTransitionIntentState, 'PENDING' | 'CONFIRMING'>;
  reasonCode: string;
  message: string;
  transitionSwitched: boolean;
  triggerSent: boolean;
  effectiveProgramScene: string | null;
}

export interface ProtectedTransitionPrepareResult {
  ok: boolean;
  reusedExisting?: boolean;
  intent?: ProtectedTransitionIntent;
  reasonCode: string;
  message: string;
}

export class BroadcastGuardian {
  private profile: ProductionProfileConfig = DIRECT_OBS_YOUTUBE_PROFILE;
  private readonly grants = new Map<string, ConfirmationGrant>();
  private readonly inFlightLocks = new Set<string>();
  private readonly inFlightActions = new Map<GuardianActionId, number>();
  private emergencyClearInFlight: Promise<EmergencyClearReport> | null = null;
  private activeTransitionIntent: ProtectedTransitionIntent | null = null;
  private transitionExecutionInFlight: Promise<ProtectedTransitionExecutionResult> | null = null;
  private transitionIntentSeq = 0;
  private emergencyClearSeq = 0;
  private confirmationRevocationSeq = 0;
  private readonly auditedTransitionIntents = new Set<string>();
  private readonly uncertainOutcomes = new Set<string>();
  private readonly auditTrail: OperatorAuditEntry[] = [];
  private readonly maxFreshnessMs: number;
  private readonly confirmationTtlMs: number;
  private readonly protectedTransitionTtlMs: number;

  constructor(options?: {
    maxFreshnessMs?: number;
    confirmationTtlMs?: number;
    protectedTransitionTtlMs?: number;
    profile?: ProductionProfile;
  }) {
    this.maxFreshnessMs = options?.maxFreshnessMs ?? DEFAULT_MAX_FRESHNESS_MS;
    this.confirmationTtlMs = options?.confirmationTtlMs ?? DEFAULT_CONFIRMATION_TTL_MS;
    this.protectedTransitionTtlMs = options?.protectedTransitionTtlMs ?? PROTECTED_TRANSITION_TTL_MS;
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
   * Revokes all pending confirmations on disconnect, scene collection change, profile switch, or manual cancel.
   */
  public invalidateAllConfirmations(reason = 'CONTEXT_INVALIDATED'): void {
    // A consumed intent is no longer PENDING, but may still be awaiting OBS reads.
    this.confirmationRevocationSeq += 1;
    this.grants.clear();
    if (this.activeTransitionIntent && this.activeTransitionIntent.state === 'PENDING') {
      this.finalizeTransitionIntent(
        this.activeTransitionIntent,
        'INVALIDATED',
        reason,
        `Confirmación de transición invalidada (${reason}).`,
      );
    }
  }

  public getActiveProtectedTransitionIntent(): ProtectedTransitionIntent | null {
    return this.activeTransitionIntent ? { ...this.activeTransitionIntent } : null;
  }

  public isProtectedTransitionInFlight(): boolean {
    return this.transitionExecutionInFlight !== null;
  }

  private sanitizeTransitionText(raw: unknown): string {
    return String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 220);
  }

  private finalizeTransitionIntent(
    intent: ProtectedTransitionIntent,
    outcome: Exclude<ProtectedTransitionIntentState, 'PENDING' | 'CONFIRMING'>,
    reasonCode: string,
    message: string,
    extra?: { transitionSwitched?: boolean; triggerSent?: boolean; effectiveProgramScene?: string | null },
  ): ProtectedTransitionExecutionResult {
    intent.state = outcome;
    if (this.activeTransitionIntent?.intentId === intent.intentId) {
      this.activeTransitionIntent = null;
    }
    if (!this.auditedTransitionIntents.has(intent.intentId)) {
      this.auditedTransitionIntents.add(intent.intentId);
      if (this.auditedTransitionIntents.size > MAX_AUDIT_ENTRIES * 2) {
        const first = this.auditedTransitionIntents.values().next().value;
        if (first) this.auditedTransitionIntents.delete(first);
      }
      const decision: GuardianDecision =
        outcome === 'CONFIRMED' || outcome === 'PARTIAL' || outcome === 'OUTCOME_UNKNOWN'
          ? 'ALLOW'
          : outcome === 'CANCELLED' || outcome === 'EXPIRED' || outcome === 'INVALIDATED'
            ? 'DENY'
            : 'DENY';
      const confirmationStatus: OperatorAuditEntry['confirmationStatus'] =
        outcome === 'CONFIRMED' || outcome === 'PARTIAL' || outcome === 'OUTCOME_UNKNOWN'
          ? 'CONFIRMED'
          : outcome === 'CANCELLED'
            ? 'DENIED'
            : outcome === 'EXPIRED'
              ? 'EXPIRED'
              : outcome === 'INVALIDATED'
                ? 'STALE_CONTEXT'
                : 'REQUIRED';
      const dispatchStatus: DispatchLifecycleState =
        outcome === 'CONFIRMED'
          ? 'CONFIRMED'
          : outcome === 'OUTCOME_UNKNOWN'
            ? 'OUTCOME_UNKNOWN'
            : outcome === 'PARTIAL'
              ? 'ACKNOWLEDGED'
              : outcome === 'CANCELLED'
                ? 'CANCELLED'
                : 'REJECTED';

      this.recordAudit({
        actionId: 'TRIGGER_TRANSITION',
        operationClass: 'C_AUDIOVISUAL',
        requestedAt: new Date(intent.createdAtWallMs).toISOString(),
        targetType: `transition:${intent.intentId}:${intent.programScene}->${intent.previewScene}:${intent.transitionName}`,
        decision,
        reasonCode,
        connectionGeneration: intent.obsConnectionGeneration,
        stateRevision: intent.obsGraphRevision,
        confirmationStatus,
        dispatchStatus,
        result: this.sanitizeTransitionText(message),
        completedAt: new Date().toISOString(),
      });
    }
    return {
      intentId: intent.intentId,
      outcome,
      reasonCode,
      message,
      transitionSwitched: Boolean(extra?.transitionSwitched),
      triggerSent: Boolean(extra?.triggerSent),
      effectiveProgramScene: extra?.effectiveProgramScene ?? null,
    };
  }

  /**
   * Step 1 of Option B (10A-R4): Prepares an ephemeral single-use transition intent WITHOUT sending any OBS write.
   * - Rejects unknown, disconnected, incomplete, stale, or invalid contexts.
   * - Double-clicking the trigger while the same dialog is already open NEVER confirms and NEVER spawns duplicate writes.
   */
  public prepareProtectedTransitionIntent(
    ctx: ProtectedTransitionContextSnapshot,
    nowMonoMs = nowMonotonicMs(),
  ): ProtectedTransitionPrepareResult {
    if (this.transitionExecutionInFlight) {
      return {
        ok: false,
        reasonCode: 'TRANSITION_ALREADY_IN_FLIGHT',
        message: 'Ya hay una transición protegida en ejecución; espera a que finalice.',
      };
    }

    // If an identical PENDING intent is already open (e.g. double-click on trigger button),
    // keep it open without confirming, writing to OBS, or spamming duplicate audit records.
    if (this.activeTransitionIntent && this.activeTransitionIntent.state === 'PENDING') {
      const check = this.validateProtectedTransitionIntent(ctx, nowMonoMs);
      if (check.valid && this.activeTransitionIntent) {
        return {
          ok: true,
          reusedExisting: true,
          intent: { ...this.activeTransitionIntent },
          reasonCode: 'CONFIRMATION_ALREADY_OPEN',
          message: 'Confirmación ya abierta; requiere aceptación explícita del operador.',
        };
      }
    }

    const maxFresh = ctx.maxFreshnessMs ?? this.maxFreshnessMs;
    const rejectPrepare = (reasonCode: string, message: string): ProtectedTransitionPrepareResult => {
      this.transitionIntentSeq += 1;
      const syntheticId = `ptx-${this.transitionIntentSeq}`;
      this.recordAudit({
        actionId: 'TRIGGER_TRANSITION',
        operationClass: 'C_AUDIOVISUAL',
        requestedAt: new Date().toISOString(),
        targetType: `transition:${syntheticId}:${ctx.programScene || '?'}->${ctx.previewScene || '?'}:${ctx.transitionName || '?'}`,
        decision: 'STATE_UNKNOWN',
        reasonCode,
        connectionGeneration: ctx.obsConnectionGeneration,
        stateRevision: ctx.obsGraphRevision,
        confirmationStatus: 'REQUIRED',
        dispatchStatus: 'REJECTED',
        result: this.sanitizeTransitionText(message),
        completedAt: new Date().toISOString(),
      });
      return { ok: false, reasonCode, message };
    };

    if (!ctx.connected || !ctx.authenticated) {
      return rejectPrepare('OBS_DISCONNECTED', 'OBS desconectado o sin autenticar; no se puede preparar transición protegida.');
    }
    if (!ctx.synchronized || !ctx.graphComplete || ctx.stale) {
      return rejectPrepare('OBS_STATE_INCOMPLETE_OR_STALE', 'Estado de OBS incompleto o desactualizado; reconcilia antes de transicionar.');
    }
    if (ctx.stateFreshnessMs === null || !Number.isFinite(ctx.stateFreshnessMs) || ctx.stateFreshnessMs > maxFresh) {
      return rejectPrepare('OBS_STATE_EXPIRED', 'La evidencia del estado de OBS está caducada; espera la renovación antes de transicionar.');
    }
    if (!ctx.studioMode) {
      return rejectPrepare('STUDIO_MODE_DISABLED', 'Modo Estudio desactivado; no se puede preparar una transición Studio Mode.');
    }
    if (ctx.transitionInProgress) {
      return rejectPrepare('TRANSITION_IN_PROGRESS', 'Hay una transición activa en curso en OBS; espera a que finalice.');
    }
    if (!ctx.programScene || !ctx.previewScene) {
      return rejectPrepare('SCENES_UNKNOWN', 'No se confirmaron las escenas Program y Preview en OBS.');
    }
    if (ctx.sceneNames.length > 0 && (!ctx.sceneNames.includes(ctx.programScene) || !ctx.sceneNames.includes(ctx.previewScene))) {
      return rejectPrepare('SCENE_NOT_IN_INVENTORY', 'Program o Preview no figuran en el inventario reconciliado de OBS.');
    }
    if (!ctx.transitionName || !ctx.transitionName.trim()) {
      return rejectPrepare('TRANSITION_MISSING', 'Selecciona una transición disponible en OBS antes de continuar.');
    }
    if (ctx.availableTransitions.length > 0 && !ctx.availableTransitions.includes(ctx.transitionName)) {
      return rejectPrepare('TRANSITION_UNAVAILABLE', `La transición «${ctx.transitionName}» no está instalada en OBS.`);
    }

    this.transitionIntentSeq += 1;
    const intent: ProtectedTransitionIntent = {
      intentId: `ptx-${this.transitionIntentSeq}-${Date.now().toString(36)}`,
      createdAtWallMs: Date.now(),
      createdAtMonoMs: nowMonoMs,
      expiresAtMonoMs: nowMonoMs + this.protectedTransitionTtlMs,
      ttlMs: this.protectedTransitionTtlMs,
      clientSessionId: ctx.clientSessionId,
      obsConnectionGeneration: ctx.obsConnectionGeneration,
      obsGraphRevision: ctx.obsGraphRevision,
      sceneCollectionName: ctx.sceneCollectionName ?? null,
      programScene: ctx.programScene,
      programSceneId: ctx.programSceneId ?? ctx.programScene,
      previewScene: ctx.previewScene,
      previewSceneId: ctx.previewSceneId ?? ctx.previewScene,
      transitionName: ctx.transitionName,
      transitionDurationMs: ctx.transitionDurationMs ?? null,
      productionProfile: ctx.productionProfile,
      studioMode: true,
      isProtectedMode: true,
      state: 'PENDING',
    };

    this.activeTransitionIntent = intent;
    return {
      ok: true,
      intent: { ...intent },
      reasonCode: 'CONFIRMATION_REQUIRED',
      message: `Confirmación explícita requerida para pasar «${intent.previewScene}» a Program.`,
    };
  }

  /**
   * Validates whether the active PENDING intent still matches the bound operational context.
   * - Simple telemetry/stats/evidence renewal without `obsGraphRevision` drift does NOT invalidate the intent.
   * - Any drift in session, generation, graphRevision, collection, Program/Preview, transition, duration,
   *   profile, or modes PERMANENTLY invalidates the intent (returning to the same scene name never revives it).
   */
  public validateProtectedTransitionIntent(
    ctx: ProtectedTransitionContextSnapshot,
    nowMonoMs = nowMonotonicMs(),
  ): { valid: true; intent: ProtectedTransitionIntent } | { valid: false; result?: ProtectedTransitionExecutionResult; reasonCode: string; message: string } {
    const intent = this.activeTransitionIntent;
    if (!intent || intent.state !== 'PENDING') {
      return { valid: false, reasonCode: 'NO_ACTIVE_INTENT', message: 'No hay una confirmación de transición activa.' };
    }
    if (nowMonoMs >= intent.expiresAtMonoMs) {
      const res = this.finalizeTransitionIntent(
        intent,
        'EXPIRED',
        'TRANSITION_CONFIRMATION_EXPIRED',
        `Confirmación caducada tras ${Math.round(intent.ttlMs / 1000)} s sin aceptar.`,
      );
      return { valid: false, result: res, reasonCode: res.reasonCode, message: res.message };
    }

    const invalidate = (reasonCode: string, message: string) => {
      const res = this.finalizeTransitionIntent(intent, 'INVALIDATED', reasonCode, message);
      return { valid: false as const, result: res, reasonCode, message };
    };

    if (!ctx.connected || !ctx.authenticated) {
      return invalidate('OBS_DISCONNECTED', 'Confirmación invalidada: se perdió la conexión con OBS Studio.');
    }
    if (!ctx.synchronized || !ctx.graphComplete || ctx.stale) {
      return invalidate('OBS_STATE_INCOMPLETE_OR_STALE', 'Confirmación invalidada: estado de OBS incompleto o desactualizado.');
    }
    const maxFresh = ctx.maxFreshnessMs ?? this.maxFreshnessMs;
    if (ctx.stateFreshnessMs === null || ctx.stateFreshnessMs > maxFresh) {
      return invalidate('OBS_STATE_EXPIRED', 'Confirmación invalidada: evidencia OBS vencida.');
    }
    if (ctx.clientSessionId !== intent.clientSessionId) {
      return invalidate('SESSION_CHANGED', 'Confirmación invalidada: cambió la sesión cliente de OBS.');
    }
    if (ctx.obsConnectionGeneration !== intent.obsConnectionGeneration) {
      return invalidate('GENERATION_CHANGED', `Confirmación invalidada: cambió la generación OBS (#${intent.obsConnectionGeneration} -> #${ctx.obsConnectionGeneration}).`);
    }
    if (ctx.productionProfile !== intent.productionProfile) {
      return invalidate('PROFILE_CHANGED', 'Confirmación invalidada: cambió el perfil de salida de la sesión.');
    }
    if (!ctx.isProtectedMode) {
      return invalidate('PROTECTED_MODE_DISABLED', 'Confirmación invalidada: se desactivó el Modo Protegido.');
    }
    if (!ctx.studioMode) {
      return invalidate('STUDIO_MODE_DISABLED', 'Confirmación invalidada: se desactivó el Modo Estudio.');
    }
    if (ctx.transitionInProgress) {
      return invalidate('TRANSITION_IN_PROGRESS', 'Confirmación invalidada: OBS inició otra transición.');
    }
    if ((ctx.sceneCollectionName ?? null) !== intent.sceneCollectionName) {
      return invalidate('SCENE_COLLECTION_CHANGED', 'Confirmación invalidada: cambió la colección de escenas de OBS.');
    }
    if (ctx.programScene !== intent.programScene || (ctx.programSceneId ?? ctx.programScene) !== intent.programSceneId) {
      return invalidate('PROGRAM_SCENE_CHANGED', `Confirmación invalidada: Program cambió a «${ctx.programScene}».`);
    }
    if (ctx.previewScene !== intent.previewScene || (ctx.previewSceneId ?? ctx.previewScene) !== intent.previewSceneId) {
      return invalidate('PREVIEW_SCENE_CHANGED', `Confirmación invalidada: Preview cambió a «${ctx.previewScene}».`);
    }
    if (ctx.obsGraphRevision !== intent.obsGraphRevision) {
      return invalidate('GRAPH_REVISION_CHANGED', `Confirmación invalidada: cambió la revisión del grafo OBS (#${intent.obsGraphRevision} -> #${ctx.obsGraphRevision}).`);
    }
    if (ctx.transitionName !== intent.transitionName) {
      return invalidate('TRANSITION_SELECTION_CHANGED', `Confirmación invalidada: cambió la transición seleccionada a «${ctx.transitionName}».`);
    }
    if ((ctx.transitionDurationMs ?? null) !== intent.transitionDurationMs) {
      return invalidate('TRANSITION_DURATION_CHANGED', 'Confirmación invalidada: cambió la duración configurada de la transición en OBS.');
    }

    return { valid: true, intent: { ...intent } };
  }

  public cancelProtectedTransitionIntent(
    reasonCode = 'CANCELLED_BY_OPERATOR',
    message = 'Transición protegida cancelada antes de enviar órdenes a OBS.',
  ): ProtectedTransitionExecutionResult | null {
    const intent = this.activeTransitionIntent;
    if (!intent || intent.state !== 'PENDING') {
      return null;
    }
    return this.finalizeTransitionIntent(intent, 'CANCELLED', reasonCode, message);
  }

  /**
   * Step 2 of Option B (10A-R4 / 10A-R5): Single-use confirmation consumption, live OBS revalidation,
   * synchronous local+live+TTL checks after EVERY await and immediately before EVERY write (0 awaits
   * between final check and dispatch), self-transition-only revision acceptance, partial-effect reporting
   * without blind revert, at-most-once TriggerStudioModeTransition, bounded Program verification,
   * and exactly ONE final correlated audit entry per intent.
   */
  public async confirmAndExecuteProtectedTransition(
    intentId: string,
    adapter: ProtectedTransitionAdapter,
    currentCtx: ProtectedTransitionContextSnapshot,
    nowMonoMs = nowMonotonicMs(),
    options?: {
      getCurrentContext?: () => ProtectedTransitionContextSnapshot;
    },
  ): Promise<ProtectedTransitionExecutionResult> {
    if (this.transitionExecutionInFlight) {
      return {
        intentId,
        outcome: 'REJECTED',
        reasonCode: 'TRANSITION_ALREADY_IN_FLIGHT',
        message: 'Ya existe una transición protegida en curso; se bloquea ejecución duplicada.',
        transitionSwitched: false,
        triggerSent: false,
        effectiveProgramScene: null,
      };
    }

    const intent = this.activeTransitionIntent;
    if (!intent || intent.intentId !== intentId || intent.state !== 'PENDING') {
      return {
        intentId,
        outcome: 'INVALIDATED',
        reasonCode: 'INTENT_MISSING_OR_ALREADY_CONSUMED',
        message: 'La confirmación ya fue consumida, cancelada o invalidada; solicita una nueva.',
        transitionSwitched: false,
        triggerSent: false,
        effectiveProgramScene: null,
      };
    }

    const preCheck = this.validateProtectedTransitionIntent(currentCtx, nowMonoMs);
    if (!preCheck.valid) {
      return preCheck.result ?? {
        intentId,
        outcome: 'INVALIDATED',
        reasonCode: preCheck.reasonCode,
        message: preCheck.message,
        transitionSwitched: false,
        triggerSent: false,
        effectiveProgramScene: null,
      };
    }

    // Atomic single-use consumption + exclusive execution lock
    intent.state = 'CONFIRMING';
    this.activeTransitionIntent = null;
    const clearSeqAtStart = this.emergencyClearSeq;
    const revocationAtStart = this.confirmationRevocationSeq;

    const run = async (): Promise<ProtectedTransitionExecutionResult> => {
      let transitionSwitched = false;
      let triggerSent = false;
      let expectedGraphRevision = intent.obsGraphRevision;
      let allowedSelfTransitionBumpRemaining = 0;

      type CheckVerdict =
        | { ok: true }
        | { ok: false; outcome: 'EXPIRED' | 'CANCELLED' | 'INVALIDATED'; code: string; msg: string };

      const checkRevisionMatch = (
        observedRev: number,
        expectTransitionActive: boolean,
        observedTransitionName: string | null,
        foreignEventDetected?: boolean,
        selfTransitionRevisionCount?: number,
      ): CheckVerdict => {
        if (foreignEventDetected === true) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'FOREIGN_OBS_EVENT_DETECTED',
            msg: 'Se detectó un evento OBS intermedio ajeno durante la confirmación; operación abortada.',
          };
        }
        if (observedRev === expectedGraphRevision) {
          return { ok: true };
        }
        if (
          expectTransitionActive
          && allowedSelfTransitionBumpRemaining > 0
          && observedRev === expectedGraphRevision + 1
          && observedTransitionName === intent.transitionName
          && (selfTransitionRevisionCount === undefined || selfTransitionRevisionCount >= 1)
        ) {
          expectedGraphRevision += 1;
          allowedSelfTransitionBumpRemaining = 0;
          return { ok: true };
        }
        return {
          ok: false,
          outcome: 'INVALIDATED',
          code: 'GRAPH_REVISION_CHANGED',
          msg: `Cambió la revisión del grafo OBS durante la confirmación (#${expectedGraphRevision} -> #${observedRev}); operación abortada.`,
        };
      };

      /**
       * Synchronous full context & TTL gate (ZERO awaits):
       * Validates monotonic TTL, emergency clear preemption, live App context (profile/modes/view),
       * AND every decisive field of `adapter.getSessionState()`.
       */
      const checkExecutionContext = (expectTransitionActive: boolean): CheckVerdict => {
        if (this.emergencyClearSeq !== clearSeqAtStart) {
          return {
            ok: false,
            outcome: 'CANCELLED',
            code: 'CANCELLED_BY_EMERGENCY_CLEAR',
            msg: 'Transición protegida cancelada porque se activó Despeje de Emergencia.',
          };
        }
        if (nowMonotonicMs() >= intent.expiresAtMonoMs) {
          return {
            ok: false,
            outcome: 'EXPIRED',
            code: 'TRANSITION_CONFIRMATION_EXPIRED',
            msg: `Confirmación caducada tras ${Math.round(intent.ttlMs / 1000)} s durante la verificación previa al envío.`,
          };
        }
        if (!adapter.isConnected()) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'OBS_DISCONNECTED',
            msg: 'Se perdió la conexión con OBS Studio durante la revalidación.',
          };
        }

        if (this.confirmationRevocationSeq !== revocationAtStart) {
          return { ok: false, outcome: 'INVALIDATED', code: 'CONTEXT_REVOKED', msg: 'La autorización se invalidó durante la verificación de OBS.' };
        }
        if (options?.getCurrentContext) {
          const liveApp = options.getCurrentContext();
          if (!liveApp.connected || !liveApp.authenticated) {
            return { ok: false, outcome: 'INVALIDATED', code: 'OBS_DISCONNECTED', msg: 'Contexto local: OBS desconectado o vista cerrada.' };
          }
          if (!liveApp.synchronized || !liveApp.graphComplete || liveApp.stale) {
            return { ok: false, outcome: 'INVALIDATED', code: 'OBS_STATE_INCOMPLETE_OR_STALE', msg: 'OBS perdió la sincronización durante la verificación.' };
          }
          const age = liveApp.stateFreshnessMs;
          if (age === null || !Number.isFinite(age) || age < 0 || age > (liveApp.maxFreshnessMs ?? this.maxFreshnessMs)) {
            return { ok: false, outcome: 'INVALIDATED', code: 'OBS_STATE_EXPIRED', msg: 'La evidencia del estado de OBS dejó de estar vigente.' };
          }
          if (!liveApp.isProtectedMode) {
            return { ok: false, outcome: 'INVALIDATED', code: 'PROTECTED_MODE_DISABLED', msg: 'Contexto local: se desactivó Modo Protegido.' };
          }
          if (!liveApp.studioMode) {
            return { ok: false, outcome: 'INVALIDATED', code: 'STUDIO_MODE_DISABLED', msg: 'Contexto local: se desactivó Modo Estudio.' };
          }
          if (liveApp.productionProfile !== intent.productionProfile) {
            return { ok: false, outcome: 'INVALIDATED', code: 'PROFILE_CHANGED', msg: 'Contexto local: cambió el perfil de salida de la sesión.' };
          }
          if (liveApp.transitionInProgress) {
            return { ok: false, outcome: 'INVALIDATED', code: 'TRANSITION_IN_PROGRESS', msg: 'Contexto local: hay una transición en curso en OBS.' };
          }
          if (liveApp.transitionName !== intent.transitionName) {
            return { ok: false, outcome: 'INVALIDATED', code: 'TRANSITION_SELECTION_CHANGED', msg: `Contexto local: cambió la transición elegida a «${liveApp.transitionName}».` };
          }
        }

        const sess = adapter.getSessionState();
        if (sess.evidenceCurrent === false) {
          return { ok: false, outcome: 'INVALIDATED', code: 'OBS_STATE_INCOMPLETE_OR_STALE', msg: 'El adaptador de OBS ya no tiene un estado vigente.' };
        }
        if (sess.clientSessionId !== intent.clientSessionId) {
          return { ok: false, outcome: 'INVALIDATED', code: 'SESSION_CHANGED', msg: 'Cambió la sesión cliente de OBS; operación abortada.' };
        }
        if (sess.obsConnectionGeneration !== intent.obsConnectionGeneration) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'GENERATION_CHANGED',
            msg: `Cambió la generación OBS (#${intent.obsConnectionGeneration} -> #${sess.obsConnectionGeneration}); operación abortada sin repetir.`,
          };
        }
        if (sess.studioMode !== true) {
          return { ok: false, outcome: 'INVALIDATED', code: 'STUDIO_MODE_DISABLED', msg: 'Modo Estudio dejó de estar activo en OBS.' };
        }
        if (sess.transitionInProgress) {
          return { ok: false, outcome: 'INVALIDATED', code: 'TRANSITION_IN_PROGRESS', msg: 'OBS reporta una transición ya en curso; operación abortada.' };
        }
        if (sess.currentProgramScene !== intent.programScene) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'PROGRAM_SCENE_CHANGED',
            msg: `Estado local OBS: Program cambió a «${sess.currentProgramScene}»; operación abortada.`,
          };
        }
        if (sess.currentProgramSceneId && sess.currentProgramSceneId !== intent.programSceneId) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'PROGRAM_SCENE_ID_CHANGED',
            msg: `Estado local OBS: cambió el identificador de Program («${intent.programScene}»); operación abortada.`,
          };
        }
        if (sess.currentPreviewScene !== intent.previewScene) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'PREVIEW_SCENE_CHANGED',
            msg: `Estado local OBS: Preview cambió a «${sess.currentPreviewScene}»; operación abortada.`,
          };
        }
        if (sess.currentPreviewSceneId && sess.currentPreviewSceneId !== intent.previewSceneId) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'PREVIEW_SCENE_ID_CHANGED',
            msg: `Estado local OBS: cambió el identificador de Preview («${intent.previewScene}»); operación abortada.`,
          };
        }
        if (intent.sceneCollectionName !== null) {
          if (sess.sceneCollectionName === null) {
            return {
              ok: false,
              outcome: 'INVALIDATED',
              code: 'SCENE_COLLECTION_UNKNOWN',
              msg: 'Estado local OBS: la colección de escenas conocida pasó a indeterminada; operación abortada.',
            };
          }
          if (sess.sceneCollectionName !== intent.sceneCollectionName) {
            return {
              ok: false,
              outcome: 'INVALIDATED',
              code: 'SCENE_COLLECTION_CHANGED',
              msg: `Estado local OBS: cambió la colección a «${sess.sceneCollectionName}».`,
            };
          }
        }
        if (expectTransitionActive && sess.currentTransitionName !== intent.transitionName) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'TRANSITION_SWITCH_NOT_CONFIRMED',
            msg: `Estado local OBS: transición activa «${sess.currentTransitionName || 'desconocida'}» distinta de «${intent.transitionName}».`,
          };
        }
        if (
          !expectTransitionActive
          && intent.transitionDurationMs !== null
          && sess.currentTransitionDurationMs !== null
          && sess.currentTransitionDurationMs !== intent.transitionDurationMs
        ) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'TRANSITION_DURATION_CHANGED',
            msg: 'Estado local OBS: cambió la duración configurada de la transición.',
          };
        }

        const revCheck = checkRevisionMatch(
          sess.obsGraphRevision,
          expectTransitionActive,
          sess.currentTransitionName,
          sess.foreignEventDetected,
          sess.selfTransitionRevisionCount,
        );
        if (!revCheck.ok) return revCheck;

        return { ok: true };
      };

      const verifyLiveMatchesIntent = (
        live: ProtectedTransitionLiveState,
        expectTransitionActive: boolean,
      ): CheckVerdict => {
        if (live.clientSessionId !== intent.clientSessionId) {
          return { ok: false, outcome: 'INVALIDATED', code: 'SESSION_CHANGED', msg: 'Revalidación OBS: cambió la sesión activa.' };
        }
        if (live.obsConnectionGeneration !== intent.obsConnectionGeneration) {
          return { ok: false, outcome: 'INVALIDATED', code: 'GENERATION_CHANGED', msg: 'Revalidación OBS: cambió la generación de conexión.' };
        }
        if (!live.studioModeEnabled) {
          return { ok: false, outcome: 'INVALIDATED', code: 'STUDIO_MODE_DISABLED', msg: 'Revalidación OBS: Modo Estudio desactivado.' };
        }
        if (intent.sceneCollectionName !== null) {
          if (live.sceneCollectionName === null) {
            return {
              ok: false,
              outcome: 'INVALIDATED',
              code: 'SCENE_COLLECTION_UNKNOWN',
              msg: `Revalidación OBS: la colección conocida «${intent.sceneCollectionName}» pasó a desconocida.`,
            };
          }
          if (live.sceneCollectionName !== intent.sceneCollectionName) {
            return {
              ok: false,
              outcome: 'INVALIDATED',
              code: 'SCENE_COLLECTION_CHANGED',
              msg: `Revalidación OBS: cambió la colección a «${live.sceneCollectionName}».`,
            };
          }
        }
        if (live.currentProgramSceneName !== intent.programScene) {
          return { ok: false, outcome: 'INVALIDATED', code: 'PROGRAM_SCENE_CHANGED', msg: `Revalidación OBS: Program cambió a «${live.currentProgramSceneName}».` };
        }
        if (live.currentProgramSceneId && live.currentProgramSceneId !== intent.programSceneId) {
          return { ok: false, outcome: 'INVALIDATED', code: 'PROGRAM_SCENE_ID_CHANGED', msg: `Revalidación OBS: cambió el identificador UUID de Program («${live.currentProgramSceneName}»).` };
        }
        if (live.currentPreviewSceneName !== intent.previewScene) {
          return { ok: false, outcome: 'INVALIDATED', code: 'PREVIEW_SCENE_CHANGED', msg: `Revalidación OBS: Preview cambió a «${live.currentPreviewSceneName}».` };
        }
        if (live.currentPreviewSceneId && live.currentPreviewSceneId !== intent.previewSceneId) {
          return { ok: false, outcome: 'INVALIDATED', code: 'PREVIEW_SCENE_ID_CHANGED', msg: `Revalidación OBS: cambió el identificador UUID de Preview («${live.currentPreviewSceneName}»).` };
        }
        if (!live.scenes.includes(intent.programScene) || !live.scenes.includes(intent.previewScene)) {
          return { ok: false, outcome: 'INVALIDATED', code: 'SCENE_NOT_IN_INVENTORY', msg: 'Revalidación OBS: Program o Preview ya no existen en la colección.' };
        }
        if (!live.availableTransitions.includes(intent.transitionName)) {
          return { ok: false, outcome: 'INVALIDATED', code: 'TRANSITION_UNAVAILABLE', msg: `Revalidación OBS: la transición «${intent.transitionName}» ya no está disponible.` };
        }
        if (
          !expectTransitionActive
          && intent.transitionDurationMs !== null
          && live.currentTransitionDurationMs !== null
          && live.currentTransitionDurationMs !== intent.transitionDurationMs
        ) {
          return { ok: false, outcome: 'INVALIDATED', code: 'TRANSITION_DURATION_CHANGED', msg: 'Revalidación OBS: cambió la duración de la transición.' };
        }
        if (expectTransitionActive && live.currentTransitionName !== intent.transitionName) {
          return {
            ok: false,
            outcome: 'INVALIDATED',
            code: 'TRANSITION_SWITCH_NOT_CONFIRMED',
            msg: `Revalidación OBS: la transición activa es «${live.currentTransitionName || 'desconocida'}» en lugar de «${intent.transitionName}».`,
          };
        }

        const sessNow = adapter.getSessionState();
        // An OBS-reported UUID must still be available. Never compare a synthetic UI id to a missing UUID.
        if ((sessNow.currentProgramSceneId && !live.currentProgramSceneId)
          || (sessNow.currentPreviewSceneId && !live.currentPreviewSceneId)) {
          return { ok: false, outcome: 'INVALIDATED', code: 'SCENE_ID_UNVERIFIED', msg: 'OBS dejó de identificar una escena con su UUID conocido.' };
        }
        const revCheck = checkRevisionMatch(
          live.obsGraphRevision,
          expectTransitionActive,
          live.currentTransitionName,
          sessNow.foreignEventDetected,
          sessNow.selfTransitionRevisionCount,
        );
        if (!revCheck.ok) return revCheck;

        return { ok: true };
      };

      const abortWithCheck = (check: Exclude<CheckVerdict, { ok: true }>): ProtectedTransitionExecutionResult => {
        if (transitionSwitched) {
          void adapter.reconcileReadOnly?.().catch(() => undefined);
          return this.finalizeTransitionIntent(
            intent,
            'PARTIAL',
            `PARTIAL_${check.code}`,
            `Efecto parcial: transición cambiada a «${intent.transitionName}», pero se abortó TriggerStudioModeTransition (${check.msg}). Sin revertir automáticamente.`,
            { transitionSwitched: true, triggerSent: false },
          );
        }
        return this.finalizeTransitionIntent(
          intent,
          check.outcome,
          check.code,
          `${check.msg} (0 escrituras enviadas).`,
          { transitionSwitched: false, triggerSent: false },
        );
      };

      try {
        // 1. Synchronous gate + live read-only revalidation BEFORE any write
        const beforeCheck = checkExecutionContext(false);
        if (!beforeCheck.ok) return abortWithCheck(beforeCheck);

        let liveBefore: ProtectedTransitionLiveState;
        try {
          liveBefore = await adapter.revalidateLiveState();
        } catch (err: any) {
          return this.finalizeTransitionIntent(
            intent,
            'REJECTED',
            'LIVE_REVALIDATION_FAILED',
            `Revalidación previa contra OBS fallida (0 escrituras): ${this.sanitizeTransitionText(err?.message)}`,
          );
        }

        // Compare synchronous local session + TTL FIRST, then live read immediately after await
        const postReadCheck = checkExecutionContext(false);
        if (!postReadCheck.ok) return abortWithCheck(postReadCheck);
        const matchBefore = verifyLiveMatchesIntent(liveBefore, false);
        if (!matchBefore.ok) return abortWithCheck(matchBefore);

        // 2. Conditional SetCurrentSceneTransition ONLY when the selected transition is not already active
        if (liveBefore.currentTransitionName !== intent.transitionName) {
          // Final synchronous gate right before SetCurrentSceneTransition (0 awaits between check and dispatch)
          const preSetCheck = checkExecutionContext(false);
          if (!preSetCheck.ok) return abortWithCheck(preSetCheck);

          try {
            await adapter.setCurrentSceneTransition(intent.transitionName);
            transitionSwitched = true;
          } catch (err: any) {
            void adapter.reconcileReadOnly?.().catch(() => undefined);
            const errMsg = this.sanitizeTransitionText(err?.message || 'error en SetCurrentSceneTransition');
            const isUncertain = /timeout|tiempo|cerrad|desconect|OUTCOME_UNKNOWN|sesión/i.test(errMsg);
            return this.finalizeTransitionIntent(
              intent,
              isUncertain ? 'OUTCOME_UNKNOWN' : 'REJECTED',
              isUncertain ? 'SET_TRANSITION_OUTCOME_UNKNOWN' : 'SET_TRANSITION_FAILED',
              isUncertain
                ? `Resultado incierto al seleccionar transición «${intent.transitionName}» (${errMsg}). Reconciliando por lectura; sin Trigger ni reintentos.`
                : `No se pudo seleccionar la transición «${intent.transitionName}» en OBS: ${errMsg}`,
              { transitionSwitched: false, triggerSent: false },
            );
          }

          // Reconcile the expected revision advance caused ONLY by our own SetCurrentSceneTransition
          const postSetSess = adapter.getSessionState();
          if (postSetSess.foreignEventDetected === true) {
            return abortWithCheck({
              ok: false,
              outcome: 'INVALIDATED',
              code: 'FOREIGN_OBS_EVENT_DETECTED',
              msg: 'Se detectó un evento OBS ajeno durante SetCurrentSceneTransition.',
            });
          }
          if (
            postSetSess.obsGraphRevision === intent.obsGraphRevision + 1
            && (postSetSess.selfTransitionRevisionCount === undefined || postSetSess.selfTransitionRevisionCount === 1)
          ) {
            expectedGraphRevision = intent.obsGraphRevision + 1;
            allowedSelfTransitionBumpRemaining = 0;
          } else if (postSetSess.obsGraphRevision === intent.obsGraphRevision) {
            expectedGraphRevision = intent.obsGraphRevision;
            allowedSelfTransitionBumpRemaining = 1;
          } else {
            return abortWithCheck({
              ok: false,
              outcome: 'INVALIDATED',
              code: 'GRAPH_REVISION_CHANGED',
              msg: `Revisión inesperada tras SetCurrentSceneTransition (#${intent.obsGraphRevision} -> #${postSetSess.obsGraphRevision}).`,
            });
          }

          const afterSetCheck = checkExecutionContext(true);
          if (!afterSetCheck.ok) return abortWithCheck(afterSetCheck);

          // Live read-only revalidation after SetCurrentSceneTransition and BEFORE TriggerStudioModeTransition
          let liveAfterSwitch: ProtectedTransitionLiveState;
          try {
            liveAfterSwitch = await adapter.revalidateLiveState();
          } catch (err: any) {
            void adapter.reconcileReadOnly?.().catch(() => undefined);
            return this.finalizeTransitionIntent(
              intent,
              'PARTIAL',
              'PARTIAL_POST_SWITCH_REVALIDATION_FAILED',
              `Efecto parcial: la transición cambió a «${intent.transitionName}», pero falló la revalidación previa al Trigger (${this.sanitizeTransitionText(err?.message)}). No se envió TriggerStudioModeTransition.`,
              { transitionSwitched: true, triggerSent: false },
            );
          }

          const postSwitchReadCheck = checkExecutionContext(true);
          if (!postSwitchReadCheck.ok) return abortWithCheck(postSwitchReadCheck);
          const matchAfterSwitch = verifyLiveMatchesIntent(liveAfterSwitch, true);
          if (!matchAfterSwitch.ok) return abortWithCheck(matchAfterSwitch);
        }

        // 3. Final synchronous gate with ZERO awaits between check and TriggerStudioModeTransition!
        const preTriggerCheck = checkExecutionContext(transitionSwitched);
        if (!preTriggerCheck.ok) return abortWithCheck(preTriggerCheck);

        triggerSent = true;
        const trigRes = await adapter.triggerStudioModeTransition();
        if (!trigRes.acked) {
          void adapter.reconcileReadOnly?.().catch(() => undefined);
          if (trigRes.uncertain) {
            return this.finalizeTransitionIntent(
              intent,
              'OUTCOME_UNKNOWN',
              'TRIGGER_ACK_LOST_UNCERTAIN',
              `Resultado incierto tras enviar TriggerStudioModeTransition (${this.sanitizeTransitionText(trigRes.reason)}). Reconciliando estado OBS por lectura; no se repetirá automáticamente.`,
              { transitionSwitched, triggerSent: true },
            );
          }
          return this.finalizeTransitionIntent(
            intent,
            transitionSwitched ? 'PARTIAL' : 'REJECTED',
            transitionSwitched ? 'PARTIAL_TRIGGER_REJECTED' : 'TRIGGER_REJECTED',
            transitionSwitched
              ? `Efecto parcial: transición cambiada a «${intent.transitionName}», pero OBS rechazó TriggerStudioModeTransition (${this.sanitizeTransitionText(trigRes.reason)}).`
              : `OBS rechazó TriggerStudioModeTransition: ${this.sanitizeTransitionText(trigRes.reason)}`,
            { transitionSwitched, triggerSent: true },
          );
        }

        // 4. Bounded post-transition effective Program verification (NEVER declare success from bare RPC ACK!)
        const verifyRes = await adapter.verifyEffectiveProgramScene(
          intent.previewScene,
          intent.programScene,
          { durationMs: liveBefore.currentTransitionDurationMs ?? intent.transitionDurationMs },
        );

        if (verifyRes.verdict === 'CONFIRMED') {
          return this.finalizeTransitionIntent(
            intent,
            'CONFIRMED',
            'PROTECTED_TRANSITION_CONFIRMED',
            `Transición protegida confirmada: Program efectivo en OBS es «${verifyRes.effectiveProgramScene}» (${intent.transitionName}).`,
            { transitionSwitched, triggerSent: true, effectiveProgramScene: verifyRes.effectiveProgramScene },
          );
        }

        void adapter.reconcileReadOnly?.().catch(() => undefined);
        if (verifyRes.verdict === 'UNEXPECTED_PROGRAM') {
          return this.finalizeTransitionIntent(
            intent,
            'PARTIAL',
            'UNEXPECTED_FINAL_PROGRAM',
            `Program final inesperado tras Trigger: esperado «${intent.previewScene}», observado «${verifyRes.effectiveProgramScene ?? 'desconocido'}» (${this.sanitizeTransitionText(verifyRes.reason)}).`,
            { transitionSwitched, triggerSent: true, effectiveProgramScene: verifyRes.effectiveProgramScene },
          );
        }

        return this.finalizeTransitionIntent(
          intent,
          'OUTCOME_UNKNOWN',
          'POST_TRANSITION_VERIFICATION_UNCERTAIN',
          `No se pudo verificar el Program efectivo tras la transición (${this.sanitizeTransitionText(verifyRes.reason)}). Reconciliando por lectura.`,
          { transitionSwitched, triggerSent: true, effectiveProgramScene: null },
        );
      } catch (err: any) {
        void adapter.reconcileReadOnly?.().catch(() => undefined);
        return this.finalizeTransitionIntent(
          intent,
          triggerSent ? 'OUTCOME_UNKNOWN' : transitionSwitched ? 'PARTIAL' : 'REJECTED',
          triggerSent ? 'TRANSITION_EXECUTION_UNCERTAIN' : 'TRANSITION_EXECUTION_ERROR',
          `Error en transición protegida: ${this.sanitizeTransitionText(err?.message)}`,
          { transitionSwitched, triggerSent, effectiveProgramScene: null },
        );
      } finally {
        adapter.dispose?.();
      }
    };

    const task = run();
    this.transitionExecutionInFlight = task;
    this.inFlightActions.set('TRIGGER_TRANSITION', (this.inFlightActions.get('TRIGGER_TRANSITION') ?? 0) + 1);
    try {
      return await task;
    } finally {
      if (this.transitionExecutionInFlight === task) {
        this.transitionExecutionInFlight = null;
      }
      const prev = this.inFlightActions.get('TRIGGER_TRANSITION') ?? 0;
      if (prev <= 1) this.inFlightActions.delete('TRIGGER_TRANSITION');
      else this.inFlightActions.set('TRIGGER_TRANSITION', prev - 1);
    }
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
    // 10A-R4 / 10A-R5: Emergency Graphics Clear is always available and immediately cancels
    // both PENDING confirmations and any CONFIRMING protected transition before Set/Trigger.
    this.emergencyClearSeq += 1;
    this.cancelProtectedTransitionIntent(
      'CANCELLED_BY_EMERGENCY_CLEAR',
      'Confirmación de transición protegida cancelada al activar Despeje de Emergencia.',
    );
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
