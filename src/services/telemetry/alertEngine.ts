/**
 * OBS MASTER V5.0 — Deterministic Alert Engine (Checkpoint 05.14).
 *
 * Strictly observational: alerts inform the operator and NEVER trigger automated OBS,
 * bitrate, scene, recording, or audio mutations.
 *
 * Guarantees:
 * - Severity levels: INFO | WARNING | CRITICAL
 * - Lifecycle states: PENDING | ACTIVE | ACKNOWLEDGED | RECOVERED
 * - Duration sustain (prevents single-sample transient spikes from firing alerts)
 * - Hysteresis (separate trigger vs recovery condition to prevent flapping)
 * - Deduplication per ruleId
 * - Explicit acknowledgement preserves the underlying active condition until real recovery
 */

export type AlertSeverity = 'INFO' | 'WARNING' | 'CRITICAL';
export type AlertState = 'PENDING' | 'ACTIVE' | 'ACKNOWLEDGED' | 'RECOVERED';

export interface AlertRecord {
  ruleId: string;
  domain: 'COMMUNICATION' | 'STREAM' | 'FRAME' | 'GRAPHICS' | 'PERSISTENCE' | 'HOST' | 'AUDIO' | 'NETWORK';
  severity: AlertSeverity;
  state: AlertState;
  title: string;
  evidence: string;
  firstTriggeredAtWallMs: number;
  activatedAtWallMs: number | null;
  acknowledgedAtWallMs: number | null;
  recoveredAtWallMs: number | null;
  pendingSinceMonoMs: number;
  lastUpdatedWallMs: number;
  occurrences: number;
}

export interface AlertEvaluationInput {
  nowMonoMs: number;
  nowWallMs: number;
  obsConnectionState: string;
  streamActive: boolean;
  streamReconnecting: boolean;
  streamCongestion: number | null;
  bitrateKbps: number | null;
  bitrateQuality: string;
  expectedBitrateMinKbps?: number;
  expectedBitrateMaxKbps?: number;
  /** Target FPS from OBS GetVideoSettings (null = unverified; undefined = legacy 30 FPS baseline). */
  targetFps?: number | null;
  activeFps: number | null;
  averageRenderTimeMs: number | null;
  windowFrameLossPercent: number | null;
  graphicsEngineStatus: string; // READY | DEGRADED | OFFLINE | UNKNOWN
  persistenceBlocked: boolean;
  cpuTempC: number | null;
  availableMemoryGib: number | null;
  acOnline: boolean | null;
  diskAvailableGib: number | null;
  audioMutedWhileOnAir: string[];
  audioProlongedSilenceSources: string[];
  audioClippingSources: string[];
}

interface AlertRuleDefinition {
  ruleId: string;
  domain: AlertRecord['domain'];
  severity: AlertSeverity;
  title: string;
  sustainMs: number;
  /** Returns evidence string if triggered, or null if not triggered */
  checkTrigger: (input: AlertEvaluationInput) => string | null;
  /** Returns true when condition has safely recovered (includes hysteresis) */
  checkRecover: (input: AlertEvaluationInput) => boolean;
}

/**
 * Candidate lab thresholds (explicitly documented as initial lab candidates, not vendor limits):
 * - CPU temp: warning >= 80C (recover <= 76C), critical >= 90C (recover <= 85C)
 * - Available RAM: warning <= 4 GiB (recover >= 4.5 GiB), critical <= 2 GiB (recover >= 2.5 GiB)
 * - Render time @30fps: warning >= 16 ms (recover <= 13 ms), critical >= 28 ms (recover <= 24 ms)
 * - FPS @30fps: warning < 29 (recover >= 29.5), critical < 27 (recover >= 28.5)
 */
function resolveAlertTargetFps(i: AlertEvaluationInput): number | null {
  if (i.targetFps === null) return null;
  if (typeof i.targetFps === 'number') {
    return Number.isFinite(i.targetFps) && i.targetFps > 0 ? i.targetFps : null;
  }
  return 30;
}

