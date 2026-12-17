/**
 * OBS MASTER V5.0 — Typed Telemetry Data Contract (Checkpoint 05.2).
 *
 * Core principles:
 * - Never confuse confirmed zero (0 with quality='VALID') with UNKNOWN, WARMING_UP, STALE, UNSUPPORTED, or ERROR.
 * - Use monotonic timestamps (`performance.now()`) for all intervals and freshness math.
 * - Use wall-clock timestamps (`Date.now()` / ISO-8601) strictly for operator-facing logs & exports.
 */

export type MetricQuality =
  | 'VALID'
  | 'WARMING_UP'
  | 'STALE'
  | 'UNKNOWN'
  | 'UNSUPPORTED'
  | 'ERROR';

export interface TelemetrySample<T = number> {
  metricId: string;
  source: string;
  value: T | null;
  unit: string;
  quality: MetricQuality;
  /** Monotonic clock in ms (immune to NTP / wall-clock jumps) */
  sampledAtMonotonicMs: number;
  /** Wall-clock epoch ms for operator display/export */
  receivedAtWallMs: number;
  /** Age of sample in ms when evaluated */
  freshnessMs: number;
  sessionId: string;
  detail?: string;
}

export function nowMonotonicMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function createSample<T>(params: {
  metricId: string;
  source: string;
  value: T | null;
  unit: string;
  quality: MetricQuality;
  sessionId: string;
  sampledAtMonotonicMs?: number;
  receivedAtWallMs?: number;
  detail?: string;
}): TelemetrySample<T> {
  const mono = params.sampledAtMonotonicMs ?? nowMonotonicMs();
  const wall = params.receivedAtWallMs ?? Date.now();
  return {
    metricId: params.metricId,
    source: params.source,
    value: params.quality === 'VALID' ? params.value : null,
    unit: params.unit,
    quality: params.quality,
    sampledAtMonotonicMs: mono,
    receivedAtWallMs: wall,
    freshnessMs: 0,
    sessionId: params.sessionId,
    ...(params.detail ? { detail: params.detail } : {}),
  };
}

/**
 * Evaluates current sample freshness using monotonic time only (immune to system wall-clock jumps).
 */
export function evaluateSampleFreshness<T>(
  sample: TelemetrySample<T>,
  maxAgeMs: number,
  currentMonotonicMs: number = nowMonotonicMs(),
): TelemetrySample<T> {
  const ageMs = currentMonotonicMs - sample.sampledAtMonotonicMs;
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return {
      ...sample,
      freshnessMs: 0,
      quality: sample.quality === 'VALID' ? 'UNKNOWN' : sample.quality,
      value: null,
      detail: 'Discontinuidad de reloj detectada',
    };
  }
  if (sample.quality === 'VALID' && ageMs > maxAgeMs) {
    return {
      ...sample,
      freshnessMs: Math.round(ageMs),
      quality: 'STALE',
    };
  }
  return {
    ...sample,
    freshnessMs: Math.round(ageMs),
  };
}

export function formatSampleValue(sample: TelemetrySample<number> | null | undefined, decimals = 1): string {
  if (!sample) return 'UNKNOWN';
  if (sample.quality === 'VALID' && typeof sample.value === 'number' && Number.isFinite(sample.value)) {
    const formatted = decimals === 0 ? Math.round(sample.value).toLocaleString() : sample.value.toFixed(decimals);
    return sample.unit ? `${formatted} ${sample.unit}` : formatted;
  }
  if (sample.quality === 'WARMING_UP') return 'WARMING_UP';
  if (sample.quality === 'STALE') return 'STALE';
  if (sample.quality === 'UNSUPPORTED') return 'UNSUPPORTED';
  if (sample.quality === 'ERROR') return 'ERROR';
  return 'UNKNOWN';
}
