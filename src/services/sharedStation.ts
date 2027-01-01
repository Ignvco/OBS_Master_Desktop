import type { EpisodeData, EditorialComponentConfig, ComponentType, CountdownState, CustomComponentRegistry, LibraryCatalog } from '../types';
import type { EpisodeFieldConflict, EpisodeFieldKey } from '../utils/libraryCatalog';
import type { PublicationHistory, PublicationTimeline } from '../utils/publicationEngine';

export interface SharedStationState {
  episode?: EpisodeData;
  components?: Record<ComponentType, EditorialComponentConfig>;
  customComponents?: CustomComponentRegistry;
  draftComponents?: Record<ComponentType, EditorialComponentConfig>;
  draftCustomComponents?: CustomComponentRegistry;
  publicationHistory?: PublicationHistory;
  countdown?: CountdownState;
  _revision?: number;
  _epoch?: string;
  _episodeSync?: {
    diverged: boolean;
    pendingEpisodeId?: string;
    stationRevision?: number;
    reason?: string;
    error?: string;
    recoveredOnStartup?: boolean;
  };
  _persistence?: {
    schemaVersion?: number;
    epoch?: string;
    revision?: number;
    transactionId?: string;
    liveStateStatus?: 'UNKNOWN' | 'OBS_CONFIRMED';
    visibilityState?: 'OBS_VISIBILITY_CONFIRMED' | 'OBS_VISIBILITY_UNKNOWN';
  };
}

export class RevisionConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision?: number;
  readonly expectedRevision?: number;
  readonly epoch?: string;

  constructor(message: string, details?: { currentRevision?: number; expectedRevision?: number; epoch?: string }) {
    super(message);
    this.name = 'RevisionConflictError';
    this.currentRevision = details?.currentRevision;
    this.expectedRevision = details?.expectedRevision;
    this.epoch = details?.epoch;
  }
}

export class EpisodeConflictError extends Error {
  readonly code = 'EPISODE_CONFLICT';
  readonly conflictType?: string;
  readonly conflicts: EpisodeFieldConflict[];
  readonly currentEpisode?: EpisodeData;
  readonly currentRevision?: number;
  readonly epoch?: string;

  constructor(
    message: string,
    details?: {
      conflictType?: string;
      conflicts?: EpisodeFieldConflict[];
      currentEpisode?: EpisodeData;
      currentRevision?: number;
      epoch?: string;
    },
  ) {
    super(message);
    this.name = 'EpisodeConflictError';
    this.conflictType = details?.conflictType;
    this.conflicts = details?.conflicts ?? [];
    this.currentEpisode = details?.currentEpisode;
    this.currentRevision = details?.currentRevision;
    this.epoch = details?.epoch;
  }
}

export class PartialPersistenceError extends Error {
  readonly code = 'PARTIAL_PERSISTENCE';
  readonly stationSaved: boolean;
  readonly librarySaved: boolean;
  readonly revision?: number;
  readonly epoch?: string;
  readonly episode?: EpisodeData;

  constructor(
    message: string,
    details?: {
      stationSaved?: boolean;
      librarySaved?: boolean;
      revision?: number;
      epoch?: string;
      episode?: EpisodeData;
    },
  ) {
    super(message);
    this.name = 'PartialPersistenceError';
    this.stationSaved = Boolean(details?.stationSaved);
    this.librarySaved = Boolean(details?.librarySaved);
    this.revision = details?.revision;
    this.epoch = details?.epoch;
    this.episode = details?.episode;
  }
}

export class EpisodeNotFoundError extends Error {
  readonly code = 'EPISODE_NOT_FOUND';
  readonly episodeId?: string;
  readonly currentRevision?: number;
  readonly epoch?: string;

  constructor(
    message: string,
    details?: { episodeId?: string; currentRevision?: number; epoch?: string },
  ) {
    super(message);
    this.name = 'EpisodeNotFoundError';
    this.episodeId = details?.episodeId;
    this.currentRevision = details?.currentRevision;
    this.epoch = details?.epoch;
  }
}

