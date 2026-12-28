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

  static publish(patch: SharedStationState & { restoreLibrary?: true | import('../types').LibraryCatalog }, options?: { expectedRevision?: number; expectedEpoch?: string }): Promise<void> {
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
