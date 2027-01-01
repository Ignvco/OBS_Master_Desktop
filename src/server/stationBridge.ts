/**
 * Local-only shared state bridge for OBS Browser Sources (Fase 02 + Fase 03 REV-02-01..04).
 * Vite dev and preview load the same persisted snapshot. Does not contain OBS credentials.
 */
import type { Plugin } from 'vite';
import { isCustomRegistry } from '../utils/componentRegistry.ts';
import { MAX_LOGO_BYTES, readLogo, storeLogo } from './logoAsset.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DATA_DIRECTORY } from './runtimePaths.ts';
import { SingleWriterLock } from './singleWriterLock.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isEpisode,
  isLibrary,
  isMediaAsset,
  mergeEpisodeEdits,
  upsertEpisode,
  STATION_BYTES,
  RESTORE_BYTES,
  restoreSizeError,
} from '../utils/libraryCatalog.ts';
import {
  readLibrary,
  readLibraryFreshFromDisk,
  getCachedLibrarySnapshot,
  libraryWithStatus,
  mutateLibrary,
  resetLibraryCache,
} from './libraryStore.ts';
import {
  deleteMediaFile,
  serveMedia,
  uploadMedia,
  MAX_MEDIA_BYTES,
  assertAssetDeletable,
  executeSafeMediaDelete,
  recoverPendingMediaDeletes,
  resolveComparableAssetTargetKey,
  validateAssetSave,
  validateNewlyIntroducedEpisodeSaveRefs,
  validateNewlyIntroducedPresetSaveRefs,
  validateNewlyIntroducedStationPatchRefs,
} from './mediaStore.ts';
import {
  createBackup,
  inspectBackups,
  inspectRuntime,
  listBackups,
  recoverPendingTransactions,
  restoreBackup,
  type RecoveryStartupResult,
} from './recovery.ts';
import {
  readStudioPresets,
  readStudioPresetsForDeleteCheck,
  mutateStudioPresets,
  resetStudioPresetsTracking,
} from './studioPresetsStore.ts';
import { validStudioPreset } from '../utils/studioPresets.ts';
import {
  applyPublication,
  saveRevision,
  restoreRevisionToDraft,
  manageRevision,
  operationalOnlyPatch,
} from '../utils/publicationEngine.ts';
import type { EditorialComponentConfig, EpisodeData } from '../types/index.ts';
import type { PublicationDocument } from '../utils/publicationEngine.ts';
import {
  PersistenceError,
  SerializedQueue,
  atomicWriteFile,
  atomicWriteFileSync,
  classifyFsError,
  syncDirectorySync,
} from './atomicStorage.ts';
import {
  isValidGraphicRecord,
  markVisibilityConfirmed,
  neutralizeLiveBroadcastFlags,
  stampStationDocument,
  validateAndMigrateStation,
  type LiveStateStatus,
  type ObsVisibilityState,
  type StationDocument,
} from './persistenceSchema.ts';

const FIELDS = new Set([
  'episode',
  'components',
  'customComponents',
  'draftComponents',
  'draftCustomComponents',
  'countdown',
]);
const FILE = resolve(DATA_DIRECTORY, 'station.json');
const MAX_SSE_BACKLOG_BYTES = 512 * 1024;
/**
 * 09F-R1 Server-side visibility lease TTL (monotonic clock).
 * If the control renderer crashes or drops an invalidation POST, the Graphics Engine
 * stops trusting stale OBS_VISIBILITY_CONFIRMED evidence on its own after this bound
 * without ever altering published graphics or station.json.
 */
export const DEFAULT_VISIBILITY_LEASE_TTL_MS = 15_000;
const MIN_VISIBILITY_LEASE_TTL_MS = 200;
const MAX_VISIBILITY_LEASE_TTL_MS = 60_000;

function readInitialVisibilityLeaseTtlMs(): number {
  const raw = Number(process.env.STDQ_VISIBILITY_TTL_MS);
  if (Number.isFinite(raw) && raw >= MIN_VISIBILITY_LEASE_TTL_MS && raw <= MAX_VISIBILITY_LEASE_TTL_MS) {
    return Math.floor(raw);
  }
  return DEFAULT_VISIBILITY_LEASE_TTL_MS;
}

let visibilityLeaseTtlMs = readInitialVisibilityLeaseTtlMs();
let obsVisibilityConfirmedMonoMs: number | null = null;

export function setVisibilityLeaseTtlMs(ttlMs: number): number {
  if (Number.isFinite(ttlMs) && ttlMs >= MIN_VISIBILITY_LEASE_TTL_MS && ttlMs <= MAX_VISIBILITY_LEASE_TTL_MS) {
    visibilityLeaseTtlMs = Math.floor(ttlMs);
  }
  return visibilityLeaseTtlMs;
}

export function getVisibilityLeaseTtlMs(): number {
  return visibilityLeaseTtlMs;
}

let cached: StationDocument | null = null;
let stationPersistedOnDisk = false;
let legacyMigrationPending = false;
let startupRecoveryPromise: Promise<RecoveryStartupResult> | null = null;
let recoveryLockState: { blocked: boolean; action: string; reason?: string } = {
  blocked: false,
  action: 'none',
};
let lastPersistenceError: string | null = null;
const subscribers = new Set<ServerResponse>();
const writeQueue = new SerializedQueue();
let recoveryBusy = false;

export interface ObsVisibilityRuntimeState {
  visibilityState: ObsVisibilityState;
  obsControlConnected: boolean;
  clientSessionId: string | null;
  clientSessionStartedAt: number;
  connectionGeneration: number;
  sequence: number;
  lastConfirmedAt: string | null;
  lastConfirmedProgramScene: string | null;
  lastConfirmedSourceCount: number | null;
  lastChangedAt: string | null;
  reason: string;
  verificationScope: 'OBS_API_LOGICAL_STATE' | 'UNVERIFIED';
  leaseTtlMs: number;
  evidenceAgeMs: number | null;
  leaseExpired: boolean;
}

function createInitialObsVisibilityState(reason = 'engine_cold_start'): ObsVisibilityRuntimeState {
  return {
    visibilityState: 'OBS_VISIBILITY_UNKNOWN',
    obsControlConnected: false,
    clientSessionId: null,
    clientSessionStartedAt: 0,
    connectionGeneration: 0,
    sequence: 0,
    lastConfirmedAt: null,
    lastConfirmedProgramScene: null,
    lastConfirmedSourceCount: null,
    lastChangedAt: null,
    reason,
    verificationScope: 'UNVERIFIED',
    leaseTtlMs: visibilityLeaseTtlMs,
    evidenceAgeMs: null,
    leaseExpired: false,
  };
}

let obsVisibilityRuntime: ObsVisibilityRuntimeState = createInitialObsVisibilityState();

/**
 * Computes the authoritative server-side visibility state using a monotonic clock.
 * When OBS_VISIBILITY_CONFIRMED exceeds `visibilityLeaseTtlMs` without a fresh real-RPC
 * renewal from the control client, the engine autonomously degrades visibility certainty
 * to OBS_VISIBILITY_UNKNOWN while preserving historical `lastConfirmed*` evidence and
 * leaving published graphics / Browser Sources completely untouched.
 */
export function getEffectiveObsVisibilityState(nowMonoMs = performance.now()): ObsVisibilityRuntimeState {
  if (obsVisibilityRuntime.visibilityState === 'OBS_VISIBILITY_CONFIRMED' && obsVisibilityConfirmedMonoMs !== null) {
    const ageMs = Math.max(0, Math.round(nowMonoMs - obsVisibilityConfirmedMonoMs));
    if (ageMs > visibilityLeaseTtlMs) {
      return {
        ...obsVisibilityRuntime,
        visibilityState: 'OBS_VISIBILITY_UNKNOWN',
        obsControlConnected: false,
        verificationScope: 'UNVERIFIED',
        reason: 'server_visibility_lease_expired',
        leaseTtlMs: visibilityLeaseTtlMs,
        evidenceAgeMs: ageMs,
        leaseExpired: true,
      };
    }
    return {
      ...obsVisibilityRuntime,
      leaseTtlMs: visibilityLeaseTtlMs,
      evidenceAgeMs: ageMs,
      leaseExpired: false,
    };
  }
  return {
    ...obsVisibilityRuntime,
    leaseTtlMs: visibilityLeaseTtlMs,
    evidenceAgeMs: obsVisibilityConfirmedMonoMs !== null ? Math.max(0, Math.round(nowMonoMs - obsVisibilityConfirmedMonoMs)) : null,
    leaseExpired: false,
  };
}