export interface EpisodeSaveOptions {
  baseEpisode?: EpisodeData;
  changedFields?: readonly EpisodeFieldKey[] | readonly string[];
  switchActiveEpisode?: boolean;
  expectedRevision?: number;
  expectedEpoch?: string;
  clientMutationId?: string;
}

export interface EpisodeSaveResult {
  ok: true;
  episode: EpisodeData;
  library?: LibraryCatalog;
  revision?: number;
  epoch?: string;
  librarySynced: boolean;
  reconciledAfterLostResponse?: boolean;
  idempotentReplay?: boolean;
}

export interface ObsVisibilityReportPayload {
  visibilityState: 'OBS_VISIBILITY_CONFIRMED' | 'OBS_VISIBILITY_UNKNOWN';
  obsConnected: boolean;
  clientSessionId?: string;
  clientSessionStartedAt?: number;
  connectionGeneration: number;
  sequence?: number;
  reason?: string;
  programScene?: string | null;
  verifiedSourceCount?: number | null;
  reconciled?: boolean;
}

export interface ObsVisibilityReportResult {
  ok: boolean;
  httpStatus: number;
  code?: string;
  error?: string;
  superseded?: boolean;
  attempts: number;
  state?: Record<string, unknown>;
}

/**
 * Single local origin is served on 127.0.0.1:3000; OBS Browser Sources receive updates
 * from the independent Graphics Engine, not from isolated localStorage partitions.
 */
export class SharedStation {
  /** Serialize writes: a slow old PATCH must never overwrite a newer edit. */
  private static writeQueue: Promise<unknown> = Promise.resolve();
  private static visibilityQueue: Promise<unknown> = Promise.resolve();
  private static latestVisibilityTicket = 0;
  private static lastRevision: number | null = null;
  private static lastEpoch: string | null = null;
  private static hasUnreconciledConflict = false;
  private static lastEpisodeSync: SharedStationState['_episodeSync'] = { diverged: false };

  static getRevision(): number | null {
    return this.lastRevision;
  }

  static getEpoch(): string | null {
    return this.lastEpoch;
  }

  static hasConflict(): boolean {
    return this.hasUnreconciledConflict;
  }

  static getEpisodeSyncStatus(): SharedStationState['_episodeSync'] {
    return this.lastEpisodeSync;
  }

  static resetRevision(): void {
    this.lastRevision = null;
    this.lastEpoch = null;
    this.hasUnreconciledConflict = false;
    this.lastEpisodeSync = { diverged: false };
  }

  static async read(): Promise<SharedStationState | null> {
    const response = await fetch('/api/station/state', { cache: 'no-store' });
    if (!response.ok) {
      const errBody = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      throw new Error(typeof errBody?.error === 'string' ? errBody.error : 'Servicio compartido no disponible');
    }
    const payload = await response.json();
    const rev =
      typeof payload?.revision === 'number'
        ? payload.revision
        : typeof payload?.state?._persistence?.revision === 'number'
          ? payload.state._persistence.revision
          : null;
    const epoch =
      typeof payload?.epoch === 'string'
        ? payload.epoch
        : typeof payload?.state?._persistence?.epoch === 'string'
          ? payload.state._persistence.epoch
          : null;
    if (rev !== null) this.lastRevision = rev;
    if (epoch !== null) this.lastEpoch = epoch;
    if (payload?.episodeSync && typeof payload.episodeSync === 'object') {
      this.lastEpisodeSync = payload.episodeSync;
    }
    // Explicit read reconciles client base revision and clears conflict state.
    this.hasUnreconciledConflict = false;
    if (!payload.state) return null;
    return payload.episodeSync ? { ...payload.state, _episodeSync: payload.episodeSync } : payload.state;
  }