const DEFAULT_RULES: AlertRuleDefinition[] = [
  {
    ruleId: 'OBS_AUTH_FAILED',
    domain: 'COMMUNICATION',
    severity: 'CRITICAL',
    title: 'Autenticación OBS WebSocket rechazada',
    sustainMs: 0,
    checkTrigger: (i) => i.obsConnectionState === 'AUTH_FAILED' ? 'OBS cerró con 4009 (AuthenticationFailed).' : null,
    checkRecover: (i) => i.obsConnectionState === 'READY' || i.obsConnectionState === 'IDENTIFIED',
  },
  {
    ruleId: 'OBS_CIRCUIT_OPEN',
    domain: 'COMMUNICATION',
    severity: 'WARNING',
    title: 'Circuit breaker OBS abierto',
    sustainMs: 0,
    checkTrigger: (i) => i.obsConnectionState === 'CIRCUIT_OPEN' ? 'Reconexiones pausadas tras fallos repetidos.' : null,
    checkRecover: (i) => i.obsConnectionState === 'READY',
  },
  {
    ruleId: 'OBS_COMMUNICATION_LOST',
    domain: 'COMMUNICATION',
    severity: 'WARNING',
    title: 'Comunicación con OBS Studio desconectada',
    sustainMs: 3000,
    checkTrigger: (i) => ['DISCONNECTED', 'RECONNECTING', 'INCOMPATIBLE'].includes(i.obsConnectionState)
      ? `Estado de conexión OBS: ${i.obsConnectionState}.`
      : null,
    checkRecover: (i) => i.obsConnectionState === 'READY',
  },
  {
    ruleId: 'STREAM_RECONNECTING',
    domain: 'STREAM',
    severity: 'CRITICAL',
    title: 'OBS reconectando salida de transmisión',
    sustainMs: 0,
    checkTrigger: (i) => i.streamActive && i.streamReconnecting ? 'GetStreamStatus reporta outputReconnecting=true.' : null,
    checkRecover: (i) => !i.streamReconnecting,
  },
  {
    ruleId: 'STREAM_CONGESTION_SUSTAINED',
    domain: 'NETWORK',
    severity: 'WARNING',
    title: 'Congestión sostenida en salida de transmisión',
    sustainMs: 4000,
    checkTrigger: (i) => i.streamActive && i.streamCongestion !== null && i.streamCongestion >= 0.4
      ? `Congestión OBS = ${(i.streamCongestion * 100).toFixed(0)}%.`
      : null,
    checkRecover: (i) => !i.streamActive || (i.streamCongestion !== null && i.streamCongestion <= 0.2),
  },
  {
    ruleId: 'STREAM_BITRATE_OUT_OF_RANGE',
    domain: 'STREAM',
    severity: 'WARNING',
    title: 'Bitrate derivado fuera de rango esperado',
    sustainMs: 5000,
    checkTrigger: (i) => {
      if (!i.streamActive || i.bitrateQuality !== 'VALID' || i.bitrateKbps === null) return null;
      const minK = i.expectedBitrateMinKbps ?? 3500;
      const maxK = i.expectedBitrateMaxKbps ?? 9000;
      if (i.bitrateKbps < minK || i.bitrateKbps > maxK) {
        return `Bitrate derivado ${i.bitrateKbps.toFixed(0)} kbps (rango referencia ${minK}–${maxK} kbps).`;
      }
      return null;
    },
    checkRecover: (i) => {
      if (!i.streamActive) return true;
      if (i.bitrateQuality !== 'VALID' || i.bitrateKbps === null) return false;
      const minK = (i.expectedBitrateMinKbps ?? 3500) + 250;
      const maxK = (i.expectedBitrateMaxKbps ?? 9000) - 250;
      return i.bitrateKbps >= minK && i.bitrateKbps <= maxK;
    },
  },
  {
    ruleId: 'OBS_FPS_CRITICAL',
    domain: 'FRAME',
    severity: 'CRITICAL',
    title: 'FPS OBS por debajo del umbral crítico',
    sustainMs: 3000,
    checkTrigger: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null || i.activeFps === null || !Number.isFinite(i.activeFps)) return null;
      const crit = target * (27 / 30);
      return i.activeFps < crit
        ? `FPS medido: ${i.activeFps.toFixed(1)} FPS (objetivo ${Number(target.toFixed(2))} FPS, crítico <${crit.toFixed(1)}).`
        : null;
    },
    checkRecover: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null) return true;
      return i.activeFps !== null && Number.isFinite(i.activeFps) && i.activeFps >= target * (28.5 / 30);
    },
  },
  {
    ruleId: 'OBS_FPS_WARNING',
    domain: 'FRAME',
    severity: 'WARNING',
    title: 'FPS OBS inferior al objetivo',
    sustainMs: 4000,
    checkTrigger: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null || i.activeFps === null || !Number.isFinite(i.activeFps)) return null;
      const warn = target * (29 / 30);
      const crit = target * (27 / 30);
      return i.activeFps < warn && i.activeFps >= crit
        ? `FPS medido: ${i.activeFps.toFixed(1)} FPS (objetivo ${Number(target.toFixed(2))} FPS, aviso <${warn.toFixed(1)}).`
        : null;
    },
    checkRecover: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null) return true;
      return i.activeFps !== null && Number.isFinite(i.activeFps) && i.activeFps >= target * (29.5 / 30);
    },
  },
  {
    ruleId: 'OBS_RENDER_TIME_CRITICAL',
    domain: 'FRAME',
    severity: 'CRITICAL',
    title: 'Tiempo medio de renderización crítico',
    sustainMs: 3000,
    checkTrigger: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null || i.averageRenderTimeMs === null || !Number.isFinite(i.averageRenderTimeMs)) return null;
      const budget = 1000 / target;
      const critMs = budget * 0.84;
      return i.averageRenderTimeMs >= critMs
        ? `Render time: ${i.averageRenderTimeMs.toFixed(1)} ms / ${budget.toFixed(1)} ms (${Number(target.toFixed(2))} FPS).`
        : null;
    },
    checkRecover: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null) return true;
      const budget = 1000 / target;
      return i.averageRenderTimeMs !== null && Number.isFinite(i.averageRenderTimeMs) && i.averageRenderTimeMs <= budget * 0.72;
    },
  },
  {
    ruleId: 'OBS_RENDER_TIME_WARNING',
    domain: 'FRAME',
    severity: 'WARNING',
    title: 'Tiempo medio de renderización elevado',
    sustainMs: 4000,
    checkTrigger: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null || i.averageRenderTimeMs === null || !Number.isFinite(i.averageRenderTimeMs)) return null;
      const budget = 1000 / target;
      const warnMs = budget * 0.48;
      const critMs = budget * 0.84;
      return i.averageRenderTimeMs >= warnMs && i.averageRenderTimeMs < critMs
        ? `Render time: ${i.averageRenderTimeMs.toFixed(1)} ms / ${budget.toFixed(1)} ms (${Number(target.toFixed(2))} FPS).`
        : null;
    },
    checkRecover: (i) => {
      const target = resolveAlertTargetFps(i);
      if (target === null) return true;
      const budget = 1000 / target;
      return i.averageRenderTimeMs !== null && Number.isFinite(i.averageRenderTimeMs) && i.averageRenderTimeMs <= budget * 0.39;
    },
  },
  {
    ruleId: 'OBS_FRAME_DROPS_INCREASING',
    domain: 'FRAME',
    severity: 'WARNING',
    title: 'Incremento sostenido de frames perdidos',
    sustainMs: 3000,
    checkTrigger: (i) => i.windowFrameLossPercent !== null && i.windowFrameLossPercent >= 1.0
      ? `Pérdida reciente de frames: ${i.windowFrameLossPercent.toFixed(2)}%.`
      : null,
    checkRecover: (i) => i.windowFrameLossPercent !== null && i.windowFrameLossPercent <= 0.2,
  },
  {
    ruleId: 'GRAPHICS_ENGINE_UNAVAILABLE',
    domain: 'GRAPHICS',
    severity: 'CRITICAL',
    title: 'Motor gráfico independiente no disponible',
    sustainMs: 0,
    checkTrigger: (i) => i.graphicsEngineStatus === 'OFFLINE' ? 'El endpoint local de salud del Graphics Engine no responde.' : null,
    checkRecover: (i) => i.graphicsEngineStatus === 'READY',
  },
  {
    ruleId: 'PERSISTENCE_RECOVERY_LOCKED',
    domain: 'PERSISTENCE',
    severity: 'CRITICAL',
    title: 'Persistencia bloqueada en modo recuperación (RECOVERY_LOCKED)',
    sustainMs: 0,
    checkTrigger: (i) => i.persistenceBlocked ? 'Journal corrupto o recuperación pendiente impide mutaciones.' : null,
    checkRecover: (i) => !i.persistenceBlocked && i.graphicsEngineStatus === 'READY',
  },
  {
    ruleId: 'HOST_CPU_TEMP_CRITICAL',
    domain: 'HOST',
    severity: 'CRITICAL',
    title: 'Temperatura de CPU crítica (>=90 °C)',
    sustainMs: 5000,
    checkTrigger: (i) => i.cpuTempC !== null && i.cpuTempC >= 90 ? `CPU package: ${i.cpuTempC.toFixed(1)} °C.` : null,
    checkRecover: (i) => i.cpuTempC !== null && i.cpuTempC <= 85,
  },
  {
    ruleId: 'HOST_CPU_TEMP_WARNING',
    domain: 'HOST',
    severity: 'WARNING',
    title: 'Temperatura de CPU elevada (>=80 °C)',
    sustainMs: 5000,
    checkTrigger: (i) => i.cpuTempC !== null && i.cpuTempC >= 80 && i.cpuTempC < 90 ? `CPU package: ${i.cpuTempC.toFixed(1)} °C.` : null,
    checkRecover: (i) => i.cpuTempC !== null && i.cpuTempC <= 76,
  },
  {
    ruleId: 'HOST_RAM_CRITICAL',
    domain: 'HOST',
    severity: 'CRITICAL',
    title: 'Memoria disponible crítica (<=2 GiB)',
    sustainMs: 4000,
    checkTrigger: (i) => i.availableMemoryGib !== null && i.availableMemoryGib <= 2 ? `RAM disponible: ${i.availableMemoryGib.toFixed(2)} GiB.` : null,
    checkRecover: (i) => i.availableMemoryGib !== null && i.availableMemoryGib >= 2.5,
  },
  {
    ruleId: 'HOST_RAM_WARNING',
    domain: 'HOST',
    severity: 'WARNING',
    title: 'Memoria disponible reducida (<=4 GiB)',
    sustainMs: 4000,
    checkTrigger: (i) => i.availableMemoryGib !== null && i.availableMemoryGib <= 4 && i.availableMemoryGib > 2
      ? `RAM disponible: ${i.availableMemoryGib.toFixed(2)} GiB.`
      : null,
    checkRecover: (i) => i.availableMemoryGib !== null && i.availableMemoryGib >= 4.5,
  },
  {
    ruleId: 'HOST_AC_POWER_LOST',
    domain: 'HOST',
    severity: 'WARNING',
    title: 'Pérdida de alimentación externa (AC desconectado)',
    sustainMs: 0,
    checkTrigger: (i) => i.acOnline === false ? 'La estación opera con batería (AC offline).' : null,
    checkRecover: (i) => i.acOnline === true,
  },
  {
    ruleId: 'HOST_DISK_LOW',
    domain: 'HOST',
    severity: 'WARNING',
    title: 'Espacio disponible en disco reducido (<=10 GiB)',
    sustainMs: 5000,
    checkTrigger: (i) => i.diskAvailableGib !== null && i.diskAvailableGib <= 10 ? `Disco disponible: ${i.diskAvailableGib.toFixed(1)} GiB.` : null,
    checkRecover: (i) => i.diskAvailableGib !== null && i.diskAvailableGib >= 12,
  },
  {
    ruleId: 'AUDIO_SOURCE_MUTED',
    domain: 'AUDIO',
    severity: 'WARNING',
    title: 'Fuente de audio silenciada (mute) durante emisión',
    sustainMs: 2000,
    checkTrigger: (i) => i.audioMutedWhileOnAir.length > 0 ? `Silenciada en OBS: ${i.audioMutedWhileOnAir.join(', ')}.` : null,
    checkRecover: (i) => i.audioMutedWhileOnAir.length === 0,
  },
  {
    ruleId: 'AUDIO_PROLONGED_SILENCE',
    domain: 'AUDIO',
    severity: 'WARNING',
    title: 'Silencio prolongado en fuente de audio activa',
    sustainMs: 0, // AudioHealthEngine already enforces 10s silence window
    checkTrigger: (i) => i.audioProlongedSilenceSources.length > 0 ? `Sin señal activa: ${i.audioProlongedSilenceSources.join(', ')}.` : null,
    checkRecover: (i) => i.audioProlongedSilenceSources.length === 0,
  },
  {
    ruleId: 'AUDIO_CLIPPING',
    domain: 'AUDIO',
    severity: 'WARNING',
    title: 'Saturación / clipping potencial de audio',
    sustainMs: 1000,
    checkTrigger: (i) => i.audioClippingSources.length > 0 ? `Pico >= -0.2 dBFS en: ${i.audioClippingSources.join(', ')}.` : null,
    checkRecover: (i) => i.audioClippingSources.length === 0,
  },
];