export function applyObsVisibilityUpdate(input: {
  visibilityState?: unknown;
  obsConnected?: unknown;
  clientSessionId?: unknown;
  clientSessionStartedAt?: unknown;
  connectionGeneration?: unknown;
  sequence?: unknown;
  reason?: unknown;
  programScene?: unknown;
  verifiedSourceCount?: unknown;
  reconciled?: unknown;
}): { ok: true; state: ObsVisibilityRuntimeState } | { ok: false; status: number; code: string; error: string } {
  const nextVis = input.visibilityState;
  if (nextVis !== 'OBS_VISIBILITY_CONFIRMED' && nextVis !== 'OBS_VISIBILITY_UNKNOWN') {
    return { ok: false, status: 400, code: 'INVALID_VISIBILITY_STATE', error: 'visibilityState inválido.' };
  }
  const gen = Number(input.connectionGeneration);
  if (!Number.isInteger(gen) || gen < 0) {
    return { ok: false, status: 400, code: 'INVALID_CONNECTION_GENERATION', error: 'connectionGeneration inválido.' };
  }
  const incomingSessionId =
    typeof input.clientSessionId === 'string' && input.clientSessionId.trim().length >= 4
      ? input.clientSessionId.trim().slice(0, 80)
      : null;
  const incomingSessionStartedAt =
    typeof input.clientSessionStartedAt === 'number' && Number.isFinite(input.clientSessionStartedAt) && input.clientSessionStartedAt >= 0
      ? Math.floor(input.clientSessionStartedAt)
      : 0;
  const incomingSeq =
    typeof input.sequence === 'number' && Number.isInteger(input.sequence) && input.sequence >= 0
      ? input.sequence
      : null;

  // B01-RC2-001 (09F): Session-scoped monotonic generation & sequence validation.
  // - Same clientSessionId (or legacy callers omitting sessionId): reject strictly older generation or older sequence.
  // - Different clientSessionId (e.g. renderer reloaded while Graphics Engine survived):
  //   allow takeover ONLY if the new renderer session is not older than the active session (sessionStartedAt >= current),
  //   preventing an obsolete renderer instance from overwriting a newer one while allowing clean renderer recovery!
  const sameSession =
    incomingSessionId === null
    || obsVisibilityRuntime.clientSessionId === null
    || incomingSessionId === obsVisibilityRuntime.clientSessionId;

  if (sameSession) {
    if (gen < obsVisibilityRuntime.connectionGeneration) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_CONNECTION_GENERATION',
        error: `Generación de conexión obsoleta (${gen} < ${obsVisibilityRuntime.connectionGeneration}).`,
      };
    }
    if (
      incomingSeq !== null
      && incomingSessionId !== null
      && incomingSessionId === obsVisibilityRuntime.clientSessionId
    ) {
      // 09F-R1: Within a single clientSessionId, visibilitySequence is strictly monotonic across all generations.
      // Reject duplicate/older sequences in the same generation AND contradictory older sequences in a newer generation.
      if (gen === obsVisibilityRuntime.connectionGeneration && incomingSeq <= obsVisibilityRuntime.sequence) {
        return {
          ok: false,
          status: 409,
          code: 'STALE_VISIBILITY_SEQUENCE',
          error: `Secuencia de visibilidad obsoleta o duplicada (seq ${incomingSeq} <= ${obsVisibilityRuntime.sequence} en gen #${gen}).`,
        };
      }
      if (gen > obsVisibilityRuntime.connectionGeneration && incomingSeq <= obsVisibilityRuntime.sequence) {
        return {
          ok: false,
          status: 409,
          code: 'CONTRADICTORY_VISIBILITY_SEQUENCE',
          error: `Secuencia contradictoria para nueva generación (gen #${gen} con seq ${incomingSeq} <= ${obsVisibilityRuntime.sequence}).`,
        };
      }
    }
  } else {
    // Cross-session handoff: reject strictly older renderer session (with deterministic tie-breaker on equal timestamp)
    if (
      incomingSessionStartedAt < obsVisibilityRuntime.clientSessionStartedAt
      || (
        incomingSessionStartedAt === obsVisibilityRuntime.clientSessionStartedAt
        && incomingSessionId !== null
        && obsVisibilityRuntime.clientSessionId !== null
        && incomingSessionId < obsVisibilityRuntime.clientSessionId
      )
    ) {
      return {
        ok: false,
        status: 409,
        code: 'STALE_CLIENT_SESSION',
        error: `Sesión de control obsoleta (${incomingSessionId}) rechazada frente a sesión activa (${obsVisibilityRuntime.clientSessionId}).`,
      };
    }
  }

  const obsConnected = Boolean(input.obsConnected);
  const reconciled = Boolean(input.reconciled);
  if (nextVis === 'OBS_VISIBILITY_CONFIRMED' && (!obsConnected || !reconciled)) {
    return {
      ok: false,
      status: 409,
      code: 'UNVERIFIED_VISIBILITY_CONFIRMATION',
      error: 'No se puede confirmar visibilidad sin conexión OBS activa y reconciliación completada.',
    };
  }
  const now = new Date().toISOString();
  const reason = typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim().slice(0, 120) : 'unspecified';
  const effectiveSessionId = incomingSessionId ?? obsVisibilityRuntime.clientSessionId;
  const effectiveSessionStartedAt =
    incomingSessionId !== null
      ? Math.max(incomingSessionStartedAt, sameSession ? obsVisibilityRuntime.clientSessionStartedAt : incomingSessionStartedAt)
      : obsVisibilityRuntime.clientSessionStartedAt;
  const effectiveSeq = incomingSeq !== null ? incomingSeq : (sameSession && gen === obsVisibilityRuntime.connectionGeneration ? obsVisibilityRuntime.sequence + 1 : 0);

  if (nextVis === 'OBS_VISIBILITY_CONFIRMED') {
    obsVisibilityConfirmedMonoMs = performance.now();
    obsVisibilityRuntime = {
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsControlConnected: true,
      clientSessionId: effectiveSessionId,
      clientSessionStartedAt: effectiveSessionStartedAt,
      connectionGeneration: gen,
      sequence: effectiveSeq,
      lastConfirmedAt: now,
      lastConfirmedProgramScene: typeof input.programScene === 'string' && input.programScene ? input.programScene : obsVisibilityRuntime.lastConfirmedProgramScene,
      lastConfirmedSourceCount: typeof input.verifiedSourceCount === 'number' && Number.isInteger(input.verifiedSourceCount) && input.verifiedSourceCount >= 0
        ? input.verifiedSourceCount
        : obsVisibilityRuntime.lastConfirmedSourceCount,
      lastChangedAt: now,
      reason,
      verificationScope: 'OBS_API_LOGICAL_STATE',
      leaseTtlMs: visibilityLeaseTtlMs,
      evidenceAgeMs: 0,
      leaseExpired: false,
    };
  } else {
    // B01-GRD-001 / B01-RC2-001: Loss of OBS control/certainty invalidates current visibility certainty
    // while preserving lastConfirmed* as historical evidence and NEVER mutating published graphics.
    obsVisibilityConfirmedMonoMs = null;
    obsVisibilityRuntime = {
      ...obsVisibilityRuntime,
      visibilityState: 'OBS_VISIBILITY_UNKNOWN',
      obsControlConnected: obsConnected,
      clientSessionId: effectiveSessionId,
      clientSessionStartedAt: effectiveSessionStartedAt,
      connectionGeneration: gen,
      sequence: effectiveSeq,
      lastChangedAt: now,
      reason,
      verificationScope: 'UNVERIFIED',
      leaseTtlMs: visibilityLeaseTtlMs,
      evidenceAgeMs: null,
      leaseExpired: false,
    };
  }
  return { ok: true, state: getEffectiveObsVisibilityState() };
}

interface EpisodeSyncJournalRecord {
  version: 1;
  txId: string;
  stage: 'STATION_PENDING' | 'LIBRARY_PENDING';
  episodeId: string;
  previousRevision?: number;
  expectedStationRevision?: number;
  stationRevision?: number;
  stationEpoch?: string | null;
  targetEpisode?: EpisodeData;
  createdAt: string;
}

export interface EpisodeSyncStatus {
  diverged: boolean;
  pendingEpisodeId?: string;
  stationRevision?: number;
  reason?: string;
  error?: string;
  recoveredOnStartup?: boolean;
}

interface CommittedEpisodeMutation {
  revision: number;
  epoch: string | null;
  episode: EpisodeData;
  librarySynced: boolean;
}

const EPISODE_SYNC_JOURNAL_FILE = '.episode-sync-journal.json';
const MAX_COMMITTED_MUTATIONS = 32;
let episodeSyncState: EpisodeSyncStatus = { diverged: false };
const committedEpisodeMutations = new Map<string, CommittedEpisodeMutation>();

function recordCommittedEpisodeMutation(id: string | undefined, entry: CommittedEpisodeMutation): void {
  if (!id) return;
  committedEpisodeMutations.delete(id);
  committedEpisodeMutations.set(id, {
    ...entry,
    episode: structuredClone(entry.episode),
  });
  while (committedEpisodeMutations.size > MAX_COMMITTED_MUTATIONS) {
    const oldest = committedEpisodeMutations.keys().next().value;
    if (oldest !== undefined) committedEpisodeMutations.delete(oldest);
    else break;
  }
}

function writeEpisodeSyncJournal(dataDir: string, record: EpisodeSyncJournalRecord): void {
  atomicWriteFileSync(resolve(dataDir, EPISODE_SYNC_JOURNAL_FILE), JSON.stringify(record), { mode: 0o600, tag: 'tmp' });
}

function clearEpisodeSyncJournal(dataDir: string): void {
  const jPath = resolve(dataDir, EPISODE_SYNC_JOURNAL_FILE);
  if (existsSync(jPath)) {
    rmSync(jPath, { force: true });
    syncDirectorySync(dataDir);
  }
}

