/**
 * OBS MASTER V10 — OM-16A.2 Deterministic PRNG & Statistical Summary Helpers.
 * Pure Node built-ins; no external dependencies.
 */

export const DEFAULT_SEED = 160421;

export function createSeededRng(seed = DEFAULT_SEED) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededUuid(rng, prefix = '') {
  const hex = '0123456789abcdef';
  const bytes = Array.from({ length: 16 }, () => Math.floor(rng() * 256));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = bytes.map((b) => hex[b >> 4] + hex[b & 0x0f]).join('');
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  return prefix ? `${prefix}${uuid}` : uuid;
}

export function seededCustomGraphicId(rng) {
  const hex = '0123456789abcdef';
  let out = 'gfx-';
  for (let i = 0; i < 24; i += 1) {
    out += hex[Math.floor(rng() * 16)];
  }
  return out;
}

function round(value, decimals = 3) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const p = 10 ** decimals;
  return Math.round(value * p) / p;
}

export function quantile(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  if (sorted[base + 1] !== undefined) {
    return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
  }
  return sorted[base];
}

/**
 * Computes transparent summary statistics.
 * Never fabricates tail quantiles (p95 / p99) when sample count is insufficient:
 * - p95 requires n >= 20
 * - p99 requires n >= 100
 */
export function summarizeSamples(values, options = {}) {
  const unit = options.unit ?? 'ms';
  const decimals = options.decimals ?? 3;
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const n = clean.length;
  if (n === 0) {
    return {
      unit,
      sampleCount: 0,
      median: null,
      iqr: null,
      min: null,
      max: null,
      mean: null,
      stddev: null,
      p95: null,
      p99: null,
      p95Note: 'N/D (sin muestras)',
      p99Note: 'N/D (sin muestras)',
    };
  }
  const sorted = [...clean].sort((a, b) => a - b);
  const mean = clean.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? clean.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1) : 0;
  const q25 = quantile(sorted, 0.25);
  const q50 = quantile(sorted, 0.5);
  const q75 = quantile(sorted, 0.75);
  const p95 = n >= 20 ? round(quantile(sorted, 0.95), decimals) : null;
  const p99 = n >= 100 ? round(quantile(sorted, 0.99), decimals) : null;
  return {
    unit,
    sampleCount: n,
    median: round(q50, decimals),
    iqr: round(q75 - q25, decimals),
    min: round(sorted[0], decimals),
    max: round(sorted[n - 1], decimals),
    mean: round(mean, decimals),
    stddev: round(Math.sqrt(variance), decimals),
    p95,
    p99,
    ...(p95 === null ? { p95Note: `N/D (n=${n} < 20)` } : {}),
    ...(p99 === null ? { p99Note: `N/D (n=${n} < 100)` } : {}),
  };
}