  static publish(
    patch: SharedStationState & {
      restoreLibrary?: true | LibraryCatalog;
      syncLibrary?: boolean;
      episodeBase?: EpisodeData;
      episodeChangedFields?: readonly string[];
      clientMutationId?: string;
    },
    options?: { expectedRevision?: number; expectedEpoch?: string },
  ): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      // REV-02-03: Never silently advance lastRevision after a 409 conflict; require explicit read/reconciliation
      // unless caller explicitly supplies a fresh expectedRevision.
      if (this.hasUnreconciledConflict && options?.expectedRevision === undefined) {
        throw new RevisionConflictError(
          'Existe un conflicto de revisión pendiente. Recarga el estado antes de guardar para no sobrescribir cambios.',
          { expectedRevision: this.lastRevision ?? undefined, epoch: this.lastEpoch ?? undefined },
        );
      }
      const expectedRevision = options?.expectedRevision ?? (this.lastRevision !== null ? this.lastRevision : undefined);
      const expectedEpoch = options?.expectedEpoch ?? (this.lastEpoch !== null ? this.lastEpoch : undefined);
      const bodyPayload: Record<string, unknown> = { ...patch };
      if (expectedRevision !== undefined) bodyPayload.expectedRevision = expectedRevision;
      if (expectedEpoch !== undefined) bodyPayload.expectedEpoch = expectedEpoch;
      const response = await fetch('/api/station/state', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', ...(patch.restoreLibrary ? { 'X-STDQ-Restore': '1' } : {}) },
        body: JSON.stringify(bodyPayload),
      });
      const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      if (!response.ok) {
        if (response.status === 409 && data?.code === 'REVISION_CONFLICT') {
          this.hasUnreconciledConflict = true;
          throw new RevisionConflictError(
            typeof data?.error === 'string' ? data.error : 'Conflicto de revisión detectado',
            {
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              expectedRevision: typeof data?.expectedRevision === 'number' ? data.expectedRevision : expectedRevision,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 409 && data?.code === 'EPISODE_CONFLICT') {
          throw new EpisodeConflictError(
            typeof data?.error === 'string' ? data.error : 'Conflicto de edición en el episodio',
            {
              conflictType: typeof data?.conflictType === 'string' ? data.conflictType : undefined,
              conflicts: Array.isArray(data?.conflicts) ? data.conflicts : [],
              currentEpisode: data?.currentEpisode,
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 503 && data?.code === 'PARTIAL_PERSISTENCE') {
          if (typeof data?.revision === 'number') this.lastRevision = data.revision;
          if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
          this.lastEpisodeSync = { diverged: true, pendingEpisodeId: data?.episode?.id, stationRevision: data?.revision, reason: 'library_write_failed' };
          throw new PartialPersistenceError(
            typeof data?.error === 'string' ? data.error : 'Persistencia parcial: estación guardada pero catálogo pendiente.',
            {
              stationSaved: Boolean(data?.stationSaved),
              librarySaved: Boolean(data?.librarySaved),
              revision: typeof data?.revision === 'number' ? data.revision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
              episode: data?.episode,
            },
          );
        }
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `No fue posible sincronizar las gráficas (${response.status})`,
        );
      }
      if (typeof data?.revision === 'number') this.lastRevision = data.revision;
      if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
      if (data?.episodeSync && typeof data.episodeSync === 'object') this.lastEpisodeSync = data.episodeSync;
      this.hasUnreconciledConflict = false;
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  /**
   * Coordinated, observable active-episode persistence (OM-16B.3 / H03.1 + H03.2):
   * - Single serialized request (`syncLibrary: true`) under server writeQueue with crash journal.
   * - Distinguishes pre-write network failure from lost response after commit via read-only mutationId probe
   *   without ever blindly replaying or overwriting a newer update.
   */
  static publishEpisode(episode: EpisodeData, options?: EpisodeSaveOptions): Promise<EpisodeSaveResult> {
    const mutationId = options?.clientMutationId
      ?? (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `epmut-${crypto.randomUUID()}`
        : `epmut-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

    const operation = this.writeQueue.then(async (): Promise<EpisodeSaveResult> => {
      if (this.hasUnreconciledConflict && options?.expectedRevision === undefined) {
        throw new RevisionConflictError(
          'Existe un conflicto de revisión pendiente. Recarga el estado antes de guardar el episodio.',
          { expectedRevision: this.lastRevision ?? undefined, epoch: this.lastEpoch ?? undefined },
        );
      }
      const expectedRevision = options?.expectedRevision ?? (this.lastRevision !== null ? this.lastRevision : undefined);
      const expectedEpoch = options?.expectedEpoch ?? (this.lastEpoch !== null ? this.lastEpoch : undefined);
      const bodyPayload: Record<string, unknown> = {
        episode,
        syncLibrary: true,
        clientMutationId: mutationId,
      };
      if (!options?.switchActiveEpisode && options?.baseEpisode) {
        bodyPayload.episodeBase = options.baseEpisode;
        if (options.changedFields) bodyPayload.episodeChangedFields = [...options.changedFields];
      }
      if (expectedRevision !== undefined) bodyPayload.expectedRevision = expectedRevision;
      if (expectedEpoch !== undefined) bodyPayload.expectedEpoch = expectedEpoch;

      let response: Response;
      try {
        response = await fetch('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(bodyPayload),
        });
      } catch (networkErr) {
        // Ambiguous transport drop: probe read-only BEFORE failing so a lost response after commit
        // is reconciled cleanly without duplicating or overwriting newer changes.
        try {
          const probe = await fetch(`/api/station/state?mutationId=${encodeURIComponent(mutationId)}`, { cache: 'no-store' });
          if (probe.ok) {
            const probeData = await probe.json().catch(() => null);
            const ms = probeData?.mutationStatus;
            if (ms?.committed) {
              if (typeof ms.revision === 'number') this.lastRevision = ms.revision;
              if (typeof ms.epoch === 'string') this.lastEpoch = ms.epoch;
              this.hasUnreconciledConflict = false;
              if (ms.librarySynced) {
                const libRes = await fetch('/api/station/library', { cache: 'no-store' });
                const libJson = libRes.ok ? await libRes.json().catch(() => null) : null;
                this.lastEpisodeSync = { diverged: false };
                return {
                  ok: true,
                  episode: (ms.episode ?? episode) as EpisodeData,
                  library: libJson?.library,
                  revision: typeof ms.revision === 'number' ? ms.revision : undefined,
                  epoch: typeof ms.epoch === 'string' ? ms.epoch : undefined,
                  librarySynced: true,
                  reconciledAfterLostResponse: true,
                };
              }
              this.lastEpisodeSync = {
                diverged: true,
                pendingEpisodeId: ms.episode?.id ?? episode.id,
                stationRevision: typeof ms.revision === 'number' ? ms.revision : undefined,
                reason: 'library_write_failed',
              };
              throw new PartialPersistenceError(
                'La estación confirmó el episodio antes del corte, pero el catálogo quedó pendiente de sincronizar.',
                {
                  stationSaved: true,
                  librarySaved: false,
                  revision: typeof ms.revision === 'number' ? ms.revision : undefined,
                  epoch: typeof ms.epoch === 'string' ? ms.epoch : undefined,
                  episode: ms.episode ?? episode,
                },
              );
            }
          }
        } catch (probeErr) {
          if (probeErr instanceof PartialPersistenceError) throw probeErr;
        }
        throw networkErr instanceof Error ? networkErr : new Error(String(networkErr));
      }

      const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      if (!response.ok) {
        if (response.status === 409 && data?.code === 'REVISION_CONFLICT') {
          this.hasUnreconciledConflict = true;
          throw new RevisionConflictError(
            typeof data?.error === 'string' ? data.error : 'Conflicto de revisión detectado',
            {
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              expectedRevision: typeof data?.expectedRevision === 'number' ? data.expectedRevision : expectedRevision,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 409 && data?.code === 'EPISODE_CONFLICT') {
          throw new EpisodeConflictError(
            typeof data?.error === 'string' ? data.error : 'Conflicto de edición en el episodio',
            {
              conflictType: typeof data?.conflictType === 'string' ? data.conflictType : undefined,
              conflicts: Array.isArray(data?.conflicts) ? data.conflicts : [],
              currentEpisode: data?.currentEpisode,
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 503 && data?.code === 'PARTIAL_PERSISTENCE') {
          if (typeof data?.revision === 'number') this.lastRevision = data.revision;
          if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
          this.lastEpisodeSync = {
            diverged: true,
            pendingEpisodeId: data?.episode?.id ?? episode.id,
            stationRevision: typeof data?.revision === 'number' ? data.revision : undefined,
            reason: 'library_write_failed',
          };
          throw new PartialPersistenceError(
            typeof data?.error === 'string' ? data.error : 'Persistencia parcial: estación guardada pero catálogo pendiente.',
            {
              stationSaved: Boolean(data?.stationSaved),
              librarySaved: Boolean(data?.librarySaved),
              revision: typeof data?.revision === 'number' ? data.revision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
              episode: data?.episode,
            },
          );
        }
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `No fue posible guardar el episodio (${response.status})`,
        );
      }

      if (typeof data?.revision === 'number') this.lastRevision = data.revision;
      if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
      if (data?.episodeSync && typeof data.episodeSync === 'object') this.lastEpisodeSync = data.episodeSync;
      this.hasUnreconciledConflict = false;
      return {
        ok: true,
        episode: (data?.episode ?? episode) as EpisodeData,
        library: data?.library,
        revision: typeof data?.revision === 'number' ? data.revision : undefined,
        epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
        librarySynced: Boolean(data?.librarySynced),
        idempotentReplay: Boolean(data?.idempotentReplay),
      };
    });

    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  /**
   * OM-16B.3-R1 (R1.3): Explicit server-authoritative episode activation by ID.
   * Never sends a stale episode payload from the client list; the server resolves the
   * current catalog version inside `writeQueue` and rejects with EPISODE_NOT_FOUND if deleted.
   */
  static activateEpisode(
    episodeId: string,
    options?: Pick<EpisodeSaveOptions, 'expectedRevision' | 'expectedEpoch' | 'clientMutationId'>,
  ): Promise<EpisodeSaveResult> {
    const mutationId = options?.clientMutationId
      || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? `ep-act-${crypto.randomUUID()}`
        : `ep-act-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

    const operation = this.writeQueue.then(async (): Promise<EpisodeSaveResult> => {
      if (this.hasUnreconciledConflict && options?.expectedRevision === undefined) {
        throw new RevisionConflictError(
          'Existe un conflicto de revisión pendiente. Recarga antes de activar otro episodio.',
          { expectedRevision: this.lastRevision ?? undefined, epoch: this.lastEpoch ?? undefined },
        );
      }

      const expectedRevision = options?.expectedRevision ?? (this.lastRevision !== null ? this.lastRevision : undefined);
      const expectedEpoch = options?.expectedEpoch ?? (this.lastEpoch !== null ? this.lastEpoch : undefined);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (expectedRevision !== undefined) headers['X-Expected-Revision'] = String(expectedRevision);
      if (expectedEpoch !== undefined) headers['X-Expected-Epoch'] = expectedEpoch;

      const bodyPayload: Record<string, unknown> = {
        activateEpisodeId: episodeId,
        syncLibrary: true,
        clientMutationId: mutationId,
      };
      if (expectedRevision !== undefined) bodyPayload.expectedRevision = expectedRevision;
      if (expectedEpoch !== undefined) bodyPayload.expectedEpoch = expectedEpoch;

      let response: Response;
      try {
        response = await fetch('/api/station/state', {
          method: 'PATCH',
          headers,
          body: JSON.stringify(bodyPayload),
        });
      } catch (networkErr) {
        try {
          const probe = await fetch(`/api/station/state?mutationId=${encodeURIComponent(mutationId)}`, { cache: 'no-store' });
          if (probe.ok) {
            const probeJson = await probe.json();
            const ms = probeJson?.mutationStatus;
            if (ms?.committed) {
              if (typeof ms.revision === 'number') this.lastRevision = ms.revision;
              if (typeof ms.epoch === 'string') this.lastEpoch = ms.epoch;
              this.hasUnreconciledConflict = false;
              if (ms.librarySynced) {
                const libRes = await fetch('/api/station/library', { cache: 'no-store' });
                const libJson = libRes.ok ? await libRes.json().catch(() => null) : null;
                this.lastEpisodeSync = { diverged: false };
                return {
                  ok: true,
                  episode: ms.episode as EpisodeData,
                  library: libJson?.library,
                  revision: typeof ms.revision === 'number' ? ms.revision : undefined,
                  epoch: typeof ms.epoch === 'string' ? ms.epoch : undefined,
                  librarySynced: true,
                  reconciledAfterLostResponse: true,
                };
              }
              this.lastEpisodeSync = {
                diverged: true,
                pendingEpisodeId: ms.episode?.id ?? episodeId,
                stationRevision: typeof ms.revision === 'number' ? ms.revision : undefined,
                reason: 'library_write_failed',
              };
              throw new PartialPersistenceError(
                'La estación confirmó la activación antes del corte, pero el catálogo quedó pendiente de sincronizar.',
                {
                  stationSaved: true,
                  librarySaved: false,
                  revision: typeof ms.revision === 'number' ? ms.revision : undefined,
                  epoch: typeof ms.epoch === 'string' ? ms.epoch : undefined,
                  episode: ms.episode,
                },
              );
            }
          }
        } catch (probeErr) {
          if (probeErr instanceof PartialPersistenceError) throw probeErr;
        }
        throw networkErr instanceof Error ? networkErr : new Error(String(networkErr));
      }

      const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      if (!response.ok) {
        if (response.status === 404 && data?.code === 'EPISODE_NOT_FOUND') {
          throw new EpisodeNotFoundError(
            typeof data?.error === 'string' ? data.error : 'El episodio seleccionado ya no existe en Biblioteca.',
            {
              episodeId: typeof data?.episodeId === 'string' ? data.episodeId : episodeId,
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 409 && data?.code === 'REVISION_CONFLICT') {
          this.hasUnreconciledConflict = true;
          throw new RevisionConflictError(
            typeof data?.error === 'string' ? data.error : 'Conflicto de revisión detectado',
            {
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              expectedRevision: typeof data?.expectedRevision === 'number' ? data.expectedRevision : expectedRevision,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 409 && data?.code === 'EPISODE_CONFLICT') {
          throw new EpisodeConflictError(
            typeof data?.error === 'string' ? data.error : 'Conflicto al activar el episodio',
            {
              conflictType: typeof data?.conflictType === 'string' ? data.conflictType : undefined,
              conflicts: Array.isArray(data?.conflicts) ? data.conflicts : [],
              currentEpisode: data?.currentEpisode,
              currentRevision: typeof data?.currentRevision === 'number' ? data.currentRevision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
            },
          );
        }
        if (response.status === 503 && data?.code === 'PARTIAL_PERSISTENCE') {
          if (typeof data?.revision === 'number') this.lastRevision = data.revision;
          if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
          this.lastEpisodeSync = {
            diverged: true,
            pendingEpisodeId: data?.pendingEpisodeId ?? data?.episode?.id ?? episodeId,
            stationRevision: typeof data?.revision === 'number' ? data.revision : undefined,
            reason: 'pending_sync_flush_failed',
          };
          throw new PartialPersistenceError(
            typeof data?.error === 'string' ? data.error : 'Persistencia parcial pendiente: reconcilia el catálogo antes de activar otro episodio.',
            {
              stationSaved: Boolean(data?.stationSaved),
              librarySaved: Boolean(data?.librarySaved),
              revision: typeof data?.revision === 'number' ? data.revision : undefined,
              epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
              episode: data?.episode,
            },
          );
        }
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `No fue posible activar el episodio (${response.status})`,
        );
      }

      if (typeof data?.revision === 'number') this.lastRevision = data.revision;
      if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
      if (data?.episodeSync && typeof data.episodeSync === 'object') this.lastEpisodeSync = data.episodeSync;
      this.hasUnreconciledConflict = false;
      return {
        ok: true,
        episode: data?.episode as EpisodeData,
        library: data?.library,
        revision: typeof data?.revision === 'number' ? data.revision : undefined,
        epoch: typeof data?.epoch === 'string' ? data.epoch : undefined,
        librarySynced: Boolean(data?.librarySynced),
        idempotentReplay: Boolean(data?.idempotentReplay),
      };
    });

    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  static async publicationHistory(): Promise<PublicationHistory> {
    const response = await fetch('/api/station/publications', { cache: 'no-store' });
    if (!response.ok) throw new Error('No se pudo consultar el historial de publicaciones');
    const payload = await response.json();
    if (typeof payload?.revision === 'number') this.lastRevision = payload.revision;
    if (typeof payload?.epoch === 'string') this.lastEpoch = payload.epoch;
    return payload.history ?? {};
  }

  private static mutation(
    action: string,
    id: string,
    version?: number,
    label?: string,
  ): Promise<{ history: PublicationTimeline | null; published?: EditorialComponentConfig; draft?: EditorialComponentConfig }> {
    const operation = this.writeQueue.then(async () => {
      if (this.hasUnreconciledConflict) {
        throw new RevisionConflictError(
          'Existe un conflicto de revisión pendiente. Recarga antes de ejecutar publicaciones.',
          { expectedRevision: this.lastRevision ?? undefined, epoch: this.lastEpoch ?? undefined },
        );
      }
      const response = await fetch('/api/station/publications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action,
          id,
          version,
          label,
          confirm: action === 'publish' ? 'PUBLICAR' : action === 'remove' ? 'ELIMINAR' : undefined,
          ...(this.lastRevision !== null ? { expectedRevision: this.lastRevision } : {}),
          ...(this.lastEpoch !== null ? { expectedEpoch: this.lastEpoch } : {}),
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        if (response.status === 409 && payload?.code === 'REVISION_CONFLICT') {
          this.hasUnreconciledConflict = true;
          throw new RevisionConflictError(payload.error || 'Conflicto de revisión', {
            currentRevision: payload.currentRevision,
            expectedRevision: payload.expectedRevision,
            epoch: payload.epoch,
          });
        }
        throw new Error(payload.error || 'No se pudo actualizar el historial');
      }
      if (typeof payload?.revision === 'number') this.lastRevision = payload.revision;
      if (typeof payload?.epoch === 'string') this.lastEpoch = payload.epoch;
      this.hasUnreconciledConflict = false;
      return payload;
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  static reportObsVisibility(
    update: ObsVisibilityReportPayload,
    options?: { useKeepalive?: boolean; maxAttempts?: number; retryDelaysMs?: number[] },
  ): Promise<ObsVisibilityReportResult> {
    // B01-RC2-001 & B01-RC2-003 (09F):
    // - Never use keepalive:true for normal runtime calls (avoids Chromium's 64 KB keepalive quota).
    // - Serialize through a latest-wins queue so out-of-order responses or stale retries never overwrite newer state.
    // - Bounded retries (default 3) for transient engine errors; abort immediately if superseded or rejected (4xx/409).
    // - Return full structured result (NEVER silently swallow 409 or network errors).
    const ticket = ++this.latestVisibilityTicket;
    const useKeepalive = Boolean(options?.useKeepalive);
    const maxAttempts = Math.max(1, options?.maxAttempts ?? (useKeepalive ? 1 : 3));
    const retryDelays = options?.retryDelaysMs ?? [150, 350];

    const operation = this.visibilityQueue.then(async (): Promise<ObsVisibilityReportResult> => {
      if (ticket < this.latestVisibilityTicket) {
        return { ok: false, httpStatus: 0, code: 'SUPERSEDED', superseded: true, attempts: 0 };
      }

      let lastResult: ObsVisibilityReportResult = {
        ok: false,
        httpStatus: 0,
        code: 'NETWORK_ERROR',
        error: 'Sin respuesta del motor gráfico',
        attempts: 0,
      };

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (ticket < this.latestVisibilityTicket) {
          return { ok: false, httpStatus: 0, code: 'SUPERSEDED', superseded: true, attempts: attempt - 1 };
        }
        try {
          const response = await fetch('/api/station/obs-visibility', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(update),
            ...(useKeepalive ? { keepalive: true } : {}),
          });
          const body = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
          if (response.ok) {
            return {
              ok: true,
              httpStatus: response.status,
              attempts: attempt,
              state: body ?? undefined,
            };
          }
          lastResult = {
            ok: false,
            httpStatus: response.status,
            code: typeof body?.code === 'string' ? body.code : `HTTP_${response.status}`,
            error: typeof body?.error === 'string' ? body.error : `Error HTTP ${response.status}`,
            attempts: attempt,
          };
          // Do NOT retry deterministic 4xx rejections (400/403/409); report explicitly to caller
          if (response.status >= 400 && response.status < 500) {
            return lastResult;
          }
        } catch (err: any) {
          lastResult = {
            ok: false,
            httpStatus: 0,
            code: 'FETCH_ERROR',
            error: err instanceof Error ? err.message : String(err),
            attempts: attempt,
          };
        }

        if (attempt < maxAttempts) {
          const delay = retryDelays[Math.min(attempt - 1, retryDelays.length - 1)] ?? 200;
          await new Promise((r) => setTimeout(r, delay));
        }
      }
      return lastResult;
    });

    this.visibilityQueue = operation.catch(() => undefined);
    return operation;
  }

  static publishGraphic(id: string) {
    return this.mutation('publish', id);
  }

  static manageGraphicRevision(
    id: string,
    action: 'save' | 'restore-draft' | 'rename' | 'remove' | 'pin',
    version?: number,
    label?: string,
  ) {
    return this.mutation(action, id, version, label);
  }

  /**
   * Epoch-aware monotonic SSE watcher (REV-02-03 + 03.6):
   * - Within the same epoch, drops out-of-order stale events (rev < maxRevision).
   * - Across a new epoch (engine restart or backup restore), adopts the new epoch cleanly.
   * - Never clears last known good state on transient disconnect.
   */
  static watch(onUpdate: (state: SharedStationState) => void, onError?: () => void): () => void {
    let currentEpoch: string | null = null;
    let maxRevision = -1;
    const receive = (msg: { data: string; lastEventId: string }) => {
      try {
        const parsed = JSON.parse(msg.data) as SharedStationState;
        const epoch = typeof parsed?._epoch === 'string' ? parsed._epoch : null;
        const rev =
          typeof parsed?._revision === 'number'
            ? parsed._revision
            : msg.lastEventId && /:(\d+)$/.test(msg.lastEventId)
              ? Number(msg.lastEventId.split(':').pop())
              : msg.lastEventId && /^\d+$/.test(msg.lastEventId)
                ? Number(msg.lastEventId)
                : null;
        if (epoch !== null && currentEpoch !== null && epoch !== currentEpoch) {
          // New server/restore epoch: reset watermark cleanly without stalling behind old revision numbers.
          currentEpoch = epoch;
          maxRevision = rev ?? -1;
        } else {
          if (epoch !== null && currentEpoch === null) currentEpoch = epoch;
          if (rev !== null) {
            if (rev < maxRevision) return;
            maxRevision = rev;
          }
        }
        onUpdate(parsed);
      } catch {
        /* invalid event */
      }
    };
    // OBS Browser pages share Chromium's HTTP/1.1 connection pool. Queue an
    // exclusive lock per origin so only one page owns the EventSource.
    const topic = 'stdq.overlay.station.v1';
    let stopped = false;
    let channel: BroadcastChannel | undefined;
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = new AbortController();
    const poll = async () => {
      // Restricted browser contexts must not allocate one permanent socket per page.
      if (stopped) return;
      try {
        const state = await SharedStation.read();
        if (state && !stopped) onUpdate(state);
      } catch {
        if (!stopped) onError?.();
      }
      if (!stopped) timer = setTimeout(poll, 1000);
    };
    const fallback = () => {
      channel?.close();
      if (!stopped) timer = setTimeout(poll, 1000);
    };
    try {
      if (!navigator.locks || typeof BroadcastChannel === 'undefined') {
        fallback();
      } else {
        const relay = new BroadcastChannel(topic);
        channel = relay;
        relay.onmessage = ({ data }) => {
          if (!stopped && typeof data?.data === 'string' && typeof data?.lastEventId === 'string') {
            receive(data);
          }
        };
        void navigator.locks.request(topic, { signal: cancel.signal }, async () => {
          if (stopped) return;
          const stream = new EventSource('/api/station/events');
          try {
            stream.addEventListener('update', (event: MessageEvent) => {
              if (stopped) return;
              const packet = { data: event.data, lastEventId: event.lastEventId };
              relay.postMessage(packet);
              receive(packet);
            });
            stream.onerror = () => { if (!stopped) onError?.(); };
            await new Promise<void>(resolve => { release = resolve; });
          } finally {
            stream.close();
          }
        }).catch(fallback);
      }
    } catch {
      fallback();
    }
    return () => {
      stopped = true;
      cancel.abort();
      release?.();
      channel?.close();
      clearTimeout(timer);
    };
  }
}
