/**
 * OBS MASTER V5.0 — Unified Telemetry & Mission Control Engine (Checkpoints 05.3, 05.7, 05.12).
 *
 * Orchestrates single-flight read-only collectors without duplicating OBS polling:
 * - OBS Telemetry (via `obsService.getTelemetrySnapshot()` + `obsService.getDiagnostics()`)
 * - Graphics Engine Health (single-flight `GET /api/station/health` with timeout — zero control tokens)
 * - Host/GPU/Network Telemetry (via read-only `window.obsMasterSecurity.getHostTelemetry()` IPC when in Electron)
 * - Deterministic AlertEngine + UnifiedHealthAggregator + Bounded TelemetryHistoryStore
 * - Adaptive scheduling: reduces UI refresh cadence when Mission Control is hidden while preserving alert collectors.
 */

import { PRODUCT_IDENTITY } from '../../constants/productIdentity.ts';
import { obsService, type OBSCommunicationDiagnostics } from '../obsWebSocket.ts';
import { SharedStation } from '../sharedStation.ts';
import type { BitrateSnapshot } from './bitrateEngine.ts';
import type { FrameHealthSnapshot } from './frameHealthEngine.ts';
import type { AudioHealthSnapshot } from './audioHealthEngine.ts';
import { AlertEngine, type AlertRecord } from './alertEngine.ts';
import { aggregateOperationalHealth, type UnifiedHealthReport } from './healthAggregator.ts';
import {
  TelemetryHistoryStore,
  buildSanitizedIncidentBundle,
  type IncidentTimelineEvent,
  type SanitizedIncidentBundle,
  type TelemetryHistoryPoint,
} from './telemetryHistory.ts';
import { broadcastGuardian } from '../guardian/broadcastGuardian.ts';
import { nowMonotonicMs } from './telemetryContract.ts';

/**
 * 09H Monotonic freshness bound for Graphics Engine health probes:
 * Background polling cadence (4,000 ms) × 2 cycles + 1,500 ms HTTP timeout + 500 ms scheduling jitter = 10,000 ms.
 * Matches OBS evidence TTL (10,000 ms); a cached READY older than this bound NEVER authorizes actions.
 */
export const GRAPHICS_HEALTH_MAX_FRESHNESS_MS = 10_000;
export const GRAPHICS_SUSPEND_CLOCK_DRIFT_MS = 5_000;
export const EXPECTED_GRAPHICS_SERVICE_NAME = 'graphics-engine';
export const EXPECTED_GRAPHICS_PROTOCOL_VERSION = 1;

export interface GraphicsEngineHealthView {
  reachable: boolean;
  status: 'READY' | 'DEGRADED' | 'OFFLINE' | 'UNKNOWN';
  service?: string | null;
  mode?: string | null;
  liveness?: boolean | null;
  readiness?: boolean | null;
  instanceId: string | null;
  dataDirHash?: string | null;
  epoch?: string | null;
  protocolVersion: number | null;
  version: string | null;
  uptimeSeconds: number | null;
  httpLatencyMs: number | null;
  sseClients: number | null;
  activeClients: number | null;
  publishedRevision: number | null;
  persistenceStatus: string;
  recoveryBlocked: boolean;
  recoveryAction: string;
  pendingWrites: number | null;
  lastSampleWallMs: number | null;
  lastSampleMonoMs?: number | null;
  freshnessMs?: number | null;
  stale?: boolean;
  statusReason?: string;
  instanceChanged?: boolean;
  rawPayload: Record<string, unknown> | null;
}

export interface GraphicsHealthEvaluation {
  effectiveStatus: GraphicsEngineHealthView['status'];
  stale: boolean;
  freshnessMs: number | null;
  reason: string;
}

/**
 * Pure monotonic freshness & suspend detector for Graphics Engine health (Fase 09H).
 * Guarantees a cached READY cannot authorize operations once expired or after OS suspend/clock jump.
 */
export function evaluateGraphicsHealthFreshness(
  graphics: GraphicsEngineHealthView,
  nowMonoMs = nowMonotonicMs(),
  nowWallMs = Date.now(),
  maxFreshnessMs = GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
): GraphicsHealthEvaluation {
  const sampleMono = graphics.lastSampleMonoMs;
  const sampleWall = graphics.lastSampleWallMs;
  const monoAge =
    typeof sampleMono === 'number' && Number.isFinite(sampleMono)
      ? Math.round(nowMonoMs - sampleMono)
      : null;

  if (graphics.status === 'READY') {
    if (monoAge === null || !Number.isFinite(monoAge) || monoAge < 0) {
      return {
        effectiveStatus: 'UNKNOWN',
        stale: true,
        freshnessMs: null,
        reason: monoAge === null ? 'NEVER_SAMPLED' : 'INVALID_SAMPLE_CLOCK',
      };
    }
    if (typeof sampleWall === 'number' && Number.isFinite(sampleWall)) {
      const wallDelta = nowWallMs - sampleWall;
      if (Math.abs(wallDelta - monoAge) > GRAPHICS_SUSPEND_CLOCK_DRIFT_MS) {
        return {
          effectiveStatus: 'UNKNOWN',
          stale: true,
          freshnessMs: monoAge,
          reason: 'SUSPEND_OR_CLOCK_JUMP',
        };
      }
    }
    if (monoAge > maxFreshnessMs) {
      return {
        effectiveStatus: 'UNKNOWN',
        stale: true,
        freshnessMs: monoAge,
        reason: 'HEALTH_EXPIRED',
      };
    }
    return {
      effectiveStatus: 'READY',
      stale: false,
      freshnessMs: monoAge,
      reason: graphics.statusReason || 'OK',
    };
  }

  return {
    effectiveStatus: graphics.status,
    stale: monoAge === null || monoAge < 0 || monoAge > maxFreshnessMs,
    freshnessMs: monoAge !== null && monoAge >= 0 ? monoAge : null,
    reason: graphics.statusReason || (graphics.status === 'UNKNOWN' ? 'NEVER_SAMPLED' : graphics.status),
  };
}

export interface HostTelemetryView {
  supported: boolean;
  platform: string;
  arch: string;
  cpuUsagePercent: number | null;
  cpuQuality: string;
  logicalCpuCount: number | null;
  memoryTotalBytes: number | null;
  memoryAvailableBytes: number | null;
  memoryAvailableGib: number | null;
  swapTotalBytes: number | null;
  swapUsedBytes: number | null;
  electronRssMb: number | null;
  diskAvailableGib: number | null;
  diskQuality: string;
  uptimeSeconds: number | null;
  cpuPackageTempC: number | null;
  cpuTempQuality: string;
  gpuTempC: number | null;
  ssdTempC: number | null;
  fanRpm: number | null;
  acOnline: boolean | null;
  acQuality: string;
  batteryPercent: number | null;
  batteryStatus: string | null;
  gpus: Array<{
    card: string;
    label: string;
    driver: string;
    nvencSupported: boolean | null;
    frequencyMhz: number | null;
    renderBusyPercent: number | null;
    videoBusyPercent: number | null;
    utilizationQuality: string;
    utilizationReason?: string;
  }>;
  networkInterfaces: Array<{
    name: string;
    operState: string;
    linkSpeedMbps: number | null;
    duplex: string | null;
    rxBytes: number;
    txBytes: number;
    rxErrors: number;
    txErrors: number;
    rxDrops: number;
    txDrops: number;
  }>;
  rawPayload: Record<string, unknown> | null;
}

export interface MissionControlSnapshot {
  syntheticLabLabel: string | null;
  sampledAtWallMs: number;
  health: UnifiedHealthReport;
  communication: OBSCommunicationDiagnostics;
  bitrate: BitrateSnapshot;
  frames: FrameHealthSnapshot;
  audio: AudioHealthSnapshot;
  graphics: GraphicsEngineHealthView;
  host: HostTelemetryView;
  streamActive: boolean | null;
  streamReconnecting: boolean;
  streamCongestion: number | null;
  streamBytes: number | null;
  streamDurationMs: number | null;
  obsCpuPercent: number | null;
  obsMemoryMb: number | null;
  obsAvailableDiskSpaceMb: number | null;
  activeAlerts: AlertRecord[];
  alertHistory: AlertRecord[];
  rawHistory: TelemetryHistoryPoint[];
  incidents: IncidentTimelineEvent[];
  telemetryMemoryBytes: number;
}

