/**
 * OBS MASTER V5.0 — Real Bitrate Derivation Engine (Checkpoint 05.5).
 *
 * Permanently resolves the historical `outputKbitsPerSec` defect in OBS WebSocket v5.
 * Derives observed OBS output bitrate strictly from consecutive same-session GetStreamStatus samples:
 *
 *   deltaBytes = current.outputBytes - previous.outputBytes
 *   deltaDurationMs = current.outputDurationMs - previous.outputDurationMs
 *   bitrateKbps = (deltaBytes * 8) / deltaDurationMs
 *
 * Dimensional proof:
 *   (bytes * 8 bits/byte) / (ms * 1e-3 s/ms) / 1000 bits/kbit = (bytes * 8) / ms  [kbps]
 *
 * Caveat: reflects bytes accounted by OBS output thread, NOT independent YouTube ingest confirmation.
 */

import type { MetricQuality } from './telemetryContract.ts';

export interface StreamByteSampleInput {
  sessionId: string;
  connectionGeneration: number;
  outputActive: boolean;
  outputReconnecting: boolean;
  outputBytes: number | null;
  outputDurationMs: number | null;
  sampledAtMonotonicMs: number;
}

export interface BitrateSnapshot {
  instantKbps: number | null;
  rolling5sKbps: number | null;
  rolling15sKbps: number | null;
  rolling30sKbps: number | null;
  quality: MetricQuality;
  sampleAgeMs: number;
  reason?: string;
  lastSampleMonotonicMs: number | null;
}

interface IntervalRecord {
  endMonoMs: number;
  deltaBytes: number;
  deltaDurationMs: number;
  kbps: number;
}

const MAX_PLAUSIBLE_KBPS = 500_000; // 500 Mbps ceiling to reject corrupted counter jumps
const MAX_GAP_MS = 60_000;          // Treat >60s pause (e.g. OS suspend) as discontinuity
const WINDOW_RETENTION_MS = 35_000; // Keep slightly over 30s for 5s/15s/30s rolling averages

export class RealBitrateEngine {
  private lastSample: StreamByteSampleInput | null = null;
  private intervals: IntervalRecord[] = [];
  private current: BitrateSnapshot = {
    instantKbps: null,
    rolling5sKbps: null,
    rolling15sKbps: null,
    rolling30sKbps: null,
    quality: 'UNKNOWN',
    sampleAgeMs: 0,
    reason: 'Sin muestras de transmisión',
    lastSampleMonotonicMs: null,
  };

  public reset(reason = 'Sesión reiniciada'): BitrateSnapshot {
    this.lastSample = null;
    this.intervals = [];
    this.current = {
      instantKbps: null,
      rolling5sKbps: null,
      rolling15sKbps: null,
      rolling30sKbps: null,
      quality: 'UNKNOWN',
      sampleAgeMs: 0,
      reason,
      lastSampleMonotonicMs: null,
    };
    return this.getSnapshot();
  }