const SEVERITY_ORDER: Record<AlertSeverity, number> = {
  CRITICAL: 0,
  WARNING: 1,
  INFO: 2,
};

export class AlertEngine {
  private readonly records = new Map<string, AlertRecord>();
  private readonly history: AlertRecord[] = [];
  private readonly maxHistory = 200;

  private readonly rules: AlertRuleDefinition[];

  constructor(rules: AlertRuleDefinition[] = DEFAULT_RULES) {
    this.rules = rules;
  }

  public evaluate(input: AlertEvaluationInput): AlertRecord[] {
    const transitions: AlertRecord[] = [];

    for (const rule of this.rules) {
      const evidence = rule.checkTrigger(input);
      const current = this.records.get(rule.ruleId);

      if (evidence !== null) {
        if (!current || current.state === 'RECOVERED') {
          const initialState: AlertState = rule.sustainMs <= 0 ? 'ACTIVE' : 'PENDING';
          const rec: AlertRecord = {
            ruleId: rule.ruleId,
            domain: rule.domain,
            severity: rule.severity,
            state: initialState,
            title: rule.title,
            evidence,
            firstTriggeredAtWallMs: input.nowWallMs,
            activatedAtWallMs: initialState === 'ACTIVE' ? input.nowWallMs : null,
            acknowledgedAtWallMs: null,
            recoveredAtWallMs: null,
            pendingSinceMonoMs: input.nowMonoMs,
            lastUpdatedWallMs: input.nowWallMs,
            occurrences: (current?.occurrences ?? 0) + 1,
          };
          this.records.set(rule.ruleId, rec);
          if (initialState === 'ACTIVE') {
            this.pushHistory(rec);
            transitions.push({ ...rec });
          }
        } else if (current.state === 'PENDING') {
          const elapsed = input.nowMonoMs - current.pendingSinceMonoMs;
          current.evidence = evidence;
          current.lastUpdatedWallMs = input.nowWallMs;
          if (elapsed >= rule.sustainMs) {
            current.state = 'ACTIVE';
            current.activatedAtWallMs = input.nowWallMs;
            this.pushHistory(current);
            transitions.push({ ...current });
          }
        } else {
          // ACTIVE or ACKNOWLEDGED: keep underlying state, refresh evidence
          current.evidence = evidence;
          current.lastUpdatedWallMs = input.nowWallMs;
        }
      } else if (current && current.state !== 'RECOVERED') {
        if (current.state === 'PENDING') {
          // Transient spike cleared before sustain duration -> drop silently without false alarm
          this.records.delete(rule.ruleId);
        } else if (rule.checkRecover(input)) {
          // Hysteresis recovery condition satisfied
          current.state = 'RECOVERED';
          current.recoveredAtWallMs = input.nowWallMs;
          current.lastUpdatedWallMs = input.nowWallMs;
          this.pushHistory(current);
          transitions.push({ ...current });
        }
      }
    }

    return transitions;
  }

  /**
   * Operator acknowledgement marks the alert ACKNOWLEDGED without erasing the active condition.
   */
  public acknowledge(ruleId: string, nowWallMs = Date.now()): boolean {
    const rec = this.records.get(ruleId);
    if (!rec || rec.state !== 'ACTIVE') return false;
    rec.state = 'ACKNOWLEDGED';
    rec.acknowledgedAtWallMs = nowWallMs;
    rec.lastUpdatedWallMs = nowWallMs;
    return true;
  }

  public getActiveAlerts(): AlertRecord[] {
    return [...this.records.values()]
      .filter((r) => r.state === 'ACTIVE' || r.state === 'ACKNOWLEDGED')
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.firstTriggeredAtWallMs - b.firstTriggeredAtWallMs)
      .map((r) => ({ ...r }));
  }

  public getAllTracked(): AlertRecord[] {
    return [...this.records.values()].map((r) => ({ ...r }));
  }

  public getAlertHistory(): AlertRecord[] {
    return this.history.map((r) => ({ ...r }));
  }

  private pushHistory(rec: AlertRecord) {
    this.history.unshift({ ...rec });
    if (this.history.length > this.maxHistory) {
      this.history.pop();
    }
  }
}