declare const __OBS_MASTER_ALLOW_LAB_SIMULATIONS__: boolean | undefined;

export type TelemetryListener = (snapshot: MissionControlSnapshot) => void;

const EMPTY_GRAPHICS: GraphicsEngineHealthView = {
  reachable: false,
  status: 'UNKNOWN',
  service: null,
  mode: null,
  liveness: null,
  readiness: null,
  instanceId: null,
  dataDirHash: null,
  epoch: null,
  protocolVersion: null,
  version: null,
  uptimeSeconds: null,
  httpLatencyMs: null,
  sseClients: null,
  activeClients: null,
  publishedRevision: null,
  persistenceStatus: 'UNKNOWN',
  recoveryBlocked: false,
  recoveryAction: 'none',
  pendingWrites: null,
  lastSampleWallMs: null,
  lastSampleMonoMs: null,
  freshnessMs: null,
  stale: true,
  statusReason: 'NEVER_SAMPLED',
  instanceChanged: false,
  rawPayload: null,
};

const EMPTY_HOST: HostTelemetryView = {
  supported: false,
  platform: 'browser',
  arch: 'unknown',
  cpuUsagePercent: null,
  cpuQuality: 'UNSUPPORTED',
  logicalCpuCount: null,
  memoryTotalBytes: null,
  memoryAvailableBytes: null,
  memoryAvailableGib: null,
  swapTotalBytes: null,
  swapUsedBytes: null,
  electronRssMb: null,
  diskAvailableGib: null,
  diskQuality: 'UNSUPPORTED',
  uptimeSeconds: null,
  cpuPackageTempC: null,
  cpuTempQuality: 'UNSUPPORTED',
  gpuTempC: null,
  ssdTempC: null,
  fanRpm: null,
  acOnline: null,
  acQuality: 'UNSUPPORTED',
  batteryPercent: null,
  batteryStatus: null,
  gpus: [],
  networkInterfaces: [],
  rawPayload: null,
};

function bytesToGib(bytes: unknown): number | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  return Number((bytes / (1024 ** 3)).toFixed(2));
}

function bytesToMb(bytes: unknown): number | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
  return Number((bytes / (1024 ** 2)).toFixed(1));
}

/**
 * Deterministic synthetic lab scenario factory (USED ONLY when explicitly requested by `?mcScenario=<name>`
 * in isolated lab verification/screenshot capture — NEVER activates during normal operation).
 */
