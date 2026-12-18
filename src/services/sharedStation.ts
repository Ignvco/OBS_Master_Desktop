import type { EpisodeData, EditorialComponentConfig, ComponentType, CountdownState, CustomComponentRegistry } from '../types';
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

/**
 * Single local origin is served on 127.0.0.1:3000; OBS Browser Sources receive updates
 * from the independent Graphics Engine, not from isolated localStorage partitions.
 */
export class SharedStation {
  /** Serialize writes: a slow old PATCH must never overwrite a newer edit. */
  private static writeQueue: Promise<unknown> = Promise.resolve();
  private static lastRevision: number | null = null;
  private static lastEpoch: string | null = null;
  private static hasUnreconciledConflict = false;

  static getRevision(): number | null {
    return this.lastRevision;
  }

  static getEpoch(): string | null {
    return this.lastEpoch;
  }

  static hasConflict(): boolean {
    return this.hasUnreconciledConflict;
  }

  static resetRevision(): void {
    this.lastRevision = null;
    this.lastEpoch = null;
    this.hasUnreconciledConflict = false;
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
    // Explicit read reconciles client base revision and clears conflict state.
    this.hasUnreconciledConflict = false;
    return payload.state ?? null;
  }

  static publish(patch: SharedStationState, options?: { expectedRevision?: number; expectedEpoch?: string }): Promise<void> {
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
        headers: { 'Content-Type': 'application/json' },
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
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `No fue posible sincronizar las gráficas (${response.status})`,
        );
      }
      if (typeof data?.revision === 'number') this.lastRevision = data.revision;
      if (typeof data?.epoch === 'string') this.lastEpoch = data.epoch;
      this.hasUnreconciledConflict = false;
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

  static async reportObsVisibility(update: {
    visibilityState: 'OBS_VISIBILITY_CONFIRMED' | 'OBS_VISIBILITY_UNKNOWN';
    obsConnected: boolean;
    connectionGeneration: number;
    reason?: string;
    programScene?: string | null;
    verifiedSourceCount?: number | null;
    reconciled?: boolean;
  }): Promise<void> {
    // B01-GRD-001: Dedicated operational visibility endpoint; NEVER mutates published content or lastRevision.
    const response = await fetch('/api/station/obs-visibility', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
      keepalive: true,
    });
    if (!response.ok && response.status !== 409) {
      throw new Error(`No se pudo actualizar estado de visibilidad OBS (${response.status})`);
    }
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
    const stream = new EventSource('/api/station/events');
    let currentEpoch: string | null = null;
    let maxRevision = -1;
    stream.addEventListener('update', event => {
      try {
        const msg = event as MessageEvent;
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
    });
    stream.onerror = () => onError?.();
    return () => stream.close();
  }
}
