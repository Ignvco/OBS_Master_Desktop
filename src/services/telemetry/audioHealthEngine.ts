/**
 * OBS MASTER V5.0 — Audio Health Monitor (Checkpoint 05.10).
 *
 * Monitors configured OBS audio inputs (`AUDIO — SONOBUS`, `AUDIO — LEXICON ALPHA`)
 * using official OBS WebSocket v5 requests/events (`GetInputMute`, `GetInputVolume`,
 * `InputMuteStateChanged`, `InputVolumeChanged`, and throttled `InputVolumeMeters`).
 *
 * Honesty & Safety Invariants:
 * - Read-only: NEVER creates sources, changes gain, toggles mute, or switches audio routes.
 * - Distinguishes configured fader gain (`volumeDb`) from real signal level (`peakDb` / `peakMul`).
 * - Explicitly marks SonoBus transport metrics (connection status, jitter, packet drops, receive bitrate)
 *   as `UNSUPPORTED` because SonoBus does not expose a documented local telemetry API.
 * - Throttles high-frequency `InputVolumeMeters` (~50ms OBS cadence) so React/WebSocket cannot saturate.
 */

import type { MetricQuality } from './telemetryContract.ts';

export const MONITORED_AUDIO_SOURCES = [
  'AUDIO — SONOBUS',
  'AUDIO — LEXICON ALPHA',
] as const;

export interface AudioSourceHealth {
  sourceName: string;
  existsInObs: boolean | null;
  muted: boolean | null;
  /** Configured fader gain in dB (from GetInputVolume / InputVolumeChanged) */
  configuredVolumeDb: number | null;
  configuredVolumeMul: number | null;
  /** Measured peak signal level (0..1+ multiplier from InputVolumeMeters, NOT fader setting) */
  signalPeakMul: number | null;
  signalPeakDb: number | null;
  signalActive: boolean | null;
  clippingDetected: boolean;
  prolongedSilenceMs: number;
  prolongedSilenceDetected: boolean;
  quality: MetricQuality;
  lastUpdatedMonoMs: number | null;
}

export interface SonoBusTransportHealth {
  supported: false;
  quality: 'UNSUPPORTED';
  connectionStatus: null;
  receiveBitrateKbps: null;
  packetDrops: null;
  jitterMs: null;
  latencyMs: null;
  bufferStatus: null;
  reason: string;
}

export interface AudioHealthSnapshot {
  sources: AudioSourceHealth[];
  sonobusTransport: SonoBusTransportHealth;
  metersSubscribed: boolean;
  throttledMeterDrops: number;
  note: string;
}

const CLIPPING_THRESHOLD_MUL = 0.98;  // ~ -0.17 dBFS
const SIGNAL_ACTIVE_MUL = 0.002;      // ~ -54 dBFS noise floor
const SILENCE_ALERT_MS = 10_000;      // 10s prolonged silence while unmuted & expecting signal
const DEFAULT_METER_THROTTLE_MS = 200; // Max 5 Hz per input to protect React & event loop

function mulToDb(mul: number): number {
  if (!Number.isFinite(mul) || mul <= 0) return -100;
  return Number((20 * Math.log10(mul)).toFixed(1));
}

export class AudioHealthEngine {
  private readonly sources = new Map<string, AudioSourceHealth>();
  private readonly silenceStartMono = new Map<string, number | null>();
  private readonly lastMeterIngestMono = new Map<string, number>();
  private readonly meterThrottleMs: number;
  private metersSubscribed = false;
  private throttledMeterDrops = 0;

  constructor(
    monitoredNames: readonly string[] = MONITORED_AUDIO_SOURCES,
    meterThrottleMs = DEFAULT_METER_THROTTLE_MS,
  ) {
    this.meterThrottleMs = meterThrottleMs;
    for (const name of monitoredNames) {
      this.sources.set(name, this.makeEmptySource(name));
      this.silenceStartMono.set(name, null);
    }
  }

  private makeEmptySource(sourceName: string): AudioSourceHealth {
    return {
      sourceName,
      existsInObs: null,
      muted: null,
      configuredVolumeDb: null,
      configuredVolumeMul: null,
      signalPeakMul: null,
      signalPeakDb: null,
      signalActive: null,
      clippingDetected: false,
      prolongedSilenceMs: 0,
      prolongedSilenceDetected: false,
      quality: 'UNKNOWN',
      lastUpdatedMonoMs: null,
    };
  }

  public reset(): void {
    for (const name of this.sources.keys()) {
      this.sources.set(name, this.makeEmptySource(name));
      this.silenceStartMono.set(name, null);
      this.lastMeterIngestMono.delete(name);
    }
    this.throttledMeterDrops = 0;
  }

  public setMetersSubscribed(subscribed: boolean): void {
    this.metersSubscribed = subscribed;
  }