export function buildSyntheticLabSnapshot(scenario: string): MissionControlSnapshot | null {
  const now = Date.now();
  const baseComm: OBSCommunicationDiagnostics = {
    connectionState: 'READY',
    connectionGeneration: 1,
    connectionId: 'lab-conn-01',
    clientSessionId: 'lab-sess-01',
    clientSessionStartedAt: now - 600_000,
    protocolVersion: 1,
    obsVersion: '32.2.0',
    obsWebSocketVersion: '5.6.0',
    transportConnected: true,
    authenticated: true,
    synchronized: true,
    operationallyReady: true,
    connectedAt: new Date(now - 600_000).toISOString(),
    lastSuccessfulRequestAt: new Date(now - 200).toISOString(),
    lastFullReconciledAt: new Date(now - 200).toISOString(),
    lastCriticalStateVerifiedAt: new Date(now - 200).toISOString(),
    lastEventAt: new Date(now - 1000).toISOString(),
    pendingRequests: 0,
    requestLatencyMs: 2,
    reconnectAttempts: 0,
    circuitOpenUntil: null,
    stateFreshnessMs: 180,
    stateRevision: 14,
    graphComplete: true,
    incompleteContainers: [],
    optionalWarnings: [],
    transitionInProgress: false,
    lastErrorCode: null,
    credentialStorageMode: 'os_keychain',
    credentialBackend: 'gnome_libsecret',
    lastVisibilitySync: null,
    lastSyncOutcome: null,
    lastCommandOutcome: null,
  };

  const baseGraphics: GraphicsEngineHealthView = {
    reachable: true,
    status: 'READY',
    instanceId: 'lab-eng-91a4b2c0',
    protocolVersion: 1,
    version: '4.2.0-rc.6',
    uptimeSeconds: 1842,
    httpLatencyMs: 1.4,
    sseClients: 3,
    activeClients: 1,
    publishedRevision: 12,
    persistenceStatus: 'OK',
    recoveryBlocked: false,
    recoveryAction: 'none',
    pendingWrites: 0,
    lastSampleWallMs: now,
    rawPayload: null,
  };

  const baseHost: HostTelemetryView = {
    supported: true,
    platform: 'linux',
    arch: 'x64',
    cpuUsagePercent: 24.5,
    cpuQuality: 'VALID',
    logicalCpuCount: 8,
    memoryTotalBytes: 16 * 1024 ** 3,
    memoryAvailableBytes: 11.4 * 1024 ** 3,
    memoryAvailableGib: 11.4,
    swapTotalBytes: 2 * 1024 ** 3,
    swapUsedBytes: 0,
    electronRssMb: 148.2,
    diskAvailableGib: 412.6,
    diskQuality: 'VALID',
    uptimeSeconds: 7420,
    cpuPackageTempC: 62.0,
    cpuTempQuality: 'VALID',
    gpuTempC: 53.0,
    ssdTempC: 39.0,
    fanRpm: 2900,
    acOnline: true,
    acQuality: 'VALID',
    batteryPercent: 100,
    batteryStatus: 'Full',
    gpus: [
      {
        card: 'card0',
        label: 'Intel Integrated GPU (VAAPI/i915)',
        driver: 'i915',
        nvencSupported: false,
        frequencyMhz: 850,
        renderBusyPercent: null,
        videoBusyPercent: null,
        utilizationQuality: 'UNSUPPORTED',
        utilizationReason: 'Requiere permisos privilegiados; sin sudo.',
      },
      {
        card: 'card1',
        label: 'NVIDIA Quadro P520 (GP108 — sin NVENC)',
        driver: 'nouveau',
        nvencSupported: false,
        frequencyMhz: null,
        renderBusyPercent: null,
        videoBusyPercent: null,
        utilizationQuality: 'UNSUPPORTED',
        utilizationReason: 'Sin NVENC y sin telemetría privilegiada.',
      },
    ],
    networkInterfaces: [
      { name: 'enp0s31f6', operState: 'up', linkSpeedMbps: 100, duplex: 'full', rxBytes: 85_000_000, txBytes: 510_000_000, rxErrors: 0, txErrors: 0, rxDrops: 0, txDrops: 0 },
    ],
    rawPayload: null,
  };

  const makeHistory = (baseCpu: number, baseBitrate: number | null, baseFps: number): TelemetryHistoryPoint[] =>
    Array.from({ length: 16 }, (_, idx) => {
      const t = now - (15 - idx) * 2000;
      return {
        wallMs: t,
        timeLabel: new Date(t).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        obsCpuPercent: Number((baseCpu + Math.sin(idx * 0.7) * 1.1).toFixed(1)),
        obsFps: baseFps,
        obsRenderTimeMs: Number((3.4 + Math.cos(idx * 0.5) * 0.4).toFixed(1)),
        derivedBitrateKbps: baseBitrate !== null ? Math.round(baseBitrate + Math.sin(idx * 0.9) * 180) : null,
        streamCongestion: baseBitrate !== null ? 0.02 : null,
        renderLossPercent: 0,
        encodingLossPercent: 0,
        streamLossPercent: baseBitrate !== null ? 0 : null,
        hostCpuPercent: 24,
        hostAvailableMemoryGib: 11.4,
        hostCpuTempC: 62,
        graphicsLatencyMs: 1.5,
      };
    });

  let streamActive: boolean | null = false;
  let streamReconnecting = false;
  let streamCongestion: number | null = 0;
  let obsCpu = 8.4;
  let fps = 30.0;
  let renderMs = 3.2;
  let bitrate: BitrateSnapshot = {
    instantKbps: null,
    rolling5sKbps: null,
    rolling15sKbps: null,
    rolling30sKbps: null,
    quality: 'UNKNOWN',
    sampleAgeMs: 0,
    reason: 'Transmisión inactiva (OFF AIR)',
    lastSampleMonotonicMs: 1000,
  };
  let comm = { ...baseComm };
  let graphics = { ...baseGraphics };
  let host = { ...baseHost };
  let alerts: AlertRecord[] = [];
  let label = `SYNTHETIC LAB · ${scenario.toUpperCase()}`;

  const audio: AudioHealthSnapshot = {
    sources: [
      {
        sourceName: 'AUDIO — SONOBUS',
        existsInObs: true,
        muted: false,
        configuredVolumeDb: 0.0,
        configuredVolumeMul: 1.0,
        signalPeakMul: 0.28,
        signalPeakDb: -11.1,
        signalActive: true,
        clippingDetected: false,
        prolongedSilenceMs: 0,
        prolongedSilenceDetected: false,
        quality: 'VALID',
        lastUpdatedMonoMs: 1000,
      },
      {
        sourceName: 'AUDIO — LEXICON ALPHA',
        existsInObs: false,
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
        lastUpdatedMonoMs: 1000,
      },
    ],
    sonobusTransport: {
      supported: false,
      quality: 'UNSUPPORTED',
      connectionStatus: null,
      receiveBitrateKbps: null,
      packetDrops: null,
      jitterMs: null,
      latencyMs: null,
      bufferStatus: null,
      reason: 'SonoBus no expone API local de telemetría documentada.',
    },
    metersSubscribed: true,
    throttledMeterDrops: 0,
    note: 'La señal en OBS no verifica de forma independiente la recepción en YouTube.',
  };

  if (scenario === 'off-air') {
    label = 'SYNTHETIC LAB · OFF AIR (READY)';
  } else if (scenario === 'on-air-healthy') {
    label = 'SYNTHETIC LAB · ON AIR — SIMULATED LAB (HEALTHY)';
    streamActive = true;
    bitrate = {
      instantKbps: 6042.5,
      rolling5sKbps: 6018.2,
      rolling15sKbps: 5994.8,
      rolling30sKbps: 6005.1,
      quality: 'VALID',
      sampleAgeMs: 120,
      lastSampleMonotonicMs: 1000,
    };
  } else if (scenario === 'warning') {
    label = 'SYNTHETIC LAB · WARNING (CONGESTION + TEMP + LOW RAM)';
    streamActive = true;
    streamCongestion = 0.52;
    fps = 28.4;
    renderMs = 18.6;
    host = { ...baseHost, cpuPackageTempC: 83.5, memoryAvailableGib: 3.4 };
    bitrate = {
      instantKbps: 3120.0,
      rolling5sKbps: 3340.5,
      rolling15sKbps: 4210.0,
      rolling30sKbps: 5110.2,
      quality: 'VALID',
      sampleAgeMs: 250,
      lastSampleMonotonicMs: 1000,
    };
    alerts = [
      {
        ruleId: 'STREAM_CONGESTION_SUSTAINED',
        domain: 'NETWORK',
        severity: 'WARNING',
        state: 'ACTIVE',
        title: 'Congestión sostenida en salida de transmisión',
        evidence: 'Congestión OBS = 52%.',
        firstTriggeredAtWallMs: now - 18_000,
        activatedAtWallMs: now - 14_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
      {
        ruleId: 'HOST_CPU_TEMP_WARNING',
        domain: 'HOST',
        severity: 'WARNING',
        state: 'ACTIVE',
        title: 'Temperatura de CPU elevada (>=80 °C)',
        evidence: 'CPU package: 83.5 °C.',
        firstTriggeredAtWallMs: now - 12_000,
        activatedAtWallMs: now - 7_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
    ];
  } else if (scenario === 'critical') {
    label = 'SYNTHETIC LAB · CRITICAL (RECONNECTING + FPS DROP + TEMP >=90C)';
    streamActive = true;
    streamReconnecting = true;
    streamCongestion = 0.91;
    fps = 22.1;
    renderMs = 31.2;
    host = { ...baseHost, cpuPackageTempC: 92.4, memoryAvailableGib: 1.6, acOnline: false, batteryPercent: 38, batteryStatus: 'Discharging' };
    bitrate = {
      instantKbps: null,
      rolling5sKbps: null,
      rolling15sKbps: null,
      rolling30sKbps: null,
      quality: 'WARMING_UP',
      sampleAgeMs: 0,
      reason: 'OBS reconectando salida de transmisión',
      lastSampleMonotonicMs: 1000,
    };
    alerts = [
      {
        ruleId: 'STREAM_RECONNECTING',
        domain: 'STREAM',
        severity: 'CRITICAL',
        state: 'ACTIVE',
        title: 'OBS reconectando salida de transmisión',
        evidence: 'GetStreamStatus reporta outputReconnecting=true.',
        firstTriggeredAtWallMs: now - 9_000,
        activatedAtWallMs: now - 9_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
      {
        ruleId: 'HOST_CPU_TEMP_CRITICAL',
        domain: 'HOST',
        severity: 'CRITICAL',
        state: 'ACTIVE',
        title: 'Temperatura de CPU crítica (>=90 °C)',
        evidence: 'CPU package: 92.4 °C.',
        firstTriggeredAtWallMs: now - 15_000,
        activatedAtWallMs: now - 10_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
      {
        ruleId: 'HOST_AC_POWER_LOST',
        domain: 'HOST',
        severity: 'WARNING',
        state: 'ACKNOWLEDGED',
        title: 'Pérdida de alimentación externa (AC desconectado)',
        evidence: 'La estación opera con batería (AC offline).',
        firstTriggeredAtWallMs: now - 30_000,
        activatedAtWallMs: now - 30_000,
        acknowledgedAtWallMs: now - 20_000,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
    ];
  } else if (scenario === 'obs-disconnected') {
    label = 'SYNTHETIC LAB · OBS DISCONNECTED (GRAPHICS ENGINE READY)';
    streamActive = null;
    comm = {
      ...baseComm,
      connectionState: 'DISCONNECTED',
      transportConnected: false,
      authenticated: false,
      synchronized: false,
      operationallyReady: false,
      lastErrorCode: 'OBS_WS_CLOSE_1006',
    };
    alerts = [
      {
        ruleId: 'OBS_COMMUNICATION_LOST',
        domain: 'COMMUNICATION',
        severity: 'WARNING',
        state: 'ACTIVE',
        title: 'Comunicación con OBS Studio desconectada',
        evidence: 'Estado de conexión OBS: DISCONNECTED. El Graphics Engine continúa sirviendo overlays.',
        firstTriggeredAtWallMs: now - 10_000,
        activatedAtWallMs: now - 7_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
    ];
  } else if (scenario === 'graphics-degraded') {
    label = 'SYNTHETIC LAB · GRAPHICS ENGINE DEGRADED (RECOVERY_LOCKED)';
    graphics = {
      ...baseGraphics,
      status: 'DEGRADED',
      persistenceStatus: 'LOCKED',
      recoveryBlocked: true,
      recoveryAction: 'locked_corrupt_journal',
    };
    alerts = [
      {
        ruleId: 'PERSISTENCE_RECOVERY_LOCKED',
        domain: 'PERSISTENCE',
        severity: 'CRITICAL',
        state: 'ACTIVE',
        title: 'Persistencia bloqueada en modo recuperación (RECOVERY_LOCKED)',
        evidence: 'Journal corrupto preservado en disco; mutaciones bloqueadas HTTP 503.',
        firstTriggeredAtWallMs: now - 5_000,
        activatedAtWallMs: now - 5_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
    ];
  } else if (scenario === 'unsupported-metrics') {
    label = 'SYNTHETIC LAB · UNSUPPORTED METRICS (NON-PRIVILEGED MODE)';
    host = {
      ...baseHost,
      cpuPackageTempC: null,
      cpuTempQuality: 'UNSUPPORTED',
      gpuTempC: null,
      ssdTempC: null,
      fanRpm: null,
      acOnline: null,
      acQuality: 'UNSUPPORTED',
      batteryPercent: null,
      batteryStatus: null,
    };
  } else if (scenario === 'active-alerts' || scenario === 'incident-export') {
    label = scenario === 'incident-export'
      ? 'SYNTHETIC LAB · INCIDENT EXPORT READY (SANITIZED)'
      : 'SYNTHETIC LAB · ACTIVE ALERTS & ACKNOWLEDGEMENT';
    streamActive = true;
    audio.sources[0].muted = true;
    bitrate = {
      instantKbps: 5980.0,
      rolling5sKbps: 6002.0,
      rolling15sKbps: 6010.0,
      rolling30sKbps: 6008.0,
      quality: 'VALID',
      sampleAgeMs: 110,
      lastSampleMonotonicMs: 1000,
    };
    alerts = [
      {
        ruleId: 'AUDIO_SOURCE_MUTED',
        domain: 'AUDIO',
        severity: 'WARNING',
        state: 'ACTIVE',
        title: 'Fuente de audio silenciada (mute) durante emisión',
        evidence: 'Silenciada en OBS: AUDIO — SONOBUS.',
        firstTriggeredAtWallMs: now - 8_000,
        activatedAtWallMs: now - 6_000,
        acknowledgedAtWallMs: null,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 1,
      },
      {
        ruleId: 'OBS_FRAME_DROPS_INCREASING',
        domain: 'FRAME',
        severity: 'WARNING',
        state: 'ACKNOWLEDGED',
        title: 'Incremento sostenido de frames perdidos',
        evidence: 'Pérdida reciente de frames: 1.45%.',
        firstTriggeredAtWallMs: now - 25_000,
        activatedAtWallMs: now - 22_000,
        acknowledgedAtWallMs: now - 15_000,
        recoveredAtWallMs: null,
        pendingSinceMonoMs: 0,
        lastUpdatedWallMs: now,
        occurrences: 2,
      },
    ];
  } else {
    return null;
  }

  const frames: FrameHealthSnapshot = {
    targetFps: 30,
    frameBudgetMs: 33.33,
    activeFps: comm.authenticated ? fps : null,
    activeFpsQuality: comm.authenticated ? 'VALID' : 'UNKNOWN',
    averageRenderTimeMs: comm.authenticated ? renderMs : null,
    renderBudgetUtilizationPercent: comm.authenticated ? Number(((renderMs / 33.33) * 100).toFixed(1)) : null,
    renderTimeQuality: comm.authenticated ? 'VALID' : 'UNKNOWN',
    renderingLag: {
      subsystem: 'rendering',
      skippedFrames: comm.authenticated ? (scenario === 'critical' ? 14 : 0) : null,
      totalFrames: comm.authenticated ? 18000 : null,
      cumulativeLossPercent: comm.authenticated ? (scenario === 'critical' ? 0.078 : 0) : null,
      windowSkippedDelta: comm.authenticated ? (scenario === 'critical' ? 4 : 0) : null,
      windowTotalDelta: comm.authenticated ? 60 : null,
      windowLossPercent: comm.authenticated ? (scenario === 'critical' ? 6.667 : 0) : null,
      quality: comm.authenticated ? 'VALID' : 'UNKNOWN',
      resetDetected: false,
    },
    encodingLag: {
      subsystem: 'encoding',
      skippedFrames: comm.authenticated ? (scenario === 'warning' ? 6 : 0) : null,
      totalFrames: comm.authenticated ? 18000 : null,
      cumulativeLossPercent: comm.authenticated ? (scenario === 'warning' ? 0.033 : 0) : null,
      windowSkippedDelta: comm.authenticated ? 0 : null,
      windowTotalDelta: comm.authenticated ? 60 : null,
      windowLossPercent: comm.authenticated ? 0 : null,
      quality: comm.authenticated ? 'VALID' : 'UNKNOWN',
      resetDetected: false,
    },
    streamOutputDrops: {
      subsystem: 'stream_output',
      skippedFrames: streamActive ? (scenario === 'critical' ? 42 : scenario === 'warning' ? 8 : 0) : null,
      totalFrames: streamActive ? 18000 : null,
      cumulativeLossPercent: streamActive ? (scenario === 'critical' ? 0.233 : scenario === 'warning' ? 0.044 : 0) : null,
      windowSkippedDelta: streamActive ? (scenario === 'critical' ? 12 : 0) : null,
      windowTotalDelta: streamActive ? 60 : null,
      windowLossPercent: streamActive ? (scenario === 'critical' ? 20.0 : 0) : null,
      quality: streamActive ? 'VALID' : 'UNKNOWN',
      resetDetected: false,
    },
    sessionId: 'lab-session',
    sampledAtMonotonicMs: 1000,
  };

  const health = aggregateOperationalHealth({
    obsConnectionState: comm.connectionState,
    obsSynchronized: comm.synchronized,
    streamActive,
    streamReconnecting,
    streamCongestion,
    bitrate,
    frames,
    graphicsEngineStatus: graphics.status,
    persistenceBlocked: graphics.recoveryBlocked,
    audio,
    hostAvailableMemoryGib: host.memoryAvailableGib,
    hostCpuTempC: host.cpuPackageTempC,
    hostAcOnline: host.acOnline,
    activeAlerts: alerts,
    nowWallMs: now,
  });

  return {
    syntheticLabLabel: label,
    sampledAtWallMs: now,
    health,
    communication: comm,
    bitrate,
    frames,
    audio,
    graphics,
    host,
    streamActive,
    streamReconnecting,
    streamCongestion,
    streamBytes: streamActive ? 450_000_000 : null,
    streamDurationMs: streamActive ? 600_000 : null,
    obsCpuPercent: comm.authenticated ? obsCpu : null,
    obsMemoryMb: comm.authenticated ? 482 : null,
    obsAvailableDiskSpaceMb: comm.authenticated ? 422_500 : null,
    activeAlerts: alerts,
    alertHistory: alerts,
    rawHistory: makeHistory(obsCpu, bitrate.instantKbps, fps),
    incidents: [
      { id: 'lab-1', wallMs: now - 60_000, timestamp: new Date(now - 60_000).toISOString(), category: 'OBS_SESSION', severity: 'INFO', summary: 'Sesión sintética de laboratorio inicializada (sin conexión a producción).' },
      ...alerts.map((a, i) => ({
        id: `lab-a-${i}`,
        wallMs: a.firstTriggeredAtWallMs,
        timestamp: new Date(a.firstTriggeredAtWallMs).toISOString(),
        category: 'ALERT' as const,
        severity: a.severity,
        summary: `${a.title}: ${a.evidence}`,
      })),
    ],
    telemetryMemoryBytes: 8192,
  };
}

export class TelemetryEngine {
  private static instance: TelemetryEngine;

  private readonly alertEngine = new AlertEngine();
  private readonly historyStore = new TelemetryHistoryStore();
  private readonly listeners = new Set<TelemetryListener>();

  private timer: ReturnType<typeof setInterval> | null = null;
  private sampleInFlight = false;
  private graphicsPollInFlight: Promise<GraphicsEngineHealthView> | null = null;
  private healthPollSeq = 0;
  private missionControlVisible = false;
  private tickCount = 0;
  private lastGraphics: GraphicsEngineHealthView = { ...EMPTY_GRAPHICS };
  private lastHost: HostTelemetryView = { ...EMPTY_HOST };
  private lastHostSampleMonoMs: number | null = null;
  private lastBroadcastState = '';
  private lastCommState = '';
  private lastVisibilityReconcileKey: string | null = null;
  private visibilityReconcileAttempts = new Map<string, number>();
  private syntheticScenario: string | null = null;
  private latestSnapshot: MissionControlSnapshot;

  constructor() {
    // 08.1.B / 09A.2 — Compile-time guard: synthetic Mission Control scenarios are statically tree-shaken from production builds.
    if (typeof __OBS_MASTER_ALLOW_LAB_SIMULATIONS__ !== 'undefined' && __OBS_MASTER_ALLOW_LAB_SIMULATIONS__ && typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const labOptIn = params.get('obsLabMode') === '1';
      const scenario = labOptIn ? params.get('mcScenario') : null;
      if (scenario) {
        this.syntheticScenario = scenario;
      }
    }
    this.latestSnapshot = this.buildLiveSnapshot();
  }

  public static getInstance(): TelemetryEngine {
    if (!TelemetryEngine.instance) {
      TelemetryEngine.instance = new TelemetryEngine();
    }
    return TelemetryEngine.instance;
  }

  public setMissionControlVisible(visible: boolean): void {
    this.missionControlVisible = visible;
  }

  public getDebugLifecycleStats() {
    return {
      listenerCount: this.listeners.size,
      timerActive: this.timer !== null,
      missionControlVisible: this.missionControlVisible,
      sampleInFlight: this.sampleInFlight,
      healthPollSeq: this.healthPollSeq,
    };
  }

  /**
   * Forces an immediate, single-flight fresh health validation of the Graphics Engine
   * (used by Broadcast Guardian before requesting and before confirming START_STREAM).
   */
  public async revalidateGraphicsEngineNow(): Promise<GraphicsEngineHealthView> {
    if (this.syntheticScenario) return this.getSnapshot().graphics;
    if (this.graphicsPollInFlight) {
      await this.graphicsPollInFlight;
    }
    const fresh = await this.pollGraphicsEngineHealth();
    this.latestSnapshot = this.buildLiveSnapshot(Date.now());
    this.emit();
    return fresh;
  }

  public subscribe(listener: TelemetryListener): () => void {
    this.listeners.add(listener);
    listener(this.getSnapshot());
    if (!this.timer && !this.syntheticScenario) {
      this.start();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stop();
      }
    };
  }

  public start(): void {
    if (this.timer || this.syntheticScenario) return;
    void this.collectOnce();
    this.timer = setInterval(() => {
      this.tickCount += 1;
      // When Mission Control UI is hidden, halve sampling frequency (4 s) while preserving background health & alerts
      if (!this.missionControlVisible && this.tickCount % 2 !== 0) return;
      void this.collectOnce();
    }, 2000);
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public getSnapshot(): MissionControlSnapshot {
    if (typeof __OBS_MASTER_ALLOW_LAB_SIMULATIONS__ !== 'undefined' && __OBS_MASTER_ALLOW_LAB_SIMULATIONS__ && this.syntheticScenario) {
      const synthetic = buildSyntheticLabSnapshot(this.syntheticScenario);
      if (synthetic) return synthetic;
    }
    // 09H: Always re-evaluate monotonic freshness on read so an expired cached READY immediately surfaces as UNKNOWN!
    const evalGfx = evaluateGraphicsHealthFreshness(this.lastGraphics, nowMonotonicMs(), Date.now());
    const effectiveGraphics: GraphicsEngineHealthView = {
      ...this.lastGraphics,
      status: evalGfx.effectiveStatus,
      stale: evalGfx.stale,
      freshnessMs: evalGfx.freshnessMs,
      statusReason: evalGfx.reason,
    };
    if (
      effectiveGraphics.status !== this.latestSnapshot.graphics.status
      || effectiveGraphics.stale !== this.latestSnapshot.graphics.stale
      || effectiveGraphics.freshnessMs !== this.latestSnapshot.graphics.freshnessMs
    ) {
      return {
        ...this.latestSnapshot,
        graphics: effectiveGraphics,
      };
    }
    return this.latestSnapshot;
  }

  public acknowledgeAlert(ruleId: string): boolean {
    if (this.syntheticScenario) return false;
    const ok = this.alertEngine.acknowledge(ruleId);
    if (ok) {
      this.historyStore.recordIncident('ALERT', 'INFO', `Alerta reconocida por el operador: ${ruleId}`);
      this.latestSnapshot = this.buildLiveSnapshot();
      this.emit();
    }
    return ok;
  }

  public async exportSanitizedIncident(): Promise<SanitizedIncidentBundle> {
    const snap = this.getSnapshot();
    return await buildSanitizedIncidentBundle({
      appVersion: '4.2.0-rc.6',
      health: snap.health,
      rawSamples: snap.rawHistory,
      aggregatedBuckets: this.historyStore.getAggregatedBuckets(),
      alerts: [...snap.activeAlerts, ...snap.alertHistory.filter((a) => a.state === 'RECOVERED')],
      incidents: snap.incidents,
      communicationDiagnostics: snap.communication as unknown as Record<string, unknown>,
      graphicsHealth: snap.graphics.rawPayload ?? {
        service: 'graphics-engine',
        status: snap.graphics.status,
        instanceId: snap.graphics.instanceId,
        persistenceStatus: snap.graphics.persistenceStatus,
        publishedRevision: snap.graphics.publishedRevision,
        sseClients: snap.graphics.sseClients,
      },
      systemHealth: snap.host.rawPayload ?? {
        platform: snap.host.platform,
        arch: snap.host.arch,
        cpuUsagePercent: snap.host.cpuUsagePercent,
        memoryAvailableGib: snap.host.memoryAvailableGib,
        gpus: snap.host.gpus,
      },
      operatorAuditTrail: broadcastGuardian.getAuditTrail() as unknown as Array<Record<string, unknown>>,
    });
  }

  /**
   * Single-flight collection tick (reuses OBS state without duplicating OBS polling).
   */
  public async collectOnce(): Promise<MissionControlSnapshot> {
    if (this.syntheticScenario) return this.getSnapshot();
    if (this.sampleInFlight) return this.latestSnapshot;

    this.sampleInFlight = true;
    try {
      await Promise.all([
        this.pollGraphicsEngineHealth(),
        this.pollHostTelemetry(),
      ]);

      const nowWallMs = Date.now();
      const nowMonoMs = nowMonotonicMs();
      const obsDiag = obsService.getDiagnostics();
      const obsStatus = obsService.getStatus();
      const obsGraph = obsService.getReconciledGraph();
      const obsTel = obsService.getTelemetrySnapshot();
      const verifiedStreamActive = obsDiag.authenticated && obsGraph.streamActive === true;

      const maxWindowLoss = Math.max(
        obsTel.frames.renderingLag.windowLossPercent ?? 0,
        obsTel.frames.encodingLag.windowLossPercent ?? 0,
        obsTel.frames.streamOutputDrops.windowLossPercent ?? 0,
      );
      const hasWindowLoss = [
        obsTel.frames.renderingLag.windowLossPercent,
        obsTel.frames.encodingLag.windowLossPercent,
        obsTel.frames.streamOutputDrops.windowLossPercent,
      ].some((v) => v !== null);

      const mutedWhileOnAir = verifiedStreamActive
        ? obsTel.audio.sources.filter((s) => s.existsInObs && s.muted === true).map((s) => s.sourceName)
        : [];
      const silenceSources = obsTel.audio.sources.filter((s) => s.prolongedSilenceDetected).map((s) => s.sourceName);
      const clippingSources = obsTel.audio.sources.filter((s) => s.clippingDetected).map((s) => s.sourceName);

      const transitions = this.alertEngine.evaluate({
        nowMonoMs,
        nowWallMs,
        obsConnectionState: obsDiag.connectionState,
        streamActive: verifiedStreamActive,
        streamReconnecting: obsTel.streamReconnecting,
        streamCongestion: obsTel.streamCongestion,
        bitrateKbps: obsTel.bitrate.instantKbps,
        bitrateQuality: obsTel.bitrate.quality,
        targetFps: obsTel.frames.targetFps,
        activeFps: obsTel.frames.activeFps,
        averageRenderTimeMs: obsTel.frames.averageRenderTimeMs,
        windowFrameLossPercent: hasWindowLoss ? maxWindowLoss : null,
        graphicsEngineStatus: evaluateGraphicsHealthFreshness(this.lastGraphics, nowMonoMs, nowWallMs).effectiveStatus,
        persistenceBlocked: this.lastGraphics.recoveryBlocked,
        cpuTempC: this.lastHost.cpuPackageTempC,
        availableMemoryGib: this.lastHost.memoryAvailableGib,
        acOnline: this.lastHost.acOnline,
        diskAvailableGib: this.lastHost.diskAvailableGib,
        audioMutedWhileOnAir: mutedWhileOnAir,
        audioProlongedSilenceSources: silenceSources,
        audioClippingSources: clippingSources,
      });

      for (const tr of transitions) {
        this.historyStore.recordIncident(
          tr.state === 'RECOVERED' ? 'RECOVERY' : 'ALERT',
          tr.state === 'RECOVERED' ? 'INFO' : tr.severity,
          `${tr.state === 'RECOVERED' ? 'Recuperado' : 'Alerta'}: ${tr.title} (${tr.evidence})`,
          nowWallMs,
        );
      }

      if (obsDiag.connectionState !== this.lastCommState) {
        if (this.lastCommState) {
          this.historyStore.recordIncident('STATE_CHANGE', 'INFO', `OBS WebSocket: ${this.lastCommState} -> ${obsDiag.connectionState}`, nowWallMs);
        }
        this.lastCommState = obsDiag.connectionState;
      }

      this.historyStore.pushSample({
        wallMs: nowWallMs,
        timeLabel: new Date(nowWallMs).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
        obsCpuPercent: obsDiag.authenticated ? obsStatus.cpuUsagePercent : null,
        obsFps: obsTel.frames.activeFps,
        obsRenderTimeMs: obsTel.frames.averageRenderTimeMs,
        derivedBitrateKbps: obsTel.bitrate.quality === 'VALID' ? obsTel.bitrate.instantKbps : null,
        streamCongestion: obsTel.streamCongestion,
        renderLossPercent: obsTel.frames.renderingLag.cumulativeLossPercent,
        encodingLossPercent: obsTel.frames.encodingLag.cumulativeLossPercent,
        streamLossPercent: obsTel.frames.streamOutputDrops.cumulativeLossPercent,
        hostCpuPercent: this.lastHost.cpuUsagePercent,
        hostAvailableMemoryGib: this.lastHost.memoryAvailableGib,
        hostCpuTempC: this.lastHost.cpuPackageTempC,
        graphicsLatencyMs: this.lastGraphics.httpLatencyMs,
      });

      this.latestSnapshot = this.buildLiveSnapshot(nowWallMs);

      if (this.latestSnapshot.health.broadcastState !== this.lastBroadcastState) {
        if (this.lastBroadcastState) {
          this.historyStore.recordIncident(
            'OBS_SESSION',
            'INFO',
            `Estado operacional: ${this.lastBroadcastState} -> ${this.latestSnapshot.health.broadcastState}`,
            nowWallMs,
          );
        }
        this.lastBroadcastState = this.latestSnapshot.health.broadcastState;
      }

      this.emit();
      return this.latestSnapshot;
    } finally {
      this.sampleInFlight = false;
    }
  }

  private pollGraphicsEngineHealth(): Promise<GraphicsEngineHealthView> {
    if (this.graphicsPollInFlight) return this.graphicsPollInFlight;
    const seq = ++this.healthPollSeq;
    const task = (async (): Promise<GraphicsEngineHealthView> => {
      if (typeof fetch !== 'function') return this.lastGraphics;
      const t0 = nowMonotonicMs();
      const prevStatus = this.lastGraphics.status;
      const prevInstanceId = this.lastGraphics.instanceId;
      const prevDataDirHash = this.lastGraphics.dataDirHash ?? null;

      const commitGraphics = (next: GraphicsEngineHealthView): GraphicsEngineHealthView => {
        // Out-of-order late response guard: discard stale HTTP responses superseded by a newer poll
        if (seq !== this.healthPollSeq) return this.lastGraphics;
        if (prevStatus === 'READY' && next.status !== 'READY') {
          broadcastGuardian.invalidateAllConfirmations();
        }
        this.lastGraphics = next;
        return next;
      };

      try {
        const res = await fetch('/api/station/health', { cache: 'no-store', signal: AbortSignal.timeout(1500) });
        const nowMono = nowMonotonicMs();
        const nowWall = Date.now();
        const latencyMs = Number((nowMono - t0).toFixed(2));
        if (!res.ok) {
          return commitGraphics({
            ...EMPTY_GRAPHICS,
            reachable: true,
            status: 'DEGRADED',
            httpLatencyMs: latencyMs,
            lastSampleWallMs: nowWall,
            lastSampleMonoMs: nowMono,
            freshnessMs: 0,
            stale: false,
            statusReason: `HTTP_ERROR_${res.status}`,
          });
        }

        let data: Record<string, any>;
        try {
          const parsed = await res.json();
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('non-object');
          }
          data = parsed as Record<string, any>;
        } catch {
          return commitGraphics({
            ...EMPTY_GRAPHICS,
            reachable: true,
            status: 'UNKNOWN',
            httpLatencyMs: latencyMs,
            lastSampleWallMs: nowWall,
            lastSampleMonoMs: nowMono,
            freshnessMs: 0,
            stale: false,
            statusReason: 'MALFORMED_PAYLOAD',
          });
        }

        const service = typeof data.service === 'string' ? data.service : null;
        const mode = typeof data.mode === 'string' && data.mode.trim() ? data.mode.trim() : null;
        const protocolVersion = typeof data.protocolVersion === 'number' && Number.isInteger(data.protocolVersion) ? data.protocolVersion : null;
        const instanceId = typeof data.instanceId === 'string' && data.instanceId.trim() ? data.instanceId.trim() : null;
        const version = data.version === undefined ? null : (typeof data.version === 'string' && data.version.trim() ? data.version.trim() : '__INVALID__');
        const liveness = typeof data.liveness === 'boolean' ? data.liveness : null;
        const readiness = typeof data.readiness === 'boolean' ? data.readiness : null;
        const okFlag = typeof data.ok === 'boolean' ? data.ok : null;
        const uptimeValid = (typeof data.uptime === 'number' && Number.isFinite(data.uptime) && data.uptime >= 0);
        const startedAtValid = (typeof data.startedAt === 'string' && Number.isFinite(Date.parse(data.startedAt)));

        // Coherent data-directory profile & session epoch checks (09H-R1):
        // Real desktop v1 engine emits dataDirHash (non-empty hex) and epoch (string | null).
        // When present, invalid types or intra-instance profile drift are rejected conservatively.
        const dataDirHashValid =
          data.dataDirHash === undefined
          || (typeof data.dataDirHash === 'string' && data.dataDirHash.trim().length > 0);
        const dataDirHash =
          typeof data.dataDirHash === 'string' && data.dataDirHash.trim().length > 0
            ? data.dataDirHash.trim()
            : null;
        const epochValid =
          data.epoch === undefined
          || data.epoch === null
          || (typeof data.epoch === 'string' && data.epoch.trim().length > 0);
        const epoch =
          typeof data.epoch === 'string' && data.epoch.trim().length > 0
            ? data.epoch.trim()
            : null;
        const storageMetricsValid =
          (data.publishedRevision === undefined || (typeof data.publishedRevision === 'number' && Number.isInteger(data.publishedRevision) && data.publishedRevision >= 0))
          && (data.pendingWrites === undefined || (typeof data.pendingWrites === 'number' && Number.isInteger(data.pendingWrites) && data.pendingWrites >= 0));
        const dataDirContradiction = Boolean(
          prevInstanceId && instanceId && prevInstanceId === instanceId
          && prevDataDirHash && dataDirHash && prevDataDirHash !== dataDirHash,
        );

        // Strict persistence & recovery separation (09H-R1):
        // Separate missing/malformed/contradictory recovery fields (UNKNOWN, blocking start)
        // from explicit confirmed storage lockout (RECOVERY_LOCKED -> recoveryBlocked = true).
        // NEVER declare RECOVERY_LOCKED without explicit server evidence.
        const persistenceStatusRaw =
          typeof data.persistenceStatus === 'string' && data.persistenceStatus.trim().length > 0
            ? data.persistenceStatus.trim()
            : null;
        const persistenceStatus = persistenceStatusRaw ?? 'UNKNOWN';
        const persistenceRecognized =
          persistenceStatus === 'OK' || persistenceStatus === 'CORRUPT' || persistenceStatus === 'RECOVERY_LOCKED';

        const recoveryStatusStr =
          typeof data.recoveryStatus === 'string' && data.recoveryStatus.trim().length > 0
            ? data.recoveryStatus.trim()
            : null;
        const recoveryBlockedFieldInvalid =
          data.recoveryBlocked !== undefined && typeof data.recoveryBlocked !== 'boolean';
        const recoveryStatusClean = recoveryStatusStr === 'CLEAN' || recoveryStatusStr === 'RECOVERED';
        const recoveryStatusExplicitFault = recoveryStatusStr !== null && !recoveryStatusClean;
        const recoveryContractMissing = data.recoveryStatus === undefined || data.recoveryStatus === null;
        const recoveryContractMalformed =
          (!recoveryContractMissing && recoveryStatusStr === null) || recoveryBlockedFieldInvalid;
        const recoveryContractContradictory =
          (data.recoveryBlocked === true && recoveryStatusClean)
          || (data.recoveryBlocked === false && recoveryStatusExplicitFault)
          || (persistenceStatus === 'RECOVERY_LOCKED' && recoveryStatusClean);

        const recoveryBlocked =
          !recoveryContractMissing
          && !recoveryContractMalformed
          && !recoveryContractContradictory
          && (
            data.recoveryBlocked === true
            || recoveryStatusExplicitFault
            || persistenceStatus === 'RECOVERY_LOCKED'
          );
        const recoveryAction = recoveryStatusStr ?? 'UNKNOWN';

        const statusRaw = typeof data.status === 'string' ? data.status : 'UNKNOWN';
        let status: GraphicsEngineHealthView['status'] = 'UNKNOWN';
        let statusReason = 'OK';

        if (service !== EXPECTED_GRAPHICS_SERVICE_NAME) {
          status = 'UNKNOWN';
          statusReason = 'SERVICE_IDENTITY_MISMATCH';
        } else if (protocolVersion !== EXPECTED_GRAPHICS_PROTOCOL_VERSION) {
          status = 'UNKNOWN';
          statusReason = 'PROTOCOL_INCOMPATIBLE';
        } else if (!instanceId) {
          status = 'UNKNOWN';
          statusReason = 'INSTANCE_ID_MISSING';
        } else if (mode !== 'desktop') {
          status = 'UNKNOWN';
          statusReason = 'MODE_INCOMPATIBLE';
        } else if (version !== PRODUCT_IDENTITY.technicalVersion) {
          status = 'UNKNOWN';
          statusReason = 'VERSION_INCOMPATIBLE';
        } else if (!uptimeValid || !startedAtValid) {
          status = 'UNKNOWN';
          statusReason = 'INVALID_HEALTH_TIMESTAMPS';
        } else if (!dataDirHashValid || dataDirContradiction) {
          status = 'UNKNOWN';
          statusReason = dataDirContradiction ? 'DATA_DIR_SESSION_CONTRADICTION' : 'DATA_DIR_HASH_INVALID';
        } else if (!epochValid || !storageMetricsValid) {
          status = 'UNKNOWN';
          statusReason = !epochValid ? 'SESSION_EPOCH_INVALID' : 'INVALID_STORAGE_METRICS';
        } else if (recoveryContractMissing || recoveryContractMalformed || recoveryContractContradictory) {
          status = 'UNKNOWN';
          statusReason = recoveryContractContradictory
            ? 'RECOVERY_CONTRACT_CONTRADICTION'
            : recoveryContractMalformed
              ? 'RECOVERY_STATUS_INVALID'
              : 'RECOVERY_STATUS_UNKNOWN';
        } else if (!persistenceRecognized) {
          status = 'UNKNOWN';
          statusReason = 'PERSISTENCE_STATUS_UNKNOWN';
        } else if (recoveryBlocked || persistenceStatus !== 'OK') {
          status = 'DEGRADED';
          statusReason = recoveryBlocked ? `RECOVERY_BLOCKED_${recoveryAction}` : `PERSISTENCE_${persistenceStatus}`;
        } else if (okFlag === null || liveness === null || readiness === null) {
          status = 'UNKNOWN';
          statusReason = okFlag === null ? 'HEALTH_OK_INVALID' : 'HEALTH_PROBES_INVALID';
        } else if (statusRaw === 'DEGRADED' || liveness !== true || readiness !== true || okFlag !== true) {
          status = statusRaw === 'OFFLINE' ? 'OFFLINE' : 'DEGRADED';
          statusReason = statusRaw === 'DEGRADED' ? 'ENGINE_REPORTED_DEGRADED' : 'NOT_READY_OR_LIVENESS_FALSE';
        } else if (statusRaw === 'READY') {
          status = 'READY';
          statusReason = 'OK';
        } else {
          status = 'UNKNOWN';
          statusReason = `UNEXPECTED_STATUS_${statusRaw}`;
        }

        const instanceChanged = Boolean(prevInstanceId && instanceId && prevInstanceId !== instanceId);
        const dataDirChanged = Boolean(prevDataDirHash && dataDirHash && prevDataDirHash !== dataDirHash);
        if (instanceChanged || dataDirChanged) {
          broadcastGuardian.invalidateAllConfirmations();
          this.lastVisibilityReconcileKey = null;
          this.historyStore.recordIncident(
            'STATE_CHANGE',
            'WARNING',
            instanceChanged
              ? `Instancia de Graphics Engine cambiada (${prevInstanceId} -> ${instanceId}); confirmaciones invalidadas y visibilidad en revalidación.`
              : `Perfil de datos de Graphics Engine cambiado (${prevDataDirHash} -> ${dataDirHash}); confirmaciones invalidadas.`,
            nowWall,
          );
        }

        const committed = commitGraphics({
          reachable: true,
          status,
          service,
          mode,
          liveness,
          readiness,
          instanceId,
          dataDirHash,
          epoch,
          protocolVersion,
          version: version === '__INVALID__' ? null : version,
          uptimeSeconds: typeof data.uptime === 'number' && Number.isFinite(data.uptime) ? data.uptime : null,
          httpLatencyMs: latencyMs,
          sseClients: typeof data.sseClients === 'number' ? data.sseClients : null,
          activeClients: typeof data.activeClients === 'number' ? data.activeClients : null,
          publishedRevision: typeof data.publishedRevision === 'number' ? data.publishedRevision : null,
          persistenceStatus,
          recoveryBlocked,
          recoveryAction,
          pendingWrites: typeof data.pendingWrites === 'number' ? data.pendingWrites : null,
          lastSampleWallMs: nowWall,
          lastSampleMonoMs: nowMono,
          freshnessMs: 0,
          stale: false,
          statusReason,
          instanceChanged,
          rawPayload: data,
        });

        // B01-RC2-001 / 09H: Self-heal engine visibility state ONLY when engine genuinely drifted or changed instance,
        // avoiding duplicate POSTs racing right after App.tsx's own obs_graph_reconciled / obs_evidence_renewed report.
        if (committed.status === 'READY' && seq === this.healthPollSeq) {
          const obsDiag = obsService.getDiagnostics();
          const obsFresh =
            obsDiag.connectionState === 'READY'
            && obsDiag.operationallyReady
            && obsDiag.graphComplete
            && obsDiag.stateFreshnessMs !== null
            && obsDiag.stateFreshnessMs <= 10_000;
          const ev = data.visibilityEvidence && typeof data.visibilityEvidence === 'object' ? data.visibilityEvidence : {};
          const engineOutOfSync =
            data.visibilityState !== 'OBS_VISIBILITY_CONFIRMED'
            || data.obsControlConnected !== true
            || ev.clientSessionId !== obsDiag.clientSessionId
            || ev.connectionGeneration !== obsDiag.connectionGeneration;
          const recentAppSync =
            obsDiag.lastVisibilitySync !== null
            && obsDiag.lastVisibilitySync.clientSessionId === obsDiag.clientSessionId
            && obsDiag.lastVisibilitySync.generation === obsDiag.connectionGeneration
            && obsDiag.lastVisibilitySync.visibilityState === 'OBS_VISIBILITY_CONFIRMED'
            && Number.isFinite(Date.parse(obsDiag.lastVisibilitySync.at))
            && (nowWall - Date.parse(obsDiag.lastVisibilitySync.at)) < 2500;
          const reconcileKey = `${committed.instanceId ?? 'unknown'}:${obsDiag.clientSessionId}:${obsDiag.connectionGeneration}`;
          if (obsFresh && engineOutOfSync && (instanceChanged || !recentAppSync) && this.lastVisibilityReconcileKey !== reconcileKey) {
            this.lastVisibilityReconcileKey = reconcileKey;
            const prevAttempts = this.visibilityReconcileAttempts.get(reconcileKey) ?? 0;
            this.visibilityReconcileAttempts.set(reconcileKey, prevAttempts + 1);
            if (this.visibilityReconcileAttempts.size > 16) {
              const oldestKey = this.visibilityReconcileAttempts.keys().next().value;
              if (oldestKey) this.visibilityReconcileAttempts.delete(oldestKey);
            }
            const st = obsService.getStatus();
            const verifiedSourceCount = st.scenes.reduce((sum, sc) => sum + sc.sources.length, 0);
            const visSeq = obsService.nextVisibilitySequence();
            void SharedStation.reportObsVisibility({
              visibilityState: 'OBS_VISIBILITY_CONFIRMED',
              obsConnected: true,
              clientSessionId: obsDiag.clientSessionId,
              clientSessionStartedAt: obsDiag.clientSessionStartedAt,
              connectionGeneration: obsDiag.connectionGeneration,
              sequence: visSeq,
              reason: 'engine_health_resync',
              programScene: st.currentProgramScene ?? null,
              verifiedSourceCount,
              reconciled: true,
            }).then((syncRes) => {
              if (!syncRes.ok && !syncRes.superseded) {
                const definitiveClientRejection = syncRes.httpStatus >= 400 && syncRes.httpStatus < 500;
                if (definitiveClientRejection) {
                  this.historyStore.recordIncident(
                    'STATE_CHANGE',
                    'WARNING',
                    `Visibilidad rechazada definitivamente por el motor (HTTP ${syncRes.httpStatus}, ${syncRes.code ?? 'REJECTED'}); sin reintentos automáticos hasta cambio de sesión/generación.`,
                  );
                } else if ((this.visibilityReconcileAttempts.get(reconcileKey) ?? 0) < 3) {
                  this.lastVisibilityReconcileKey = null;
                }
              }
              obsService.recordVisibilitySyncResult({
                ok: syncRes.ok,
                httpStatus: syncRes.httpStatus,
                code: syncRes.code,
                error: syncRes.error,
                superseded: syncRes.superseded,
                visibilityState: 'OBS_VISIBILITY_CONFIRMED',
                obsConnected: true,
                clientSessionId: obsDiag.clientSessionId,
                generation: obsDiag.connectionGeneration,
                sequence: visSeq,
                reason: 'engine_health_resync',
                attempts: syncRes.attempts,
                at: new Date().toISOString(),
              });
            });
          }
        }
        return committed;
      } catch (err: any) {
        const nowMono = nowMonotonicMs();
        const nowWall = Date.now();
        const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        return commitGraphics({
          ...EMPTY_GRAPHICS,
          reachable: false,
          status: 'OFFLINE',
          httpLatencyMs: Number((nowMono - t0).toFixed(2)),
          lastSampleWallMs: nowWall,
          lastSampleMonoMs: nowMono,
          freshnessMs: 0,
          stale: false,
          statusReason: isTimeout ? 'HEALTH_TIMEOUT' : 'FETCH_OFFLINE',
        });
      }
    })();
    this.graphicsPollInFlight = task;
    void task.finally(() => {
      if (this.graphicsPollInFlight === task) {
        this.graphicsPollInFlight = null;
      }
    });
    return task;
  }

  private async pollHostTelemetry(): Promise<void> {
    if (typeof window === 'undefined') return;
    const bridge = (window as unknown as { obsMasterSecurity?: { getHostTelemetry?: () => Promise<Record<string, any>> } }).obsMasterSecurity;
    if (!bridge || typeof bridge.getHostTelemetry !== 'function') {
      return;
    }
    try {
      const raw = await bridge.getHostTelemetry();
      if (!raw || typeof raw !== 'object') return;
      this.lastHost = {
        supported: true,
        platform: String(raw.platform || 'unknown'),
        arch: String(raw.arch || 'unknown'),
        cpuUsagePercent: typeof raw.cpu?.usagePercent === 'number' ? raw.cpu.usagePercent : null,
        cpuQuality: String(raw.cpu?.quality || 'UNKNOWN'),
        logicalCpuCount: typeof raw.cpu?.logicalCpuCount === 'number' ? raw.cpu.logicalCpuCount : null,
        memoryTotalBytes: typeof raw.memory?.totalBytes === 'number' ? raw.memory.totalBytes : null,
        memoryAvailableBytes: typeof raw.memory?.availableBytes === 'number' ? raw.memory.availableBytes : null,
        memoryAvailableGib: bytesToGib(raw.memory?.availableBytes),
        swapTotalBytes: typeof raw.memory?.swapTotalBytes === 'number' ? raw.memory.swapTotalBytes : null,
        swapUsedBytes: typeof raw.memory?.swapUsedBytes === 'number' ? raw.memory.swapUsedBytes : null,
        electronRssMb: bytesToMb(raw.memory?.electronProcessRssBytes),
        diskAvailableGib: bytesToGib(raw.disk?.availableBytes),
        diskQuality: String(raw.disk?.quality || 'UNKNOWN'),
        uptimeSeconds: typeof raw.uptimeSeconds === 'number' ? raw.uptimeSeconds : null,
        cpuPackageTempC: typeof raw.sensors?.cpuPackageTempC?.value === 'number' ? raw.sensors.cpuPackageTempC.value : null,
        cpuTempQuality: String(raw.sensors?.cpuPackageTempC?.quality || 'UNSUPPORTED'),
        gpuTempC: typeof raw.sensors?.gpuTempC?.value === 'number' ? raw.sensors.gpuTempC.value : null,
        ssdTempC: typeof raw.sensors?.ssdTempC?.value === 'number' ? raw.sensors.ssdTempC.value : null,
        fanRpm: typeof raw.sensors?.fanRpm?.value === 'number' ? raw.sensors.fanRpm.value : null,
        acOnline: typeof raw.power?.acOnline?.value === 'boolean' ? raw.power.acOnline.value : null,
        acQuality: String(raw.power?.acOnline?.quality || 'UNSUPPORTED'),
        batteryPercent: typeof raw.power?.batteryPercent?.value === 'number' ? raw.power.batteryPercent.value : null,
        batteryStatus: typeof raw.power?.batteryStatus?.value === 'string' ? raw.power.batteryStatus.value : null,
        gpus: Array.isArray(raw.gpus) ? raw.gpus : [],
        networkInterfaces: Array.isArray(raw.networkInterfaces) ? raw.networkInterfaces : [],
        rawPayload: raw,
      };
    } catch {
      // Keep previous/unsupported state safely
    }
  }

  private buildLiveSnapshot(nowWallMs = Date.now()): MissionControlSnapshot {
    const comm = obsService.getDiagnostics();
    const obsStatus = obsService.getStatus();
    const obsGraph = obsService.getReconciledGraph();
    const obsTel = obsService.getTelemetrySnapshot();
    const activeAlerts = this.alertEngine.getActiveAlerts();
    // 09F-R1: NEVER coerce null streamActive to false; preserve null as UNKNOWN when not confirmed by OBS.
    const streamActive = comm.authenticated && obsGraph.streamActive !== null ? obsGraph.streamActive : null;

    const evalGfx = evaluateGraphicsHealthFreshness(this.lastGraphics, nowMonotonicMs(), nowWallMs);
    const effectiveGraphics: GraphicsEngineHealthView = {
      ...this.lastGraphics,
      status: evalGfx.effectiveStatus,
      stale: evalGfx.stale,
      freshnessMs: evalGfx.freshnessMs,
      statusReason: evalGfx.reason,
    };

    const health = aggregateOperationalHealth({
      obsConnectionState: comm.connectionState,
      obsSynchronized: comm.synchronized,
      streamActive,
      streamReconnecting: obsTel.streamReconnecting,
      streamCongestion: obsTel.streamCongestion,
      bitrate: obsTel.bitrate,
      frames: obsTel.frames,
      graphicsEngineStatus: effectiveGraphics.status,
      persistenceBlocked: effectiveGraphics.recoveryBlocked,
      audio: obsTel.audio,
      hostAvailableMemoryGib: this.lastHost.memoryAvailableGib,
      hostCpuTempC: this.lastHost.cpuPackageTempC,
      hostAcOnline: this.lastHost.acOnline,
      activeAlerts,
      nowWallMs,
    });

    return {
      syntheticLabLabel: null,
      sampledAtWallMs: nowWallMs,
      health,
      communication: comm,
      bitrate: obsTel.bitrate,
      frames: obsTel.frames,
      audio: obsTel.audio,
      graphics: effectiveGraphics,
      host: { ...this.lastHost },
      streamActive,
      streamReconnecting: obsTel.streamReconnecting,
      streamCongestion: obsTel.streamCongestion,
      streamBytes: obsTel.streamBytes,
      streamDurationMs: obsTel.streamDurationMs,
      obsCpuPercent: comm.authenticated ? obsStatus.cpuUsagePercent : null,
      obsMemoryMb: comm.authenticated ? obsStatus.memoryUsageMb : null,
      obsAvailableDiskSpaceMb: obsTel.availableDiskSpaceMb,
      activeAlerts,
      alertHistory: this.alertEngine.getAlertHistory(),
      rawHistory: this.historyStore.getRawSamples(),
      incidents: this.historyStore.getIncidents(),
      telemetryMemoryBytes: this.historyStore.getEstimatedMemoryBytes(),
    };
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch { /* isolate UI listener errors */ }
    }
  }
}

export const telemetryEngine = TelemetryEngine.getInstance();