function checkActiveEpisodeCatalogSync(curStation: StationDocument | null): EpisodeSyncStatus {
  const curEp = curStation?.episode;
  if (!isEpisode(curEp)) return { diverged: false };
  const curRev = currentRevision(curStation);
  try {
    const libEp = readLibrary().episodes.find(e => e.id === curEp.id);
    if (!libEp) {
      // Fresh station before library migration or uncatalogued active episode: do not falsely mark diverged unless library already has a conflicting entry.
      return { diverged: false };
    }
    const stillDiffers = JSON.stringify(libEp) !== JSON.stringify(curEp);
    return stillDiffers
      ? {
          diverged: true,
          pendingEpisodeId: curEp.id,
          stationRevision: curRev,
          reason: 'active_episode_catalog_mismatch',
        }
      : { diverged: false };
  } catch (err: any) {
    return {
      diverged: true,
      pendingEpisodeId: curEp.id,
      stationRevision: curRev,
      reason: 'library_unreadable',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * OM-16B.3-R1 (R1.2): Before any episode-changing mutation inside `writeQueue`, ensures any pending
 * episode sync (journal or diverged state) is safely persisted into `library.json`.
 * - If auto-reconciliation succeeds, clears the pending journal and allows the new mutation to proceed
 *   without losing the prior active episode's changes.
 * - If auto-reconciliation fails (e.g. ENOSPC / EISDIR still active), preserves the journal and active
 *   episode intact and throws 503 PARTIAL_PERSISTENCE so the new activation/creation never overwrites it.
 */
function flushPendingEpisodeSyncBeforeMutation(previous: StationDocument | null): void {
  const jPath = resolve(DATA_DIRECTORY, EPISODE_SYNC_JOURNAL_FILE);
  const journalExists = existsSync(jPath);
  const hasPendingSync = journalExists || episodeSyncState.diverged;
  if (!hasPendingSync) return;

  let pendingEp: EpisodeData | null = isEpisode(previous?.episode) ? previous!.episode : null;
  if (!pendingEp && journalExists) {
    try {
      const parsed = JSON.parse(readFileSync(jPath, 'utf8')) as Partial<EpisodeSyncJournalRecord>;
      if (isEpisode(parsed?.targetEpisode)) pendingEp = parsed.targetEpisode;
    } catch {
      pendingEp = null;
    }
  }

  if (!pendingEp) {
    throw new PersistenceError(
      'PARTIAL_PERSISTENCE',
      'Existe un diario de sincronización de episodio pendiente o ilegible. Reconcilia el catálogo antes de cambiar de episodio.',
      503,
      {
        stationSaved: false,
        librarySaved: false,
        revision: currentRevision(previous),
        epoch: currentEpoch(previous),
      },
    );
  }

  try {
    mutateLibrary({ action: 'episode.save', episode: pendingEp });
    try { clearEpisodeSyncJournal(DATA_DIRECTORY); } catch { /* ignore */ }
    episodeSyncState = { diverged: false };
    for (const [mutId, entry] of committedEpisodeMutations.entries()) {
      if (!entry.librarySynced && entry.episode.id === pendingEp.id) {
        committedEpisodeMutations.set(mutId, { ...entry, librarySynced: true });
      }
    }
  } catch (err: any) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const curRev = currentRevision(previous);
    const curEpoch = currentEpoch(previous);
    episodeSyncState = {
      diverged: true,
      pendingEpisodeId: pendingEp.id,
      stationRevision: curRev,
      reason: 'pending_sync_flush_failed',
      error: errMsg,
    };
    throw new PersistenceError(
      'PARTIAL_PERSISTENCE',
      `No se puede cambiar ni crear episodio mientras exista una sincronización pendiente con Biblioteca (${errMsg}). Reconcilia el catálogo primero.`,
      503,
      {
        stationSaved: false,
        librarySaved: false,
        pendingEpisodeId: pendingEp.id,
        revision: curRev,
        epoch: curEpoch,
        episode: pendingEp,
      },
    );
  }
}

/**
 * Recovers an interrupted 2-file active-episode save (.episode-sync-journal.json) safely on startup (OM-16B.3 + OM-16B.3-R1 / R1.1):
 * - Distinguishes a crash BEFORE station.json replaced (keeps A1, clears journal) from a crash AFTER station.json
 *   committed A2 and BEFORE the journal advanced from STATION_PENDING to LIBRARY_PENDING (reconciles A2 into library.json!).
 * - Handles LIBRARY_PENDING idempotently (including crash after library.json persisted before clearing the journal).
 * - NEVER applies a stale journal over a newer station revision or epoch; on ambiguity preserves evidence and exposes
 *   episodeSync.diverged = true rather than claiming sync by deleting the journal.
 */
export function recoverPendingEpisodeSync(dataDir: string = DATA_DIRECTORY): EpisodeSyncStatus {
  const jPath = resolve(dataDir, EPISODE_SYNC_JOURNAL_FILE);
  if (!existsSync(jPath)) {
    episodeSyncState = { diverged: false };
    return episodeSyncState;
  }
  let journal: Partial<EpisodeSyncJournalRecord> | null = null;
  try {
    journal = JSON.parse(readFileSync(jPath, 'utf8')) as Partial<EpisodeSyncJournalRecord>;
  } catch {
    episodeSyncState = {
      diverged: true,
      reason: 'corrupt_episode_sync_journal',
      error: 'Diario de sincronización de episodio ilegible; revisa y reconcilia manualmente.',
    };
    return episodeSyncState;
  }

  let curStation: StationDocument | null = null;
  try {
    curStation = load();
  } catch {
    episodeSyncState = {
      diverged: true,
      pendingEpisodeId: typeof journal?.episodeId === 'string' ? journal.episodeId : undefined,
      stationRevision: typeof journal?.stationRevision === 'number' ? journal.stationRevision : undefined,
      reason: 'station_unreadable_during_recovery',
    };
    return episodeSyncState;
  }

  const curRev = currentRevision(curStation);
  const curEpoch = currentEpoch(curStation);
  const curEp = curStation?.episode;
  const epochCompatible = !journal?.stationEpoch || !curEpoch || journal.stationEpoch === curEpoch;

  if (journal && journal.stage === 'STATION_PENDING') {
    const prevRev = typeof journal.previousRevision === 'number'
      ? journal.previousRevision
      : (typeof journal.stationRevision === 'number' ? journal.stationRevision : undefined);
    const expectedNextRev = typeof journal.expectedStationRevision === 'number'
      ? journal.expectedStationRevision
      : (typeof prevRev === 'number' ? prevRev + 1 : undefined);
    const hasTargetEp = isEpisode(journal.targetEpisode);

    // Case A: Crash happened BEFORE station.json was replaced -> station.json is still at previousRevision and does not hold targetEpisode.
    const confirmedNotCommitted = typeof prevRev === 'number'
      && curRev === prevRev
      && epochCompatible
      && (!hasTargetEp || !isEpisode(curEp) || JSON.stringify(curEp) !== JSON.stringify(journal.targetEpisode));

    if (confirmedNotCommitted) {
      try { clearEpisodeSyncJournal(dataDir); } catch { /* ignore */ }
      episodeSyncState = checkActiveEpisodeCatalogSync(curStation);
      return episodeSyncState;
    }

    // Case B (R1.1): Crash happened AFTER station.json committed A2 and BEFORE journal transitioned to LIBRARY_PENDING!
    const committedStationMatchesJournal = isEpisode(curEp)
      && curEp.id === journal.episodeId
      && epochCompatible
      && (
        (typeof expectedNextRev === 'number' && curRev === expectedNextRev)
        || (hasTargetEp && JSON.stringify(curEp) === JSON.stringify(journal.targetEpisode) && (typeof prevRev !== 'number' || curRev > prevRev))
      );

    if (committedStationMatchesJournal && isEpisode(curEp)) {
      try {
        const existingLibEp = readLibrary().episodes.find(e => e.id === curEp.id);
        if (!existingLibEp || JSON.stringify(existingLibEp) !== JSON.stringify(curEp)) {
          mutateLibrary({ action: 'episode.save', episode: curEp });
        }
        clearEpisodeSyncJournal(dataDir);
        episodeSyncState = { diverged: false, recoveredOnStartup: true };
        return episodeSyncState;
      } catch (err: any) {
        episodeSyncState = {
          diverged: true,
          pendingEpisodeId: curEp.id,
          stationRevision: curRev,
          reason: 'library_sync_recovery_failed',
          error: err instanceof Error ? err.message : String(err),
        };
        return episodeSyncState;
      }
    }

    // Case C: Stale journal (newer station revision/epoch) OR ambiguous legacy STATION_PENDING without targetEpisode.
    // NEVER overwrite newer data; clear journal ONLY if station & library already match, else preserve evidence & expose diverged=true!
    const syncCheck = checkActiveEpisodeCatalogSync(curStation);
    if (!syncCheck.diverged) {
      try { clearEpisodeSyncJournal(dataDir); } catch { /* ignore */ }
      episodeSyncState = { diverged: false };
      return episodeSyncState;
    }
    episodeSyncState = {
      ...syncCheck,
      diverged: true,
      reason: 'ambiguous_station_pending_journal',
      error: 'Diario STATION_PENDING no concluyente y estación/catálogo difieren; reconcilia explícitamente.',
    };
    return episodeSyncState;
  }

  if (journal && journal.stage === 'LIBRARY_PENDING') {
    const sameEpisode = Boolean(isEpisode(curEp) && curEp.id === journal.episodeId);
    const exactRevisionMatch = typeof journal.stationRevision === 'number' && curRev === journal.stationRevision;

    if (sameEpisode && exactRevisionMatch && epochCompatible && isEpisode(curEp)) {
      try {
        const existingLibEp = readLibrary().episodes.find(e => e.id === curEp.id);
        if (!existingLibEp || JSON.stringify(existingLibEp) !== JSON.stringify(curEp)) {
          mutateLibrary({ action: 'episode.save', episode: curEp });
        }
        clearEpisodeSyncJournal(dataDir);
        episodeSyncState = { diverged: false, recoveredOnStartup: true };
        return episodeSyncState;
      } catch (err: any) {
        episodeSyncState = {
          diverged: true,
          pendingEpisodeId: curEp.id,
          stationRevision: curRev,
          reason: 'library_sync_recovery_failed',
          error: err instanceof Error ? err.message : String(err),
        };
        return episodeSyncState;
      }
    }

    // Newer station revision or different episode already exists -> NEVER overwrite newer data with stale journal!
    const syncCheck = checkActiveEpisodeCatalogSync(curStation);
    if (!syncCheck.diverged) {
      try { clearEpisodeSyncJournal(dataDir); } catch { /* ignore */ }
      episodeSyncState = { diverged: false };
      return episodeSyncState;
    }
    // Clear obsolete journal from an older revision only after flagging divergence honestly so operator sees it.
    try { clearEpisodeSyncJournal(dataDir); } catch { /* ignore */ }
    episodeSyncState = {
      diverged: true,
      pendingEpisodeId: isEpisode(curEp) ? curEp.id : undefined,
      stationRevision: curRev,
      reason: 'newer_station_state_needs_reconcile',
    };
    return episodeSyncState;
  }

  // Unrecognized journal structure -> preserve evidence and report divergence explicitly
  episodeSyncState = {
    diverged: true,
    pendingEpisodeId: isEpisode(curEp) ? curEp.id : undefined,
    stationRevision: curRev,
    reason: 'unrecognized_episode_sync_journal',
    error: 'Diario de sincronización de episodio con etapa desconocida.',
  };
  return episodeSyncState;
}

/**
 * Runs startup transaction recovery and orphan cleanup ONLY when invoked by the owning process
 * (after acquiring SingleWriterLock in Graphics Engine / desktop server).
 */
export function ensureStationReady(): Promise<RecoveryStartupResult> {
  if (!startupRecoveryPromise) {
    startupRecoveryPromise = recoverPendingTransactions(DATA_DIRECTORY)
      .then(result => {
        if (result.blocked) {
          recoveryLockState = { blocked: true, action: result.action, reason: result.reason };
          cached = null;
        } else {
          recoveryLockState = { blocked: false, action: result.action };
          const mediaRecovery = recoverPendingMediaDeletes(DATA_DIRECTORY);
          const epSyncRecovery = recoverPendingEpisodeSync(DATA_DIRECTORY);
          if (result.recovered || mediaRecovery.recoveredCount > 0 || epSyncRecovery.recoveredOnStartup) {
            cached = null;
            resetLibraryCache();
          }
        }
        return result;
      })
      .catch(err => {
        const reason = err instanceof Error ? err.message : String(err);
        recoveryLockState = { blocked: true, action: 'locked_recovery_error', reason };
        return {
          recovered: false,
          blocked: true,
          action: 'locked_rollback_failed' as const,
          reason,
          cleanedTemps: [],
        };
      });
  }
  return startupRecoveryPromise;
}

export function resetStationCache(): void {
  cached = null;
  stationPersistedOnDisk = false;
  legacyMigrationPending = false;
  lastPersistenceError = null;
  episodeSyncState = { diverged: false };
  committedEpisodeMutations.clear();
  obsVisibilityConfirmedMonoMs = null;
  obsVisibilityRuntime = createInitialObsVisibilityState('cache_reset');
  resetStudioPresetsTracking(DATA_DIRECTORY);
}

export function getBridgeDiagnostics() {
  let state: StationDocument | null = cached;
  let persistenceStatus: 'OK' | 'CORRUPT' | 'RECOVERY_LOCKED' = recoveryLockState.blocked ? 'RECOVERY_LOCKED' : 'OK';
  if (!recoveryLockState.blocked && !state) {
    try {
      state = load();
    } catch {
      persistenceStatus = 'CORRUPT';
      state = null;
    }
  }
  if (lastPersistenceError && persistenceStatus === 'OK') {
    persistenceStatus = 'CORRUPT';
  }
  const effectiveVis = getEffectiveObsVisibilityState();
  return {
    persistenceStatus,
    recoveryStatus: recoveryLockState.blocked ? recoveryLockState.action.toUpperCase() : recoveryLockState.action === 'rolled_back' ? 'RECOVERED' : 'CLEAN',
    recoveryBlocked: recoveryLockState.blocked,
    recoveryReason: recoveryLockState.reason,
    publishedRevision: currentRevision(state),
    epoch: currentEpoch(state),
    visibilityState: effectiveVis.visibilityState,
    obsControlConnected: effectiveVis.obsControlConnected,
    visibilityEvidence: {
      clientSessionId: effectiveVis.clientSessionId,
      clientSessionStartedAt: effectiveVis.clientSessionStartedAt,
      lastConfirmedAt: effectiveVis.lastConfirmedAt,
      lastConfirmedProgramScene: effectiveVis.lastConfirmedProgramScene,
      lastConfirmedSourceCount: effectiveVis.lastConfirmedSourceCount,
      connectionGeneration: effectiveVis.connectionGeneration,
      sequence: effectiveVis.sequence,
      lastChangedAt: effectiveVis.lastChangedAt,
      reason: effectiveVis.reason,
      verificationScope: effectiveVis.verificationScope,
      leaseTtlMs: effectiveVis.leaseTtlMs,
      evidenceAgeMs: effectiveVis.evidenceAgeMs,
      leaseExpired: effectiveVis.leaseExpired,
    },
    sseClients: subscribers.size,
    pendingWrites: writeQueue.depth,
    recoveryBusy,
  };
}

export function closeAllSseClients(): void {
  for (const client of subscribers) {
    try {
      client.end();
    } catch {
      /* ignore */
    }
  }
  subscribers.clear();
}

/** Drains all in-flight serialized persistence writes prior to releasing writer lock on graceful shutdown (09A.1). */
export async function drainPendingWrites(timeoutMs = 5000): Promise<boolean> {
  return await writeQueue.drain(timeoutMs);
}

/** Never send drafts or publication history into the OBS Browser Source stream. */
function broadcastSnapshot(state: StationDocument | null): Record<string, unknown> | null {
  if (!state) return null;
  const snapshot: Record<string, unknown> = Object.fromEntries(
    ['components', 'customComponents', 'countdown']
      .filter(key => key in state)
      .map(key => [key, state[key]]),
  );
  if (typeof state._persistence?.revision === 'number') {
    snapshot._revision = state._persistence.revision;
  }
  if (typeof state._persistence?.epoch === 'string') {
    snapshot._epoch = state._persistence.epoch;
  }
  return snapshot;
}

function currentRevision(state: StationDocument | null): number {
  return typeof state?._persistence?.revision === 'number' ? state._persistence.revision : 0;
}

function currentEpoch(state: StationDocument | null): string | null {
  return typeof state?._persistence?.epoch === 'string' ? state._persistence.epoch : null;
}

/**
 * Loads station.json safely:
 * - ENOENT -> returns null (legitimate first launch).
 * - Truncated / invalid JSON / invalid checksum / unsupported schema -> throws PersistenceError (NEVER silently overwritten).
 * - Cold load from disk neutralizes stale visibleInOBS flags and marks OBS_VISIBILITY_UNKNOWN (REV-02-04).
 */
function load(): StationDocument | null {
  if (recoveryLockState.blocked) {
    throw new PersistenceError(
      'RECOVERY_LOCKED',
      recoveryLockState.reason || 'Almacenamiento bloqueado por transacción de recuperación incompleta o corrupta.',
      503,
      { recoveryStatus: recoveryLockState.action },
    );
  }
  if (cached) return cached;
  let rawText: string;
  try {
    rawText = readFileSync(FILE, 'utf8');
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null;
    throw classifyFsError(err, 'station.json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    lastPersistenceError = 'CORRUPT_DATA';
    throw new PersistenceError(
      'CORRUPT_DATA',
      'station.json está dañado o truncado. No se sobrescribirá automáticamente; restaura desde un respaldo.',
      500,
    );
  }
  const { document, migratedFrom } = validateAndMigrateStation(parsed);
  if (migratedFrom !== null) {
    legacyMigrationPending = true;
  }
  lastPersistenceError = null;
  stationPersistedOnDisk = true;
  // Cold load preserves PUBLISHED_CONTENT while marking OBS visibility explicitly UNKNOWN (REV-02-04).
  cached = neutralizeLiveBroadcastFlags(document);
  return cached;
}

/**
 * Verifies authoritative `station.json` directly from disk (bypassing warm cache).
 * Used exclusively inside serialized destructive media deletion checks (OM-16B.1-R1.2 / R2.1) so
 * truncated, corrupt, diverged, or unexpectedly missing persisted station state always fails closed
 * without modifying disk files, reloading stale state to air, or adding disk I/O to normal editor events.
 */
function loadStationFreshFromDisk(): { document: StationDocument | null; migratedFrom: number | null } {
  if (recoveryLockState.blocked) {
    throw new PersistenceError(
      'RECOVERY_LOCKED',
      recoveryLockState.reason || 'Almacenamiento bloqueado por transacción de recuperación incompleta o corrupta.',
      503,
      { recoveryStatus: recoveryLockState.action },
    );
  }
  if (!existsSync(FILE)) {
    if (stationPersistedOnDisk) {
      throw new PersistenceError(
        'CORRUPT_DATA',
        'station.json desapareció inesperadamente del disco. Operación destructiva bloqueada.',
        500,
      );
    }
    return { document: null, migratedFrom: null };
  }
  let rawText: string;
  try {
    rawText = readFileSync(FILE, 'utf8');
  } catch (err: any) {
    throw classifyFsError(err, 'station.json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PersistenceError(
      'CORRUPT_DATA',
      'station.json está dañado o truncado. Operación destructiva bloqueada.',
      500,
    );
  }
  const { document, migratedFrom } = validateAndMigrateStation(parsed);
  stationPersistedOnDisk = true;
  return { document, migratedFrom };
}

/**
 * Verifies that active in-memory `station.json` state matches the validated on-disk `station.json`
 * snapshot without ever mutating `cached` or reloading an older snapshot to air (OM-16B.1-R2.1).
 */
function areStationDocsCoherent(
  memoryStation: StationDocument | null,
  diskStation: StationDocument | null,
  diskMigratedFrom: number | null,
): boolean {
  if (!memoryStation) return true;
  if (!diskStation) return false;
  const memMeta = memoryStation._persistence;
  const diskMeta = diskStation._persistence;
  if (!memMeta || !diskMeta) return false;
  if (legacyMigrationPending && diskMigratedFrom === 1) {
    return typeof memMeta.checksum === 'string' && memMeta.checksum === diskMeta.checksum;
  }
  return (
    memMeta.epoch === diskMeta.epoch
    && memMeta.revision === diskMeta.revision
    && memMeta.checksum === diskMeta.checksum
  );
}

/**
 * Unified fail-closed authoritative validation for both `POST /api/station/media-delete`
 * and `POST /api/station/library` (`action: 'asset.delete'`) inside `writeQueue` (OM-16B.1-R2.1/R2.2/R2.3):
 * - Reads validated disk snapshots of `library.json`, `station.json`, and `studio-presets.json`.
 * - Protects active & recoverable references across BOTH in-memory and on-disk versions.
 * - Fails closed (409) when memory/disk station states diverge or a previously known presets file disappeared,
 *   without altering disk files, physical media, active state, or OBS visibility.
 * - Returns the validated `diskLibrary` so commit writes NEVER overwrite valid disk updates with stale cache.
 */
function prepareAuthoritativeDelete(assetId: string) {
  let diskLibrary: ReturnType<typeof readLibraryFreshFromDisk>;
  let memoryLibrary: ReturnType<typeof getCachedLibrarySnapshot>;
  let diskStation: StationDocument | null;
  let diskMigratedFrom: number | null;
  let memoryStation: StationDocument | null;
  let currentPresets: ReturnType<typeof readStudioPresetsForDeleteCheck>;
  try {
    diskLibrary = readLibraryFreshFromDisk();
    memoryLibrary = getCachedLibrarySnapshot();
    const freshStation = loadStationFreshFromDisk();
    diskStation = freshStation.document;
    diskMigratedFrom = freshStation.migratedFrom;
    memoryStation = cached;
    currentPresets = readStudioPresetsForDeleteCheck();
  } catch {
    throw new PersistenceError(
      'MEDIA_DELETE_STATE_UNKNOWN',
      'No se puede verificar si el recurso está en uso porque el estado de la estación, catálogo o estilos no es legible.',
      409,
    );
  }

  const diskAsset = diskLibrary.assets.find(a => a.id === assetId) ?? null;
  const memoryAsset = memoryLibrary?.assets.find(a => a.id === assetId) ?? null;

  // OM-16B.1 Closure: When both memory and disk contain an entry for the same asset ID,
  // compare their canonical targets before any destructive effect. Divergent or unverifiable
  // targets fail closed (409 MEDIA_DELETE_STATE_UNKNOWN) without altering files, disk, or active view.
  if (diskAsset && memoryAsset) {
    const diskTargetKey = resolveComparableAssetTargetKey(diskAsset.url);
    const memoryTargetKey = resolveComparableAssetTargetKey(memoryAsset.url);
    if (!diskTargetKey || !memoryTargetKey || diskTargetKey !== memoryTargetKey) {
      throw new PersistenceError(
        'MEDIA_DELETE_STATE_UNKNOWN',
        'El destino del recurso en memoria difiere de library.json en disco para el mismo identificador; operación destructiva bloqueada sin alterar datos.',
        409,
      );
    }
  }

  // Protect active & recoverable references across BOTH memory and disk snapshots (memory first so
  // an actively published in-memory asset keeps returning 409 MEDIA_IN_USE_PUBLISHED even if disk rolled back).
  const candidateAsset = diskAsset ?? memoryAsset;
  if (candidateAsset) {
    if (memoryStation) {
      assertAssetDeletable(candidateAsset, {
        station: memoryStation,
        library: diskLibrary,
        studioPresets: currentPresets,
      });
    }
    if (diskStation) {
      assertAssetDeletable(candidateAsset, {
        station: diskStation,
        library: diskLibrary,
        studioPresets: currentPresets,
      });
    }
    if (!memoryStation && !diskStation) {
      assertAssetDeletable(candidateAsset, {
        station: null,
        library: diskLibrary,
        studioPresets: currentPresets,
      });
    }
    if (memoryLibrary) {
      assertAssetDeletable(candidateAsset, {
        station: memoryStation ?? diskStation,
        library: memoryLibrary,
        studioPresets: currentPresets,
      });
    }
  }

  if (!diskAsset && memoryAsset) {
    throw new PersistenceError(
      'MEDIA_DELETE_STATE_UNKNOWN',
      'El catálogo en memoria difiere de library.json en disco para este recurso; operación destructiva bloqueada sin sobrescribir datos.',
      409,
    );
  }

  if (!areStationDocsCoherent(memoryStation, diskStation, diskMigratedFrom)) {
    throw new PersistenceError(
      'MEDIA_DELETE_STATE_UNKNOWN',
      'El estado activo de la estación en memoria difiere de station.json en disco; operación destructiva bloqueada sin alterar datos ni el estado al aire.',
      409,
    );
  }

  return {
    diskAsset,
    diskLibrary,
    memoryLibrary,
    diskStation,
    memoryStation,
    currentPresets,
  };
}

async function save(
  next: Record<string, unknown>,
  notifyBroadcast = true,
  liveStateStatus?: LiveStateStatus,
): Promise<StationDocument> {
  if (legacyMigrationPending && existsSync(FILE)) {
    const preMigrationBackup = resolve(DATA_DIRECTORY, 'station.json.v1-pre-migration.bak');
    if (!existsSync(preMigrationBackup)) {
      try {
        await atomicWriteFile(preMigrationBackup, readFileSync(FILE), { mode: 0o600, tag: 'migbak' });
      } catch {
        /* non-fatal */
      }
    }
    legacyMigrationPending = false;
  }

  const stamped = stampStationDocument(next, cached?._persistence ?? null, { liveStateStatus });
  // 08.1.A — Offload durable fsync + rename + dir sync to libuv worker threads via atomicWriteFile()
  // so HTTP reads & SSE remain non-blocking while preserving 100% crash-safe durability.
  await atomicWriteFile(FILE, JSON.stringify(stamped), { mode: 0o600, tag: 'tmp' });
  cached = stamped;
  stationPersistedOnDisk = true;
  lastPersistenceError = null;

  if (notifyBroadcast) {
    const rev = stamped._persistence!.revision;
    const epoch = stamped._persistence!.epoch;
    const message = `id: ${epoch}:${rev}\nevent: update\ndata: ${JSON.stringify(broadcastSnapshot(stamped))}\n\n`;
    for (const client of subscribers) {
      try {
        if (client.destroyed || client.writableEnded) {
          subscribers.delete(client);
          continue;
        }
        const ok = client.write(message);
        if (!ok && client.writableLength > MAX_SSE_BACKLOG_BYTES) {
          subscribers.delete(client);
          client.destroy();
        }
      } catch {
        subscribers.delete(client);
      }
    }
  }
  return stamped;
}

export function reloadStateAfterRestore() {
  cached = null;
  stationPersistedOnDisk = false;
  legacyMigrationPending = false;
  lastPersistenceError = null;
  recoveryLockState = { blocked: false, action: 'none' };
  obsVisibilityConfirmedMonoMs = null;
  obsVisibilityRuntime = createInitialObsVisibilityState('backup_restored');
  resetStudioPresetsTracking(DATA_DIRECTORY);
  let state: StationDocument | null = null;
  try {
    state = load();
  } catch {
    state = null;
  }
  const rev = currentRevision(state);
  const epoch = currentEpoch(state) ?? 'none';
  const message = `id: ${epoch}:${rev}\nevent: update\ndata: ${JSON.stringify(broadcastSnapshot(state))}\n\n`;
  for (const client of subscribers) {
    try {
      client.write(message);
    } catch {
      subscribers.delete(client);
    }
  }
}

function json(res: ServerResponse, status: number, value: unknown) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

function sendPersistenceError(res: ServerResponse, err: unknown, fallbackStatus = 500, fallbackMsg = 'Error interno') {
  if (err instanceof PersistenceError) {
    json(res, err.httpStatus, { error: err.message, code: err.code, ...(err.details ?? {}) });
    return;
  }
  const msg = err instanceof Error ? err.message : fallbackMsg;
  json(res, fallbackStatus, { error: msg });
}

/**
 * Bounded UTF-8 body reader (fixes A00-10 late limits and A00-15 multi-byte UTF-8 split corruption).
 */
function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      rejectBody(new PersistenceError('IO_ERROR', 'Solicitud demasiado grande', 413));
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let oversized = false;
    req.on('data', (raw: Buffer | string) => {
      if (oversized) return;
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8');
      total += buf.length;
      if (total > maxBytes) {
        oversized = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on('error', err => rejectBody(err));
    req.on('end', () => {
      if (oversized) {
        rejectBody(new PersistenceError('IO_ERROR', 'Solicitud demasiado grande', 413));
        return;
      }
      resolveBody(Buffer.concat(chunks, total).toString('utf8'));
    });
  });
}

export function safeOrigin(req: IncomingMessage): boolean {
  const host = req.headers.host;
  if (!host || !/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)) return false;
  const secFetchSite = req.headers['sec-fetch-site'];
  if (typeof secFetchSite === 'string' && !['same-origin', 'same-site', 'none'].includes(secFetchSite)) {
    return false;
  }
  const origin = req.headers.origin;
  if (!origin) return true; // Browser source can omit Origin for same-origin requests.
  try {
    const url = new URL(origin);
    return url.host === host && ['http:', 'https:'].includes(url.protocol);
  } catch {
    return false;
  }
}

function parseExpectedRevision(req: IncomingMessage, bodyObj: Record<string, unknown>): {
  expectedRevision?: number;
  expectedEpoch?: string;
} {
  let expectedRevision: number | undefined;
  let expectedEpoch: string | undefined;
  if ('expectedRevision' in bodyObj && bodyObj.expectedRevision !== undefined) {
    if (!Number.isInteger(bodyObj.expectedRevision) || (bodyObj.expectedRevision as number) < 0) {
      throw new PersistenceError('IO_ERROR', 'expectedRevision inválido', 400);
    }
    expectedRevision = bodyObj.expectedRevision as number;
  } else {
    const hdr = req.headers['x-expected-revision'];
    if (typeof hdr === 'string' && hdr.trim() !== '') {
      const parsed = Number(hdr.trim());
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new PersistenceError('IO_ERROR', 'Cabecera X-Expected-Revision inválida', 400);
      }
      expectedRevision = parsed;
    }
  }
  if ('expectedEpoch' in bodyObj && bodyObj.expectedEpoch !== undefined) {
    if (typeof bodyObj.expectedEpoch !== 'string' || !bodyObj.expectedEpoch.trim()) {
      throw new PersistenceError('IO_ERROR', 'expectedEpoch inválido', 400);
    }
    expectedEpoch = bodyObj.expectedEpoch;
  }
  return { expectedRevision, expectedEpoch };
}

function validPatch(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
  const entries = Object.entries(payload).filter(([k]) => k !== 'expectedRevision' && k !== 'expectedEpoch');
  if (!entries.length || entries.some(([k, v]) => !FIELDS.has(k) || !v || typeof v !== 'object' || Array.isArray(v))) {
    return false;
  }
  const obj = payload as Record<string, unknown>;
  if (obj.episode) {
    const ep = obj.episode as Record<string, unknown>;
    if (
      typeof ep.title !== 'string'
      || ep.title.trim().length === 0
      || ep.title.length > 240
      || !Array.isArray(ep.rundown)
    ) {
      return false;
    }
    if ('id' in ep && ep.id !== undefined && !isEpisode(ep)) {
      return false;
    }
  }
  if (obj.components && !Object.values(obj.components).every(isValidGraphicRecord)) return false;
  if (obj.customComponents && !isCustomRegistry(obj.customComponents)) return false;
  if (obj.draftComponents && !Object.values(obj.draftComponents).every(isValidGraphicRecord)) return false;
  if (obj.draftCustomComponents && !isCustomRegistry(obj.draftCustomComponents)) return false;
  if (
    obj.countdown &&
    (typeof (obj.countdown as any).remainingSeconds !== 'number' ||
      !Number.isFinite((obj.countdown as any).remainingSeconds) ||
      typeof (obj.countdown as any).isRunning !== 'boolean')
  ) {
    return false;
  }
  return true;
}

export function stationMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void) {
  const route = req.url?.split('?')[0];
  // Maintenance is an exclusive transaction.
  if (recoveryBusy && route?.startsWith('/api/station/') && req.method !== 'GET' && req.method !== 'HEAD') {
    json(res, 423, {
      error: 'Estación en mantenimiento: espera a que finalice el respaldo o la restauración antes de guardar o publicar.',
    });
    return;
  }

  // REV-02-01: When a corrupt/unrecoverable restore journal locks storage, block ALL state mutations
  // (except explicit recovery diagnostics and restore from a verified COMPLETE backup).
  if (
    recoveryLockState.blocked &&
    route?.startsWith('/api/station/') &&
    route !== '/api/station/recovery' &&
    route !== '/api/station/health' &&
    route !== '/api/station/health/live' &&
    route !== '/api/station/health/ready'
  ) {
    json(res, 503, {
      error: recoveryLockState.reason || 'Almacenamiento bloqueado por journal de recuperación corrupto o incompleto.',
      code: 'RECOVERY_LOCKED',
      recoveryStatus: recoveryLockState.action,
    });
    return;
  }

  if (route === '/api/station/obs-visibility') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method === 'GET') {
      json(res, 200, { ok: true, ...getEffectiveObsVisibilityState() });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    void readRequestBody(req, 4096)
      .then((body) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(body);
        } catch {
          json(res, 400, { error: 'JSON inválido' });
          return;
        }
        const result = applyObsVisibilityUpdate(parsed);
        if ('status' in result) {
          json(res, result.status, { error: result.error, code: result.code });
          return;
        }
        json(res, 200, { ok: true, ...result.state });
      })
      .catch((err) => sendPersistenceError(res, err, 413, 'Solicitud demasiado grande'));
    return;
  }

  if (route === '/api/station/publications') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method === 'GET') {
      try {
        const state = load() ?? {};
        json(res, 200, {
          history: state.publicationHistory ?? {},
          revision: currentRevision(state),
          epoch: currentEpoch(state),
        });
      } catch (err) {
        sendPersistenceError(res, err);
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    void readRequestBody(req, 2500)
      .then(body =>
        writeQueue.enqueue(async () => {
          let action: any;
          try {
            action = JSON.parse(body);
          } catch {
            json(res, 400, { error: 'JSON inválido' });
            return;
          }
          try {
            if (
              !action ||
              !['publish', 'save', 'restore-draft', 'rename', 'remove', 'pin'].includes(action.action) ||
              typeof action.id !== 'string' ||
              !/^(banner|lower-third|chapter|section|question|quote|scripture|social|social-pill|logo-bug|ticker|editorial|waiting|break|outro|gfx-[a-f0-9]{24,32})$/.test(
                action.id,
              )
            ) {
              throw new Error('Gráfica o acción inválida');
            }
            if (action.action === 'publish' && action.confirm !== 'PUBLICAR') throw new Error('Confirma la publicación');
            if (action.action === 'remove' && action.confirm !== 'ELIMINAR') throw new Error('Confirma la eliminación');
            if (
              ['restore-draft', 'rename', 'remove', 'pin'].includes(action.action) &&
              (!Number.isInteger(action.version) || action.version < 0)
            ) {
              throw new Error('Selecciona una versión válida');
            }
            const { expectedRevision, expectedEpoch } = parseExpectedRevision(req, action);
            const old = load() ?? {};
            const curRev = currentRevision(old);
            const curEpoch = currentEpoch(old);
            if (
              (expectedRevision !== undefined && expectedRevision !== curRev) ||
              (expectedEpoch !== undefined && curEpoch !== null && expectedEpoch !== curEpoch)
            ) {
              throw new PersistenceError(
                'REVISION_CONFLICT',
                'Conflicto de revisión al actualizar publicaciones. Recarga el estado antes de reintentar.',
                409,
                { currentRevision: curRev, expectedRevision, epoch: curEpoch },
              );
            }
            let state: PublicationDocument;
            if (action.action === 'publish') state = applyPublication(old as PublicationDocument, action.id);
            else if (action.action === 'save') state = saveRevision(old as PublicationDocument, action.id, action.label ?? '');
            else if (action.action === 'restore-draft')
              state = restoreRevisionToDraft(old as PublicationDocument, action.id, action.version);
            else state = manageRevision(old as PublicationDocument, action.id, action.version, action.action, action.label);
            const saved = await save(state as Record<string, unknown>);
            const timeline = state.publicationHistory?.[action.id];
            json(res, 200, {
              ok: true,
              revision: saved._persistence!.revision,
              epoch: saved._persistence!.epoch,
              history: timeline ?? null,
              published:
                action.action === 'publish'
                  ? action.id.startsWith('gfx-')
                    ? state.customComponents?.[action.id]
                    : state.components?.[action.id as keyof typeof state.components]
                  : undefined,
              draft:
                action.action === 'restore-draft'
                  ? action.id.startsWith('gfx-')
                    ? state.draftCustomComponents?.[action.id]
                    : state.draftComponents?.[action.id as keyof typeof state.draftComponents]
                  : undefined,
            });
          } catch (err: any) {
            if (err instanceof PersistenceError) {
              sendPersistenceError(res, err);
              return;
            }
            json(res, 409, { error: err.message || 'Publicación rechazada' });
          }
        }),
      )
      .catch(err => sendPersistenceError(res, err, 413, 'Operación demasiado grande'));
    return;
  }

  if (route === '/api/station/recovery') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method === 'GET') {
      void Promise.all([listBackups(DATA_DIRECTORY), inspectBackups(DATA_DIRECTORY), inspectRuntime(DATA_DIRECTORY)])
        .then(([backups, backupInventory, diagnostics]) =>
          json(res, 200, {
            backups,
            backupInventory,
            diagnostics,
            recoveryLock: recoveryLockState,
          }),
        )
        .catch((err: Error) => json(res, 500, { error: err.message }));
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    void readRequestBody(req, 4096)
      .then(body => {
        if (recoveryBusy) {
          json(res, 409, { error: 'Ya hay una operación de recuperación en curso' });
          return;
        }
        let action: any;
        try {
          action = JSON.parse(body);
        } catch {
          json(res, 400, { error: 'JSON inválido' });
          return;
        }
        if (!action || !['create', 'restore'].includes(action.action)) {
          json(res, 400, { error: 'Acción inválida' });
          return;
        }
        if (action.action === 'create' && recoveryLockState.blocked) {
          json(res, 503, {
            error: 'No se puede crear un respaldo mientras existe un journal corrupto pendiente. Restaura un respaldo válido primero.',
            code: 'RECOVERY_LOCKED',
          });
          return;
        }
        if (action.action === 'restore' && (action.confirm !== 'RESTAURAR' || typeof action.id !== 'string')) {
          json(res, 400, { error: 'Restauración sin confirmación explícita' });
          return;
        }
        if (action.action === 'restore') {
          let current: StationDocument | null = null;
          try {
            current = load();
          } catch {
            // Allow restoring FROM a verified COMPLETE backup to recover a corrupt or journal-locked station.
            current = null;
          }
          const publishedGraphics = [
            ...Object.values((current?.components ?? {}) as Record<string, { visibleInOBS?: boolean; obsVisibilityState?: string }>),
            ...Object.values((current?.customComponents ?? {}) as Record<string, { visibleInOBS?: boolean; obsVisibilityState?: string }>),
          ];
          const onAir = publishedGraphics.some(graphic => graphic?.visibleInOBS);
          if (onAir) {
            json(res, 409, {
              error: 'Retira todas las gráficas del aire antes de restaurar un respaldo de la estación.',
              code: 'GRAPHICS_ON_AIR',
            });
            return;
          }
          const unknownVisibility = !recoveryLockState.blocked
            && publishedGraphics.length > 0
            && (
              current?._persistence?.liveStateStatus === 'UNKNOWN'
              || publishedGraphics.some(graphic => graphic?.obsVisibilityState === 'OBS_VISIBILITY_UNKNOWN')
            );
          if (unknownVisibility && action.acknowledgeUnknownVisibility !== true) {
            json(res, 409, {
              error: 'La visibilidad OBS de una o más gráficas publicadas es desconocida (OBS_VISIBILITY_UNKNOWN). Reconcilia con OBS o confirma explícitamente antes de restaurar.',
              code: 'GRAPHICS_VISIBILITY_UNKNOWN',
            });
            return;
          }
        }
        recoveryBusy = true;
        void writeQueue
          .enqueue(async () => {
            try {
              const result =
                action.action === 'create'
                  ? { backup: await createBackup(DATA_DIRECTORY) }
                  : { restoration: await restoreBackup(DATA_DIRECTORY, action.id) };
              if (action.action === 'restore') {
                resetLibraryCache();
                reloadStateAfterRestore();
              }
              json(res, 200, { ok: true, ...result });
            } catch (err: any) {
              if (err instanceof PersistenceError) {
                sendPersistenceError(res, err);
                return;
              }
              json(res, 422, { error: err.message || 'No se pudo ejecutar la operación' });
            } finally {
              recoveryBusy = false;
            }
          })
          .catch((err) => {
            recoveryBusy = false;
            if (!res.headersSent && !res.destroyed) {
              sendPersistenceError(res, err, 503, 'Operación de recuperación rechazada por sobrecarga');
            }
          });
      })
      .catch(err => sendPersistenceError(res, err, 413, 'Solicitud demasiado grande'));
    return;
  }

  if (route === '/api/station/studio-presets') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method === 'GET') {
      try {
        json(res, 200, { presets: readStudioPresets() });
      } catch (e: any) {
        sendPersistenceError(res, e, 500, 'No se pudieron leer los estilos');
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    void readRequestBody(req, 250_000)
      .then(body =>
        writeQueue.enqueue(() => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(body);
          } catch {
            json(res, 400, { error: 'JSON inválido' });
            return;
          }
          try {
            if (
              parsed
              && typeof parsed === 'object'
              && !Array.isArray(parsed)
              && (parsed as { action?: unknown }).action === 'save'
              && validStudioPreset((parsed as { preset?: unknown }).preset)
            ) {
              validateNewlyIntroducedPresetSaveRefs({
                preset: (parsed as { preset: Parameters<typeof validateNewlyIntroducedPresetSaveRefs>[0]['preset'] }).preset,
                existingPresets: readStudioPresets(),
                getLibrary: () => readLibrary(),
                dataDir: DATA_DIRECTORY,
              });
            }
            json(res, 200, { presets: mutateStudioPresets(parsed) });
          } catch (e: any) {
            if (e instanceof PersistenceError) {
              sendPersistenceError(res, e);
              return;
            }
            json(res, 400, { error: e.message || 'No se pudo guardar el estilo' });
          }
        }),
      )
      .catch(err => sendPersistenceError(res, err, 413, 'El estilo supera el límite permitido'));
    return;
  }

  if (route === '/api/station/library') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method === 'GET') {
      try {
        json(res, 200, { library: libraryWithStatus() });
      } catch (err) {
        sendPersistenceError(res, err);
      }
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    void readRequestBody(req, 3_000_000)
      .then(body =>
        writeQueue.enqueue(() => {
          let action: any;
          try {
            action = JSON.parse(body);
          } catch {
            json(res, 400, { error: 'JSON inválido' });
            return;
          }
          try {
            // OM-16B.1-R2 (H02.1 + R1.2 + R2.1 + R2.2 + R2.3): Enforce unified fail-closed validation across
            // both memory & disk snapshots and commit directly on the validated `diskLibrary` base.
            if (action && typeof action === 'object' && action.action === 'asset.delete') {
              if (typeof action.id !== 'string') throw new Error('Identificador inválido.');
              const ctx = prepareAuthoritativeDelete(action.id);
              json(res, 200, { library: mutateLibrary(action, ctx.diskLibrary) });
              return;
            }
            if (action && typeof action === 'object' && action.action === 'episode.reconcile') {
              const curStation = load();
              if (!curStation || !isEpisode(curStation.episode)) {
                json(res, 409, { error: 'No hay episodio activo válido en estación para reconciliar.' });
                return;
              }
              const reconciledLibrary = mutateLibrary({ action: 'episode.save', episode: curStation.episode });
              try { clearEpisodeSyncJournal(DATA_DIRECTORY); } catch { /* ignore */ }
              episodeSyncState = { diverged: false };
              json(res, 200, { ok: true, library: reconciledLibrary, episode: curStation.episode, episodeSync: episodeSyncState });
              return;
            }
            if (action && typeof action === 'object' && action.action === 'asset.save' && isMediaAsset(action.asset)) {
              // OM-16B.1-R1 (R1.3): Reject late metadata save re-introducing a deleted/absent local media asset.
              validateAssetSave({
                asset: action.asset,
                library: readLibrary(),
                dataDir: DATA_DIRECTORY,
              });
            } else if (action && typeof action === 'object' && action.action === 'episode.save' && isEpisode(action.episode)) {
              // OM-16B.1 (H02.2) + OM-16B.3 (H03.2):
              // 1. Validate newly introduced media refs.
              // 2. When baseEpisode is provided (or active episode diverged in station.json), preserve newer fields and reject same-field conflicts with 409 EPISODE_CONFLICT.
              const currentLibrary = readLibrary();
              let currentStation: StationDocument | null = null;
              try {
                currentStation = load();
              } catch {
                currentStation = null;
              }
              const isActiveEpisode = Boolean(isEpisode(currentStation?.episode) && currentStation!.episode.id === action.episode.id);
              const existingLibEp = currentLibrary.episodes.find(e => e.id === action.episode.id);
              const authoritativeEp = isActiveEpisode
                ? (currentStation!.episode as EpisodeData)
                : existingLibEp;
              let effectiveEpisode: EpisodeData = action.episode;

              if (action.baseEpisode && isEpisode(action.baseEpisode) && authoritativeEp) {
                const mergeRes = mergeEpisodeEdits({
                  base: action.baseEpisode,
                  current: authoritativeEp,
                  edited: action.episode,
                  changedFields: Array.isArray(action.changedFields) ? action.changedFields : undefined,
                });
                if ('code' in mergeRes) {
                  throw new PersistenceError(
                    'EPISODE_CONFLICT',
                    mergeRes.code === 'EPISODE_ID_MISMATCH'
                      ? 'El episodio editado no coincide con el identificador esperado.'
                      : 'Conflicto de edición: el mismo campo del episodio cambió en otra actualización.',
                    409,
                    {
                      conflictType: mergeRes.code,
                      conflicts: mergeRes.conflicts,
                      currentEpisode: authoritativeEp,
                      currentRevision: currentRevision(currentStation),
                      epoch: currentEpoch(currentStation),
                    },
                  );
                }
                effectiveEpisode = mergeRes.merged;
              } else if (
                isActiveEpisode
                && existingLibEp
                && isEpisode(currentStation?.episode)
                && JSON.stringify(action.episode.rundown) === JSON.stringify(existingLibEp.rundown)
                && JSON.stringify(currentStation!.episode.rundown) !== JSON.stringify(existingLibEp.rundown)
              ) {
                // Legacy caller without baseEpisode sent stale catalog rundown while station holds newer rundown:
                // preserve authoritative station rundown & preparation instead of silently reverting them.
                effectiveEpisode = {
                  ...action.episode,
                  rundown: structuredClone(currentStation!.episode.rundown),
                  preparation: currentStation!.episode.preparation
                    ? structuredClone(currentStation!.episode.preparation)
                    : action.episode.preparation,
                };
              }

              validateNewlyIntroducedEpisodeSaveRefs({
                episode: effectiveEpisode,
                library: currentLibrary,
                station: currentStation,
                dataDir: DATA_DIRECTORY,
              });
              const updatedLibrary = mutateLibrary({ action: 'episode.save', episode: effectiveEpisode });
              json(res, 200, { library: updatedLibrary, episode: effectiveEpisode });
              return;
            }
            json(res, 200, { library: mutateLibrary(action) });
          } catch (err: any) {
            if (err instanceof PersistenceError) {
              sendPersistenceError(res, err);
              return;
            }
            json(res, 400, { error: err.message || 'Solicitud inválida' });
          }
        }),
      )
      .catch(err => sendPersistenceError(res, err, 413, 'Catálogo demasiado grande'));
    return;
  }

  if (route === '/api/station/media' && req.method === 'POST') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    const contentLength = Number(req.headers['content-length']);
    if (contentLength > MAX_MEDIA_BYTES) {
      json(res, 413, { error: 'Máximo 150 MB por recurso' });
      return;
    }
    void (async () => {
      try {
        const asset = await uploadMedia(req);
        try {
          const library = await writeQueue.enqueue(() => mutateLibrary({ action: 'asset.save', asset }));
          json(res, 201, { asset, library });
        } catch (err) {
          await deleteMediaFile(asset.url).catch(() => undefined);
          throw err;
        }
      } catch (err: any) {
        if (!res.headersSent && !res.destroyed) {
          if (err instanceof PersistenceError) sendPersistenceError(res, err);
          else json(res, 422, { error: err.message || 'No se pudo subir el recurso' });
        }
      }
    })();
    return;
  }

  if (route?.startsWith('/api/station/media/')) {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    serveMedia(req, res, route.slice('/api/station/media/'.length));
    return;
  }

  if (route === '/api/station/media-delete' && req.method === 'POST') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    void readRequestBody(req, 1024)
      .then(body =>
        writeQueue.enqueue(async () => {
          try {
            const { id } = JSON.parse(body);
            if (typeof id !== 'string') throw new Error('Recurso inválido');
            const ctx = prepareAuthoritativeDelete(id);
            if (!ctx.diskAsset) throw new Error('Recurso no encontrado');
            const library = await executeSafeMediaDelete({
              dataDir: DATA_DIRECTORY,
              asset: ctx.diskAsset,
              station: ctx.memoryStation ?? ctx.diskStation,
              secondaryStations: [ctx.diskStation],
              library: ctx.diskLibrary,
              secondaryLibraries: [ctx.memoryLibrary],
              studioPresets: ctx.currentPresets,
              commitCatalogDelete: assetId => mutateLibrary({ action: 'asset.delete', id: assetId }, ctx.diskLibrary),
            });
            json(res, 200, { library });
          } catch (err: any) {
            if (!res.headersSent) {
              if (err instanceof PersistenceError) sendPersistenceError(res, err);
              else json(res, 400, { error: err.message || 'Error al eliminar' });
            }
          }
        }),
      )
      .catch(err => sendPersistenceError(res, err, 413, 'Solicitud demasiado grande'));
    return;
  }

  if (route === '/api/station/assets/logo') {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method !== 'POST') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    const declaredType = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(declaredType)) {
      json(res, 415, { error: 'Sube una imagen PNG, JPG o WebP.' });
      return;
    }
    const expectedSize = Number(req.headers['content-length']);
    if (Number.isFinite(expectedSize) && expectedSize > MAX_LOGO_BYTES) {
      json(res, 413, { error: 'Logo demasiado grande (máx. 4 MB).' });
      return;
    }
    const parts: Buffer[] = [];
    let size = 0;
    let oversized = false;
    req.on('data', (chunk: Buffer) => {
      if (oversized) return;
      size += chunk.length;
      if (size > MAX_LOGO_BYTES) {
        oversized = true;
        parts.length = 0;
        return;
      }
      parts.push(chunk);
    });
    req.on('end', () => {
      if (oversized) {
        json(res, 413, { error: 'Logo demasiado grande (máx. 4 MB).' });
        return;
      }
      try {
        const url = storeLogo(Buffer.concat(parts, size), declaredType);
        json(res, 201, { url });
      } catch (err: any) {
        if (err instanceof PersistenceError) sendPersistenceError(res, err);
        else json(res, 422, { error: err.message || 'Logo inválido' });
      }
    });
    return;
  }

  if (route?.startsWith('/api/station/assets/')) {
    if (!safeOrigin(req)) {
      json(res, 403, { error: 'Origen no autorizado' });
      return;
    }
    if (req.method !== 'GET') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    const file = readLogo(route.slice('/api/station/assets/'.length));
    if (!file) {
      json(res, 404, { error: 'Imagen no encontrada' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': file.mime,
      'Content-Length': file.bytes.length,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(file.bytes);
    return;
  }

  if (route !== '/api/station/state' && route !== '/api/station/events') {
    next();
    return;
  }
  if (!safeOrigin(req)) {
    json(res, 403, { error: 'Solo se permite origen local.' });
    return;
  }

  if (route === '/api/station/events') {
    if (req.method !== 'GET') {
      json(res, 405, { error: 'Método no permitido' });
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': conectado\n\n');
    try {
      const state = load();
      if (state) {
        const rev = currentRevision(state);
        const epoch = currentEpoch(state) ?? 'none';
        res.write(`id: ${epoch}:${rev}\nevent: update\ndata: ${JSON.stringify(broadcastSnapshot(state))}\n\n`);
      }
    } catch {
      res.write('event: error\ndata: {"code":"CORRUPT_DATA"}\n\n');
    }
    subscribers.add(res);
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        subscribers.delete(res);
      }
    }, 20000);
    req.on('close', () => {
      clearInterval(ping);
      subscribers.delete(res);
    });
    return;
  }

  if (req.method === 'GET') {
    try {
      const state = load();
      const rev = currentRevision(state);
      const epoch = currentEpoch(state);
      const parsedUrl = new URL(req.url || '/api/station/state', 'http://127.0.0.1');
      const queryMutationId = parsedUrl.searchParams.get('mutationId');
      const mutationEntry = queryMutationId ? committedEpisodeMutations.get(queryMutationId) : undefined;
      const etag = `W/"${epoch ?? 'init'}:${rev}"`;
      if (!queryMutationId && typeof req.headers['if-none-match'] === 'string' && req.headers['if-none-match'].trim() === etag) {
        res.writeHead(304, {
          ETag: etag,
          'Cache-Control': 'no-cache',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ETag: etag,
      });
      res.end(JSON.stringify({
        state,
        revision: rev,
        epoch,
        episodeSync: episodeSyncState,
        ...(queryMutationId
          ? {
              mutationStatus: mutationEntry
                ? { committed: true, ...mutationEntry }
                : { committed: false },
            }
          : {}),
      }));
    } catch (err) {
      sendPersistenceError(res, err);
    }
    return;
  }

  if (req.method !== 'PATCH') {
    json(res, 405, { error: 'Método no permitido' });
    return;
  }

  const restoring = req.headers['x-stdq-restore'] === '1';
  void readRequestBody(req, restoring ? RESTORE_BYTES : STATION_BYTES)
    .then(body =>
      writeQueue.enqueue(async () => {
        let patch: Record<string, unknown>;
        try {
          patch = JSON.parse(body);
        } catch {
          json(res, 400, { error: 'JSON inválido' });
          return;
        }
        try {
          const { expectedRevision, expectedEpoch } = parseExpectedRevision(req, patch);
          let syncLibrary = patch?.syncLibrary === true;
          const activateEpisodeId = typeof patch?.activateEpisodeId === 'string' && patch.activateEpisodeId.trim().length > 0 && patch.activateEpisodeId.length <= 128
            ? patch.activateEpisodeId.trim()
            : undefined;
          const episodeBase = patch?.episodeBase;
          const episodeChangedFields = Array.isArray(patch?.episodeChangedFields)
            ? (patch.episodeChangedFields as unknown[]).filter((x): x is string => typeof x === 'string')
            : undefined;
          const clientMutationId = typeof patch?.clientMutationId === 'string' && patch.clientMutationId.trim().length > 0 && patch.clientMutationId.length <= 128
            ? patch.clientMutationId.trim()
            : undefined;
          if ('syncLibrary' in patch) delete patch.syncLibrary;
          if ('activateEpisodeId' in patch) delete patch.activateEpisodeId;
          if ('episodeBase' in patch) delete patch.episodeBase;
          if ('episodeChangedFields' in patch) delete patch.episodeChangedFields;
          if ('clientMutationId' in patch) delete patch.clientMutationId;

          if (clientMutationId && committedEpisodeMutations.has(clientMutationId)) {
            const cachedMut = committedEpisodeMutations.get(clientMutationId)!;
            if (cachedMut.librarySynced) {
              json(res, 200, {
                ok: true,
                revision: cachedMut.revision,
                epoch: cachedMut.epoch,
                episode: cachedMut.episode,
                library: libraryWithStatus(),
                librarySynced: true,
                idempotentReplay: true,
                episodeSync: episodeSyncState,
              });
              return;
            }
            // OM-16B.3-R1 (R1.2): Idempotent retry of a PARTIAL_PERSISTENCE mutation completes library sync
            // without re-writing station.json or duplicating station revisions!
            try {
              const updatedLibrary = mutateLibrary({ action: 'episode.save', episode: cachedMut.episode });
              try { clearEpisodeSyncJournal(DATA_DIRECTORY); } catch { /* ignore */ }
              episodeSyncState = { diverged: false };
              recordCommittedEpisodeMutation(clientMutationId, {
                ...cachedMut,
                librarySynced: true,
              });
              json(res, 200, {
                ok: true,
                revision: cachedMut.revision,
                epoch: cachedMut.epoch,
                episode: cachedMut.episode,
                library: updatedLibrary,
                librarySynced: true,
                idempotentReplay: true,
                episodeSync: episodeSyncState,
              });
              return;
            } catch (retryLibErr: any) {
              const retryMsg = retryLibErr instanceof Error ? retryLibErr.message : String(retryLibErr);
              throw new PersistenceError(
                'PARTIAL_PERSISTENCE',
                `La estación guardó el episodio, pero el catálogo sigue pendiente de sincronizar (${retryMsg}). Reconcilia el catálogo.`,
                503,
                {
                  stationSaved: true,
                  librarySaved: false,
                  revision: cachedMut.revision,
                  epoch: cachedMut.epoch,
                  episode: cachedMut.episode,
                },
              );
            }
          }

          const restore = patch?.restoreLibrary;
          if (restoring && restore === undefined) {
            json(res, 400, { error: 'Falta el catálogo de restauración.' });
            return;
          }
          if (restore !== undefined) {
            delete patch.restoreLibrary;
            const { expectedRevision: _revision, expectedEpoch: _epoch, ...station } = patch;
            const sizeError = restoreSizeError(station, restore);
            if (sizeError) {
              json(res, 413, { error: sizeError });
              return;
            }
            if ((restore !== true && !isLibrary(restore)) || !isEpisode(patch.episode) ||
                !patch.draftComponents || patch.components || patch.customComponents) {
              json(res, 400, { error: 'Respaldo de Biblioteca inválido' });
              return;
            }
          }
          if (activateEpisodeId !== undefined) {
            if (patch.episode !== undefined) {
              json(res, 400, { error: 'No combines activateEpisodeId con un objeto episode completo.' });
              return;
            }
            syncLibrary = true;
          } else if (syncLibrary && !isEpisode(patch.episode)) {
            json(res, 400, { error: 'Episodio inválido para sincronización coordinada.' });
            return;
          }

          const previous = load();
          const curRev = currentRevision(previous);
          const curEpoch = currentEpoch(previous);
          if (
            (expectedRevision !== undefined && expectedRevision !== curRev) ||
            (expectedEpoch !== undefined && curEpoch !== null && expectedEpoch !== curEpoch)
          ) {
            throw new PersistenceError(
              'REVISION_CONFLICT',
              'Conflicto de revisión: existe una versión más reciente en el servidor.',
              409,
              { currentRevision: curRev, expectedRevision, epoch: curEpoch },
            );
          }

          // OM-16B.3-R1 (R1.2): Resolve or block pending episode sync inside writeQueue BEFORE
          // any episode-changing mutation (activation, creation, or edit). Never blocks non-editorial/OBS ops!
          if (restore === undefined && (activateEpisodeId !== undefined || syncLibrary || patch.episode !== undefined)) {
            flushPendingEpisodeSyncBeforeMutation(previous);
          }

          // OM-16B.3-R1 (R1.3): Resolve explicit episode activation from authoritative catalog inside writeQueue.
          if (activateEpisodeId !== undefined) {
            const currentCatalog = readLibrary();
            const targetEpisode = currentCatalog.episodes.find(e => e.id === activateEpisodeId);
            if (!targetEpisode) {
              throw new PersistenceError(
                'EPISODE_NOT_FOUND',
                'El episodio seleccionado ya no existe en Biblioteca. Actualiza el catálogo.',
                404,
                {
                  episodeId: activateEpisodeId,
                  currentRevision: curRev,
                  epoch: curEpoch,
                },
              );
            }
            patch.episode = structuredClone(targetEpisode);
          }

          if (!validPatch(patch)) {
            json(res, 400, { error: 'Estado inválido' });
            return;
          }
          if (
            previous &&
            patch.components &&
            !operationalOnlyPatch(
              previous.components as Record<string, EditorialComponentConfig> | undefined,
              patch.components as Record<string, EditorialComponentConfig>,
            )
          ) {
            json(res, 409, {
              error: 'No se permite cambiar diseños publicados mediante sincronización directa. Usa Publicar.',
            });
            return;
          }
          if (
            previous &&
            patch.customComponents &&
            !operationalOnlyPatch(
              (previous.customComponents ?? {}) as Record<string, EditorialComponentConfig>,
              patch.customComponents as Record<string, EditorialComponentConfig>,
            )
          ) {
            json(res, 409, {
              error: 'No se permite cambiar gráficas publicadas mediante sincronización directa. Usa Publicar.',
            });
            return;
          }

          // OM-16B.3 (H03.2) + OM-16B.3-R1 (R1.3):
          // - Active episode edit with baseEpisode: 3-way merge against authoritative station.json episode.
          // - Switching to an existing catalog episode via raw object (without activateEpisodeId): NEVER allow
          //   a stale client copy B1 to overwrite a newer catalog version B2!
          if (activateEpisodeId === undefined && isEpisode(patch.episode)) {
            const sameAsActive = isEpisode(previous?.episode) && previous!.episode.id === patch.episode.id;
            if (episodeBase !== undefined && isEpisode(previous?.episode)) {
              if (!isEpisode(episodeBase)) {
                json(res, 400, { error: 'Base de comparación de episodio inválida.' });
                return;
              }
              const mergeRes = mergeEpisodeEdits({
                base: episodeBase,
                current: previous.episode as EpisodeData,
                edited: patch.episode,
                changedFields: episodeChangedFields,
              });
              if ('code' in mergeRes) {
                throw new PersistenceError(
                  'EPISODE_CONFLICT',
                  mergeRes.code === 'EPISODE_ID_MISMATCH'
                    ? 'El episodio activo cambió durante el guardado. Recarga antes de aplicar tus cambios.'
                    : 'Conflicto de edición: el mismo campo del episodio cambió en otra actualización.',
                  409,
                  {
                    conflictType: mergeRes.code,
                    conflicts: mergeRes.conflicts,
                    currentEpisode: previous.episode,
                    currentRevision: curRev,
                    epoch: curEpoch,
                  },
                );
              }
              if (!isEpisode(mergeRes.merged)) {
                json(res, 400, { error: 'Resultado de episodio inválido.' });
                return;
              }
              patch.episode = mergeRes.merged;
            } else if (syncLibrary && !sameAsActive && restore === undefined) {
              const existingInCatalog = readLibrary().episodes.find(e => e.id === (patch.episode as EpisodeData).id);
              if (existingInCatalog && JSON.stringify(existingInCatalog) !== JSON.stringify(patch.episode)) {
                throw new PersistenceError(
                  'EPISODE_CONFLICT',
                  'El episodio seleccionado cambió en Biblioteca antes de activarlo. Recarga el catálogo o activa por identificador.',
                  409,
                  {
                    conflictType: 'STALE_EPISODE_ACTIVATION',
                    conflicts: [],
                    currentEpisode: existingInCatalog,
                    currentRevision: curRev,
                    epoch: curEpoch,
                  },
                );
              }
            }
          }

          const cleanPatch = Object.fromEntries(
            Object.entries(patch).filter(([k]) => k !== 'expectedRevision' && k !== 'expectedEpoch'),
          );
          if (restore === undefined) {
            validateNewlyIntroducedStationPatchRefs({
              previous,
              patch: cleanPatch,
              getLibrary: () => readLibrary(),
              dataDir: DATA_DIRECTORY,
            });
            if (syncLibrary && isEpisode(cleanPatch.episode)) {
              validateNewlyIntroducedEpisodeSaveRefs({
                episode: cleanPatch.episode,
                library: readLibrary(),
                station: previous,
                dataDir: DATA_DIRECTORY,
              });
            }
          }
          let newState: Record<string, unknown> = { ...(previous || {}), ...cleanPatch };
          // B01-GRD-001 (09D.1): A generic data PATCH MUST NEVER auto-confirm OBS visibility.
          // Live status mirrors ONLY verified runtime OBS visibility state established via /api/station/obs-visibility.
          const effectiveVis = getEffectiveObsVisibilityState();
          const isVerifiedLive =
            effectiveVis.visibilityState === 'OBS_VISIBILITY_CONFIRMED'
            && effectiveVis.obsControlConnected;
          const liveStatus: LiveStateStatus = isVerifiedLive ? 'OBS_CONFIRMED' : 'UNKNOWN';
          if (isVerifiedLive && (cleanPatch.components || cleanPatch.customComponents)) {
            newState = markVisibilityConfirmed(newState);
          }
          // The write queue excludes competing catalog mutations during compensation.
          let previousLibrary: ReturnType<typeof readLibrary> | undefined;
          if (restore !== undefined && isEpisode(patch.episode)) {
            previousLibrary = readLibrary();
            const target = isLibrary(restore) ? restore : previousLibrary;
            mutateLibrary({ action: 'library.replace', library: {
              ...target, episodes: upsertEpisode(target.episodes, patch.episode),
            } });
          }

          if (syncLibrary && isEpisode(cleanPatch.episode)) {
            const targetEp = cleanPatch.episode;
            const txId = clientMutationId || `ep-tx-${randomUUID()}`;
            writeEpisodeSyncJournal(DATA_DIRECTORY, {
              version: 1,
              txId,
              stage: 'STATION_PENDING',
              episodeId: targetEp.id,
              previousRevision: curRev,
              expectedStationRevision: curRev + 1,
              stationRevision: curRev,
              stationEpoch: curEpoch,
              targetEpisode: targetEp,
              createdAt: new Date().toISOString(),
            });
            let saved: StationDocument;
            try {
              saved = await save(newState,
                Boolean(cleanPatch.components || cleanPatch.customComponents || cleanPatch.countdown),
                liveStatus);
            } catch (error) {
              try { clearEpisodeSyncJournal(DATA_DIRECTORY); } catch { /* ignore */ }
              throw error;
            }
            const savedRev = saved._persistence!.revision;
            const savedEpoch = saved._persistence!.epoch;
            const savedEp = saved.episode as EpisodeData;

            writeEpisodeSyncJournal(DATA_DIRECTORY, {
              version: 1,
              txId,
              stage: 'LIBRARY_PENDING',
              episodeId: savedEp.id,
              previousRevision: curRev,
              expectedStationRevision: savedRev,
              stationRevision: savedRev,
              stationEpoch: savedEpoch,
              targetEpisode: savedEp,
              createdAt: new Date().toISOString(),
            });

            try {
              const updatedLibrary = mutateLibrary({ action: 'episode.save', episode: savedEp });
              try { clearEpisodeSyncJournal(DATA_DIRECTORY); } catch { /* ignore */ }
              episodeSyncState = { diverged: false };
              recordCommittedEpisodeMutation(clientMutationId, {
                revision: savedRev,
                epoch: savedEpoch,
                episode: savedEp,
                librarySynced: true,
              });
              json(res, 200, {
                ok: true,
                revision: savedRev,
                epoch: savedEpoch,
                episode: savedEp,
                library: updatedLibrary,
                librarySynced: true,
                episodeSync: episodeSyncState,
              });
              return;
            } catch (libErr: any) {
              const errMsg = libErr instanceof Error ? libErr.message : String(libErr);
              episodeSyncState = {
                diverged: true,
                pendingEpisodeId: savedEp.id,
                stationRevision: savedRev,
                reason: 'library_write_failed',
                error: errMsg,
              };
              recordCommittedEpisodeMutation(clientMutationId, {
                revision: savedRev,
                epoch: savedEpoch,
                episode: savedEp,
                librarySynced: false,
              });
              throw new PersistenceError(
                'PARTIAL_PERSISTENCE',
                `Episodio guardado en estación (rev ${savedRev}), pero falló el catálogo: ${errMsg}. Usa Reconciliar catálogo o reinicia el motor.`,
                503,
                {
                  stationSaved: true,
                  librarySaved: false,
                  revision: savedRev,
                  epoch: savedEpoch,
                  episode: savedEp,
                },
              );
            }
          }

          let saved: StationDocument;
          try {
            saved = await save(newState,
              Boolean(cleanPatch.components || cleanPatch.customComponents || cleanPatch.countdown),
              liveStatus);
          } catch (error) {
            if (previousLibrary) {
              try { mutateLibrary({ action: 'library.replace', library: previousLibrary }); }
              catch { throw new Error('Restauración incompleta. Revisa el catálogo y el respaldo de seguridad.'); }
            }
            throw error;
          }
          json(res, 200, { ok: true, revision: saved._persistence!.revision, epoch: saved._persistence!.epoch });
        } catch (err) {
          sendPersistenceError(res, err);
        }
      }),
    )
    .catch(err => sendPersistenceError(res, err, 413, 'Estado demasiado grande'));
}