  public markSourcePresence(presentInputNames: Set<string>, monoMs: number): void {
    for (const [name, current] of this.sources.entries()) {
      const exists = presentInputNames.has(name);
      if (!exists) {
        this.sources.set(name, {
          ...this.makeEmptySource(name),
          existsInObs: false,
          quality: 'UNKNOWN',
          lastUpdatedMonoMs: monoMs,
        });
        this.silenceStartMono.set(name, null);
      } else {
        this.sources.set(name, {
          ...current,
          existsInObs: true,
          lastUpdatedMonoMs: monoMs,
        });
      }
    }
  }

  public updateMute(inputName: string, muted: boolean, monoMs: number): void {
    const existing = this.sources.get(inputName);
    if (!existing) return;
    this.sources.set(inputName, {
      ...existing,
      existsInObs: true,
      muted: Boolean(muted),
      quality: 'VALID',
      lastUpdatedMonoMs: monoMs,
    });
    if (muted) {
      this.silenceStartMono.set(inputName, null);
    }
  }

  public updateVolume(inputName: string, volumeMul: number | null, volumeDb: number | null, monoMs: number): void {
    const existing = this.sources.get(inputName);
    if (!existing) return;
    this.sources.set(inputName, {
      ...existing,
      existsInObs: true,
      configuredVolumeMul: typeof volumeMul === 'number' && Number.isFinite(volumeMul) ? Number(volumeMul.toFixed(4)) : existing.configuredVolumeMul,
      configuredVolumeDb: typeof volumeDb === 'number' && Number.isFinite(volumeDb) ? Number(volumeDb.toFixed(1)) : existing.configuredVolumeDb,
      quality: 'VALID',
      lastUpdatedMonoMs: monoMs,
    });
  }

  public handleInputRemoved(inputName: string, monoMs: number): void {
    if (!this.sources.has(inputName)) return;
    this.sources.set(inputName, {
      ...this.makeEmptySource(inputName),
      existsInObs: false,
      quality: 'UNKNOWN',
      lastUpdatedMonoMs: monoMs,
    });
    this.silenceStartMono.set(inputName, null);
  }

  /**
   * Ingests OBS v5 InputVolumeMeters event with strict per-input rate throttling.
   * Official v5 shape: `{ inputs: [{ inputName: string, inputLevelsMul: number[][] }] }`.
   */
  public ingestVolumeMeters(
    inputs: Array<{ inputName?: string; inputLevelsMul?: number[][] }>,
    monoMs: number,
    expectSignal = false,
  ): boolean {
    if (!Array.isArray(inputs)) return false;
    let updatedAny = false;
    for (const item of inputs) {
      const name = typeof item?.inputName === 'string' ? item.inputName : '';
      const existing = this.sources.get(name);
      if (!existing) continue;

      const lastIngest = this.lastMeterIngestMono.get(name) ?? -Infinity;
      if (monoMs - lastIngest < this.meterThrottleMs) {
        this.throttledMeterDrops += 1;
        continue;
      }
      this.lastMeterIngestMono.set(name, monoMs);

      let maxPeak = 0;
      if (Array.isArray(item.inputLevelsMul)) {
        for (const ch of item.inputLevelsMul) {
          if (Array.isArray(ch)) {
            for (const v of ch) {
              if (typeof v === 'number' && Number.isFinite(v) && v > maxPeak) {
                maxPeak = v;
              }
            }
          }
        }
      }

      const active = maxPeak >= SIGNAL_ACTIVE_MUL;
      const clipping = maxPeak >= CLIPPING_THRESHOLD_MUL;
      let silenceMs = 0;

      if (expectSignal && existing.muted !== true && !active) {
        const start = this.silenceStartMono.get(name) ?? monoMs;
        this.silenceStartMono.set(name, start);
        silenceMs = Math.max(0, Math.round(monoMs - start));
      } else {
        this.silenceStartMono.set(name, null);
        silenceMs = 0;
      }

      this.sources.set(name, {
        ...existing,
        existsInObs: true,
        signalPeakMul: Number(maxPeak.toFixed(4)),
        signalPeakDb: mulToDb(maxPeak),
        signalActive: active,
        clippingDetected: clipping,
        prolongedSilenceMs: silenceMs,
        prolongedSilenceDetected: silenceMs >= SILENCE_ALERT_MS,
        quality: 'VALID',
        lastUpdatedMonoMs: monoMs,
      });
      updatedAny = true;
    }
    return updatedAny;
  }

  public getSnapshot(): AudioHealthSnapshot {
    return {
      sources: [...this.sources.values()].map((s) => ({ ...s })),
      sonobusTransport: {
        supported: false,
        quality: 'UNSUPPORTED',
        connectionStatus: null,
        receiveBitrateKbps: null,
        packetDrops: null,
        jitterMs: null,
        latencyMs: null,
        bufferStatus: null,
        reason: 'SonoBus no expone una API local de telemetría documentada; la supervisión se basa únicamente en las entradas confirmadas de OBS.',
      },
      metersSubscribed: this.metersSubscribed,
      throttledMeterDrops: this.throttledMeterDrops,
      note: 'La señal confirmada en OBS no garantiza de forma independiente la recepción de audio en YouTube.',
    };
  }
}
