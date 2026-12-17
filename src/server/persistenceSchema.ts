/**
 * OBS MASTER V5.0 — Schema Versioning, Integrity Checksums, Validation & State Isolation (Fase 02 + 03).
 * Backward-compatible with V4.2 RC1 documents while enforcing structural integrity,
 * revision + epoch tracking, and strict PUBLISHED_CONTENT / OBS_VISIBILITY_CONFIRMED / OBS_VISIBILITY_UNKNOWN separation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { PersistenceError } from './atomicStorage.ts';

export const STATION_SCHEMA_VERSION = 2;

export type LiveStateStatus = 'UNKNOWN' | 'OBS_CONFIRMED';
export type ObsVisibilityState = 'OBS_VISIBILITY_CONFIRMED' | 'OBS_VISIBILITY_UNKNOWN';

export interface PersistenceMetadata {
  schemaVersion: number;
  epoch: string;
  revision: number;
  transactionId: string;
  createdAt: string;
  updatedAt: string;
  checksum: string;
  liveStateStatus: LiveStateStatus;
  visibilityState: ObsVisibilityState;
}

export type StationDocument = Record<string, unknown> & {
  _persistence?: PersistenceMetadata;
};

const SECRET_KEYS = new Set([
  'obsPassword',
  'password',
  'token',
  'secret',
  'apiKey',
  'streamKey',
  'authorization',
  'controlToken',
]);

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableSortValue);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = stableSortValue(v);
    }
    return out;
  }
  return value;
}

export function payloadWithoutMeta(doc: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(doc)) {
    if (k === '_persistence') continue;
    copy[k] = v;
  }
  return copy;
}

export function computePayloadChecksum(doc: Record<string, unknown>): string {
  const canonical = JSON.stringify(stableSortValue(payloadWithoutMeta(doc)));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Validates that a standard graphic record is not an empty or structurally broken object (fixes A00-14).
 */
export function isValidGraphicRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const g = value as Record<string, unknown>;
  if (!g.content || typeof g.content !== 'object' || Array.isArray(g.content)) return false;
  if ('type' in g && typeof g.type !== 'string') return false;
  if ('id' in g && typeof g.id !== 'string') return false;
  if ('visibleInOBS' in g && typeof g.visibleInOBS !== 'boolean') return false;
  if ('geometry' in g && (!g.geometry || typeof g.geometry !== 'object' || Array.isArray(g.geometry))) return false;
  return true;
}

/**
 * REV-02-04: Never replay historical on-air flags (visibleInOBS: true) as if OBS confirmed them
 * after a restart, crash, or backup restore, AND explicitly tag published graphics with
 * obsVisibilityState = 'OBS_VISIBILITY_UNKNOWN' so UNKNOWN is never conflated with confirmed off-air.
 * Preserves all PUBLISHED_CONTENT and draft designs intact.
 */
export function neutralizeLiveBroadcastFlags<T extends Record<string, unknown>>(doc: T): T {
  const next = structuredClone(doc) as Record<string, unknown>;
  for (const key of ['components', 'customComponents']) {
    const registry = next[key];
    if (registry && typeof registry === 'object' && !Array.isArray(registry)) {
      for (const graphic of Object.values(registry as Record<string, unknown>)) {
        if (graphic && typeof graphic === 'object' && !Array.isArray(graphic)) {
          const rec = graphic as Record<string, unknown>;
          rec.visibleInOBS = false;
          rec.obsVisibilityState = 'OBS_VISIBILITY_UNKNOWN';
        }
      }
    }
  }
  if (next._persistence && typeof next._persistence === 'object') {
    const meta = next._persistence as PersistenceMetadata;
    meta.liveStateStatus = 'UNKNOWN';
    meta.visibilityState = 'OBS_VISIBILITY_UNKNOWN';
  }
  return next as T;
}

export function markVisibilityConfirmed<T extends Record<string, unknown>>(doc: T): T {
  const next = structuredClone(doc) as Record<string, unknown>;
  for (const key of ['components', 'customComponents']) {
    const registry = next[key];
    if (registry && typeof registry === 'object' && !Array.isArray(registry)) {
      for (const graphic of Object.values(registry as Record<string, unknown>)) {
        if (graphic && typeof graphic === 'object' && !Array.isArray(graphic)) {
          (graphic as Record<string, unknown>).obsVisibilityState = 'OBS_VISIBILITY_CONFIRMED';
        }
      }
    }
  }
  return next as T;
}