function attachViteStationBridge(server: any): Promise<void> | void {
  const isRealViteServer = Boolean(server && (server.httpServer || server.config));
  if (!isRealViteServer) {
    // Preserve synchronous registration for lightweight unit-test mocks ({ middlewares: { use } }).
    void ensureStationReady();
    server.middlewares.use(stationMiddleware);
    return;
  }

  return (async () => {
    const writerLock = new SingleWriterLock(DATA_DIRECTORY, {
      version: '4.2.0',
      port: null,
    });
    await writerLock.acquire();

    let released = false;
    let listening = false;
    let closingViaServerClose = false;
    const onExit = () => {
      if (released) return;
      released = true;
      writerLock.release();
    };
    const releaseLock = () => {
      if (released) return;
      released = true;
      process.off('exit', onExit);
      writerLock.release();
    };
    process.once('exit', onExit);

    const httpServer = server.httpServer;
    const onListening = () => {
      listening = true;
      const addr = httpServer?.address?.();
      if (addr && typeof addr === 'object' && typeof addr.port === 'number') {
        writerLock.updatePort(addr.port);
      }
    };
    const onHttpClose = () => {
      if (!closingViaServerClose) releaseLock();
    };
    const onPreListenError = () => {
      if (!listening) releaseLock();
    };

    try {
      if (httpServer && typeof httpServer.once === 'function') {
        httpServer.once('listening', onListening);
        httpServer.once('close', onHttpClose);
        httpServer.once('error', onPreListenError);
        if (httpServer.listening) onListening();
      }

      if (typeof server.close === 'function') {
        const origClose = server.close.bind(server);
        server.close = async (...args: unknown[]) => {
          closingViaServerClose = true;
          try {
            return await origClose(...args);
          } finally {
            await drainPendingWrites(5000).catch(() => undefined);
            releaseLock();
          }
        };
      }

      await ensureStationReady();
      server.middlewares.use(stationMiddleware);
    } catch (err) {
      if (httpServer && typeof httpServer.off === 'function') {
        httpServer.off('listening', onListening);
        httpServer.off('close', onHttpClose);
        httpServer.off('error', onPreListenError);
      }
      releaseLock();
      throw err;
    }
  })();
}

export function stationBridge(): Plugin {
  return {
    name: 'stdq-station-bridge',
    configureServer(server) {
      return attachViteStationBridge(server);
    },
    configurePreviewServer(server) {
      return attachViteStationBridge(server);
    },
  };
}
