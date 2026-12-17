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
  _persistence?: {
    schemaVersion?: number;
    revision?: number;
    transactionId?: string;
    liveStateStatus?: 'UNKNOWN' | 'OBS_CONFIRMED';
  };
}

/**
 * Single local origin is served on 127.0.0.1:3000; OBS Browser Sources receive updates
 * from the same server, not from isolated localStorage partitions.
 */
export class SharedStation {
  /** Serialize writes: a slow old PATCH must never overwrite a newer edit. */
  private static writeQueue: Promise<unknown> = Promise.resolve();
  private static lastRevision: number | null = null;

  static getRevision(): number | null {
    return this.lastRevision;
  }

  static resetRevision(): void {
    this.lastRevision = null;
  }

  static async read(): Promise<SharedStationState | null> {
    const response = await fetch('/api/station/state', { cache: 'no-store' });
    if (!response.ok) {
      const errBody = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      throw new Error(typeof errBody?.error === 'string' ? errBody.error : 'Servicio compartido no disponible');
    }
    const payload = await response.json();
    const rev = typeof payload?.revision === 'number'
      ? payload.revision
      : typeof payload?.state?._persistence?.revision === 'number'
        ? payload.state._persistence.revision
        : null;
    if (rev !== null) this.lastRevision = rev;
    return payload.state ?? null;
  }

  static publish(patch: SharedStationState, options?: { expectedRevision?: number }): Promise<void> {
    const operation = this.writeQueue.then(async () => {
      const expectedRevision = options?.expectedRevision ?? (this.lastRevision !== null ? this.lastRevision : undefined);
      const bodyPayload = expectedRevision !== undefined ? { ...patch, expectedRevision } : patch;
      const response = await fetch('/api/station/state', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      const data = typeof response.json === 'function' ? await response.json().catch(() => null) : null;
      if (!response.ok) {
        if (typeof data?.currentRevision === 'number') {
          this.lastRevision = data.currentRevision;
        }
        throw new Error(
          typeof data?.error === 'string'
            ? data.error
            : `No fue posible sincronizar las gráficas (${response.status})`,
        );
      }
      if (typeof data?.revision === 'number') {
        this.lastRevision = data.revision;
      }
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }

  static async publicationHistory(): Promise<PublicationHistory> {
    const response = await fetch('/api/station/publications', { cache: 'no-store' });
    if (!response.ok) throw new Error('No se pudo consultar el historial de publicaciones');
    const payload = await response.json();
    if (typeof payload?.revision === 'number') this.lastRevision = payload.revision;
    return payload.history ?? {};
  }

  private static mutation(
    action: string,
    id: string,
    version?: number,
    label?: string,
  ): Promise<{ history: PublicationTimeline | null; published?: EditorialComponentConfig; draft?: EditorialComponentConfig }> {
    const operation = this.writeQueue.then(async () => {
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
        }),
      });
      const payload = await response.json();
      if (!response.ok) {
        if (typeof payload?.currentRevision === 'number') this.lastRevision = payload.currentRevision;
        throw new Error(payload.error || 'No se pudo actualizar el historial');
      }
      if (typeof payload?.revision === 'number') this.lastRevision = payload.revision;
      return payload;
    });
    this.writeQueue = operation.catch(() => undefined);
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

  static watch(onUpdate: (state: SharedStationState) => void, onError?: () => void): () => void {
    const stream = new EventSource('/api/station/events');
    let maxRevision = -1;
    stream.addEventListener('update', event => {
      try {
        const msg = event as MessageEvent;
        const parsed = JSON.parse(msg.data) as SharedStationState;
        const rev = typeof parsed?._revision === 'number'
          ? parsed._revision
          : msg.lastEventId && /^\d+$/.test(msg.lastEventId)
            ? Number(msg.lastEventId)
            : null;
        if (rev !== null) {
          if (rev < maxRevision) return;
          maxRevision = rev;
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