export function stampStationDocument(
  payload: Record<string, unknown>,
  previousMeta?: PersistenceMetadata | null,
  options?: { liveStateStatus?: LiveStateStatus; epoch?: string; now?: string; transactionId?: string },
): StationDocument {
  const now = options?.now ?? new Date().toISOString();
  const prevRev =
    typeof previousMeta?.revision === 'number' && Number.isInteger(previousMeta.revision) && previousMeta.revision >= 0
      ? previousMeta.revision
      : 0;
  const clean = payloadWithoutMeta(payload);
  const checksum = computePayloadChecksum(clean);
  const liveStatus: LiveStateStatus = options?.liveStateStatus ?? previousMeta?.liveStateStatus ?? 'UNKNOWN';
  const visibilityState: ObsVisibilityState =
    liveStatus === 'OBS_CONFIRMED' ? 'OBS_VISIBILITY_CONFIRMED' : 'OBS_VISIBILITY_UNKNOWN';
  const epoch = options?.epoch ?? (typeof previousMeta?.epoch === 'string' && previousMeta.epoch ? previousMeta.epoch : randomUUID());
  const meta: PersistenceMetadata = {
    schemaVersion: STATION_SCHEMA_VERSION,
    epoch,
    revision: prevRev + 1,
    transactionId: options?.transactionId ?? randomUUID(),
    createdAt: previousMeta?.createdAt ?? now,
    updatedAt: now,
    checksum,
    liveStateStatus: liveStatus,
    visibilityState,
  };
  return { ...clean, _persistence: meta };
}

export interface MigrationResult {
  document: StationDocument;
  migratedFrom: number | null;
  revision: number;
}

/**
 * Validates and migrates a parsed station.json object.
 * - Rejects non-objects, unknown future schemaVersion (> 2), and checksum mismatches on v2 docs.
 * - Non-destructively upgrades V4.2 RC1 (legacy / v1 without _persistence) in memory.
 */
export function validateAndMigrateStation(raw: unknown, now = new Date().toISOString()): MigrationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PersistenceError('CORRUPT_DATA', 'station.json no contiene un objeto JSON válido.', 500);
  }
  const doc = raw as StationDocument;
  if (doc._persistence !== undefined) {
    const meta = doc._persistence;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw new PersistenceError('CORRUPT_DATA', 'Metadatos _persistence inválidos en station.json.', 500);
    }
    if (!Number.isInteger(meta.schemaVersion) || meta.schemaVersion < 1) {
      throw new PersistenceError('CORRUPT_DATA', 'schemaVersion inválido en station.json.', 500);
    }
    if (meta.schemaVersion > STATION_SCHEMA_VERSION) {
      throw new PersistenceError(
        'SCHEMA_UNSUPPORTED',
        `Versión de esquema no soportada (${meta.schemaVersion}); máximo soportado: ${STATION_SCHEMA_VERSION}.`,
        422,
      );
    }
    if (!Number.isInteger(meta.revision) || meta.revision < 0) {
      throw new PersistenceError('CORRUPT_DATA', 'Número de revisión inválido en station.json.', 500);
    }
    if (typeof meta.checksum === 'string' && /^[a-f0-9]{64}$/.test(meta.checksum)) {
      const actual = computePayloadChecksum(doc);
      if (actual !== meta.checksum) {
        throw new PersistenceError(
          'CORRUPT_DATA',
          'Checksum de integridad inválido en station.json (posible corrupción o alteración).',
          500,
          { expected: meta.checksum, actual },
        );
      }
    }
    // Backfill epoch & visibilityState cleanly for early Fase 02 v2 documents without breaking checksum
    if (!meta.epoch || typeof meta.epoch !== 'string') meta.epoch = randomUUID();
    if (!meta.visibilityState) {
      meta.visibilityState = meta.liveStateStatus === 'OBS_CONFIRMED' ? 'OBS_VISIBILITY_CONFIRMED' : 'OBS_VISIBILITY_UNKNOWN';
    }
    return { document: doc, migratedFrom: null, revision: meta.revision };
  }

  // Legacy V4.2 RC1 (schemaVersion 1 implicit): preserve all fields non-destructively.
  const migrated = stampStationDocument(doc, null, { liveStateStatus: 'UNKNOWN', now });
  return { document: migrated, migratedFrom: 1, revision: migrated._persistence!.revision };
}

export function stripSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map(stripSecrets) as unknown as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEYS.has(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out as T;
  }
  return value;
}