  public ingest(sample: StreamByteSampleInput): BitrateSnapshot {
    const mono = sample.sampledAtMonotonicMs;

    // Inactive stream -> clear derivation baseline; never claim 0 kbps as active bitrate
    if (!sample.outputActive) {
      this.lastSample = null;
      this.intervals = [];
      this.current = {
        instantKbps: null,
        rolling5sKbps: null,
        rolling15sKbps: null,
        rolling30sKbps: null,
        quality: 'UNKNOWN',
        sampleAgeMs: 0,
        reason: 'Transmisión inactiva (OFF AIR)',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    if (sample.outputReconnecting) {
      this.lastSample = null;
      this.intervals = [];
      this.current = {
        instantKbps: null,
        rolling5sKbps: null,
        rolling15sKbps: null,
        rolling30sKbps: null,
        quality: 'WARMING_UP',
        sampleAgeMs: 0,
        reason: 'OBS reconectando salida de transmisión',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    if (
      typeof sample.outputBytes !== 'number' || !Number.isFinite(sample.outputBytes) || sample.outputBytes < 0
      || typeof sample.outputDurationMs !== 'number' || !Number.isFinite(sample.outputDurationMs) || sample.outputDurationMs < 0
    ) {
      this.current = {
        ...this.current,
        instantKbps: null,
        quality: 'UNKNOWN',
        reason: 'Contadores de salida OBS ausentes o inválidos',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    // First sample or session/generation boundary -> warm up, NEVER diff across sessions!
    if (
      !this.lastSample
      || this.lastSample.sessionId !== sample.sessionId
      || this.lastSample.connectionGeneration !== sample.connectionGeneration
    ) {
      this.lastSample = { ...sample };
      this.intervals = [];
      this.current = {
        instantKbps: null,
        rolling5sKbps: null,
        rolling15sKbps: null,
        rolling30sKbps: null,
        quality: 'WARMING_UP',
        sampleAgeMs: 0,
        reason: 'Esperando segunda muestra válida en esta sesión',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    // Reject out-of-order monotonic timestamps (e.g. late response arriving after newer sample)
    const wallMonoDelta = mono - this.lastSample.sampledAtMonotonicMs;
    if (wallMonoDelta < 0) {
      return this.getSnapshot(this.lastSample.sampledAtMonotonicMs);
    }

    // System suspend / huge collection gap -> reset baseline
    if (wallMonoDelta > MAX_GAP_MS) {
      this.lastSample = { ...sample };
      this.intervals = [];
      this.current = {
        instantKbps: null,
        rolling5sKbps: null,
        rolling15sKbps: null,
        rolling30sKbps: null,
        quality: 'WARMING_UP',
        sampleAgeMs: 0,
        reason: 'Discontinuidad prolongada (>60s); reiniciando ventana de bitrate',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    const deltaBytes = sample.outputBytes - (this.lastSample.outputBytes ?? 0);
    const deltaDurationMs = sample.outputDurationMs - (this.lastSample.outputDurationMs ?? 0);

    // Duplicate sample (zero duration advance) -> keep previous state cleanly without divide-by-zero
    if (deltaDurationMs === 0) {
      return this.getSnapshot(mono);
    }

    // Counter reset or negative interval (OBS restarted stream or out-of-order duration) -> reset baseline cleanly
    if (deltaBytes < 0 || deltaDurationMs < 0) {
      this.lastSample = { ...sample };
      this.intervals = [];
      this.current = {
        instantKbps: null,
        rolling5sKbps: null,
        rolling15sKbps: null,
        rolling30sKbps: null,
        quality: 'WARMING_UP',
        sampleAgeMs: 0,
        reason: 'Reinicio de contadores OBS detectado; reiniciando cálculo de bitrate',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    const rawKbps = (deltaBytes * 8) / deltaDurationMs;
    if (!Number.isFinite(rawKbps) || rawKbps < 0 || rawKbps > MAX_PLAUSIBLE_KBPS) {
      this.lastSample = { ...sample };
      this.current = {
        ...this.current,
        instantKbps: null,
        quality: 'ERROR',
        reason: 'Bitrate derivado fuera de rango plausible',
        lastSampleMonotonicMs: mono,
      };
      return this.getSnapshot(mono);
    }

    const instantKbps = Number(rawKbps.toFixed(1));
    this.lastSample = { ...sample };
    this.intervals.push({
      endMonoMs: mono,
      deltaBytes,
      deltaDurationMs,
      kbps: instantKbps,
    });

    // Evict records older than retention window
    const cutoff = mono - WINDOW_RETENTION_MS;
    while (this.intervals.length > 0 && this.intervals[0].endMonoMs < cutoff) {
      this.intervals.shift();
    }

    this.current = {
      instantKbps,
      rolling5sKbps: this.computeWindowAverage(mono, 5_000),
      rolling15sKbps: this.computeWindowAverage(mono, 15_000),
      rolling30sKbps: this.computeWindowAverage(mono, 30_000),
      quality: 'VALID',
      sampleAgeMs: 0,
      lastSampleMonotonicMs: mono,
    };

    return this.getSnapshot(mono);
  }

  private computeWindowAverage(nowMonoMs: number, windowMs: number): number | null {
    const start = nowMonoMs - windowMs;
    let totalBytes = 0;
    let totalDurationMs = 0;
    for (const rec of this.intervals) {
      if (rec.endMonoMs >= start) {
        totalBytes += rec.deltaBytes;
        totalDurationMs += rec.deltaDurationMs;
      }
    }
    if (totalDurationMs <= 0) return null;
    return Number(((totalBytes * 8) / totalDurationMs).toFixed(1));
  }

  public getSnapshot(nowMonoMs?: number, staleThresholdMs = 6000): BitrateSnapshot {
    if (this.current.lastSampleMonotonicMs === null || nowMonoMs === undefined) {
      return { ...this.current };
    }
    const age = Math.max(0, Math.round(nowMonoMs - this.current.lastSampleMonotonicMs));
    if (this.current.quality === 'VALID' && age > staleThresholdMs) {
      return {
        ...this.current,
        quality: 'STALE',
        sampleAgeMs: age,
        reason: 'Muestra de bitrate vencida',
      };
    }
    return {
      ...this.current,
      sampleAgeMs: age,
    };
  }
}
