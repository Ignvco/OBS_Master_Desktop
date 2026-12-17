/**
 * OBS MASTER V5.0 — Unified Operational Health Aggregator (Checkpoint 05.13).
 *
 * Separates domain health across 8 subsystems:
 *   OBS_HEALTH, STREAM_HEALTH, GRAPHICS_HEALTH, AUDIO_HEALTH,
 *   HOST_HEALTH, NETWORK_HEALTH, PERSISTENCE_HEALTH, COMMUNICATION_HEALTH
 *
 * Guarantees:
 * - Unsupported optional metrics (e.g. unprivileged GPU utilization, SonoBus transport)
 *   NEVER degrade the overall station to CRITICAL.
 * - ON AIR is derived strictly from confirmed OBS `streamActive === true`, never local flags.
 * - Explicitly discloses that YouTube ingest health cannot be independently verified from OBS alone.
 */

import type { AlertRecord } from './alertEngine.ts';
import type { BitrateSnapshot } from './bitrateEngine.ts';
import type { FrameHealthSnapshot } from './frameHealthEngine.ts';
import type { AudioHealthSnapshot } from './audioHealthEngine.ts';

export type DomainHealthStatus = 'HEALTHY' | 'WARNING' | 'CRITICAL' | 'UNKNOWN' | 'OFFLINE';

export type BroadcastOperationalState =
  | 'READY'
  | 'OFF AIR'
  | 'ON AIR'
  | 'RECONNECTING'
  | 'DEGRADED'
  | 'STATE UNKNOWN';

export interface DomainHealthEntry {
  domain:
    | 'OBS_HEALTH'
    | 'STREAM_HEALTH'
    | 'GRAPHICS_HEALTH'
    | 'AUDIO_HEALTH'
    | 'HOST_HEALTH'
    | 'NETWORK_HEALTH'
    | 'PERSISTENCE_HEALTH'
    | 'COMMUNICATION_HEALTH';
  status: DomainHealthStatus;
  summary: string;
}

export interface UnifiedHealthReport {
  overallStatus: DomainHealthStatus;
  broadcastState: BroadcastOperationalState;
  domains: Record<DomainHealthEntry['domain'], DomainHealthEntry>;
  youtubeVerificationDisclaimer: string;
  evaluatedAtWallMs: number;
}

export interface HealthAggregatorInput {
  obsConnectionState: string;
  obsSynchronized: boolean;
  streamActive: boolean | null;
  streamReconnecting: boolean;
  streamCongestion: number | null;
  bitrate: BitrateSnapshot;
  frames: FrameHealthSnapshot;
  graphicsEngineStatus: 'READY' | 'DEGRADED' | 'OFFLINE' | 'UNKNOWN';
  persistenceBlocked: boolean;
  audio: AudioHealthSnapshot;
  hostAvailableMemoryGib: number | null;
  hostCpuTempC: number | null;
  hostAcOnline: boolean | null;
  activeAlerts: AlertRecord[];
  nowWallMs?: number;
}

export function aggregateOperationalHealth(input: HealthAggregatorInput): UnifiedHealthReport {
  const nowWallMs = input.nowWallMs ?? Date.now();
  const activeCritDomains = new Set(input.activeAlerts.filter((a) => a.severity === 'CRITICAL').map((a) => a.domain));
  const activeWarnDomains = new Set(input.activeAlerts.filter((a) => a.severity === 'WARNING').map((a) => a.domain));

  // 1. COMMUNICATION_HEALTH
  let commStatus: DomainHealthStatus = 'UNKNOWN';
  let commSummary = `Estado WebSocket: ${input.obsConnectionState}`;
  if (input.obsConnectionState === 'READY' && input.obsSynchronized) {
    commStatus = 'HEALTHY';
    commSummary = 'Conectado, autenticado y sincronizado con OBS';
  } else if (input.obsConnectionState === 'AUTH_FAILED' || input.obsConnectionState === 'INCOMPATIBLE') {
    commStatus = 'CRITICAL';
    commSummary = `Fallo permanente de protocolo/credenciales (${input.obsConnectionState})`;
  } else if (input.obsConnectionState === 'CIRCUIT_OPEN' || input.obsConnectionState === 'DEGRADED' || input.obsConnectionState === 'RECONNECTING') {
    commStatus = 'WARNING';
  } else if (input.obsConnectionState === 'DISCONNECTED') {
    commStatus = 'OFFLINE';
    commSummary = 'OBS Studio desconectado';
  }

  // 2. OBS_HEALTH (Render / Encoding / FPS)
  let obsStatus: DomainHealthStatus = 'UNKNOWN';
  let obsSummary = 'Sin métricas OBS confirmadas';
  if (commStatus === 'OFFLINE' || commStatus === 'CRITICAL') {
    obsStatus = 'OFFLINE';
    obsSummary = 'OBS no accesible';
  } else if (activeCritDomains.has('FRAME')) {
    obsStatus = 'CRITICAL';
    obsSummary = 'Degradación crítica de FPS o tiempo de renderización';
  } else if (activeWarnDomains.has('FRAME')) {
    obsStatus = 'WARNING';
    obsSummary = 'Advertencia de rendimiento en render/codificación OBS';
  } else if (input.frames.activeFpsQuality === 'VALID') {
    obsStatus = 'HEALTHY';
    obsSummary = `${input.frames.activeFps} FPS · render ${input.frames.averageRenderTimeMs ?? 'N/D'} ms`;
  }

  // 3. STREAM_HEALTH
  let streamStatus: DomainHealthStatus = 'UNKNOWN';
  let streamSummary = 'Estado de transmisión desconocido';
  if (commStatus === 'OFFLINE' || input.streamActive === null) {
    streamStatus = 'UNKNOWN';
    streamSummary = 'No confirmable sin conexión sincronizada a OBS';
  } else if (!input.streamActive) {
    streamStatus = 'HEALTHY';
    streamSummary = 'OFF AIR (confirmado por OBS)';
  } else if (input.streamReconnecting || activeCritDomains.has('STREAM')) {
    streamStatus = 'CRITICAL';
    streamSummary = 'ON AIR reconectando o degradado';
  } else if (activeWarnDomains.has('STREAM') || input.bitrate.quality === 'STALE' || input.bitrate.quality === 'ERROR') {
    streamStatus = 'WARNING';
    streamSummary = `ON AIR con advertencia (${input.bitrate.reason || 'revisar bitrate/salida'})`;
  } else if (input.bitrate.quality === 'WARMING_UP' || input.bitrate.quality === 'UNKNOWN') {
    // Essential data still warming up -> never claim HEALTHY prematurely
    streamStatus = 'UNKNOWN';
    streamSummary = 'ON AIR · esperando muestras válidas de bitrate';
  } else {
    streamStatus = 'HEALTHY';
    streamSummary = `ON AIR · ${input.bitrate.instantKbps} kbps derivados de OBS`;
  }

  // 4. GRAPHICS_HEALTH
  let gfxStatus: DomainHealthStatus = 'UNKNOWN';
  let gfxSummary = 'Sin respuesta del motor gráfico';
  if (input.graphicsEngineStatus === 'READY') {
    gfxStatus = 'HEALTHY';
    gfxSummary = 'Motor gráfico independiente READY (HTTP/SSE activos)';
  } else if (input.graphicsEngineStatus === 'DEGRADED') {
    gfxStatus = 'CRITICAL';
    gfxSummary = 'Motor gráfico DEGRADED';
  } else if (input.graphicsEngineStatus === 'OFFLINE') {
    gfxStatus = 'OFFLINE';
    gfxSummary = 'Motor gráfico no responde en loopback';
  }

  // 5. PERSISTENCE_HEALTH
  let persStatus: DomainHealthStatus = input.graphicsEngineStatus === 'OFFLINE'
    ? 'UNKNOWN'
    : input.persistenceBlocked
      ? 'CRITICAL'
      : input.graphicsEngineStatus === 'READY'
        ? 'HEALTHY'
        : 'UNKNOWN';
  const persSummary = input.persistenceBlocked
    ? 'RECOVERY_LOCKED (journal corrupto preservado)'
    : persStatus === 'HEALTHY'
      ? 'Almacenamiento atómico íntegro (SingleWriterLock activo)'
      : 'Estado de persistencia no confirmado';

  // 6. AUDIO_HEALTH
  let audioStatus: DomainHealthStatus = 'UNKNOWN';
  let audioSummary = 'Sin confirmación de fuentes de audio OBS';
  if (activeWarnDomains.has('AUDIO') || activeCritDomains.has('AUDIO')) {
    audioStatus = 'WARNING';
    audioSummary = 'Alerta activa en entrada de audio OBS (mute/silencio/clipping)';
  } else if (input.audio.sources.some((s) => s.existsInObs === true && s.quality === 'VALID')) {
    audioStatus = 'HEALTHY';
    audioSummary = 'Entradas OBS confirmadas (transporte SonoBus: UNSUPPORTED)';
  }

  // 7. HOST_HEALTH (optional unsupported sensors NEVER escalate to CRITICAL)
  let hostStatus: DomainHealthStatus = 'HEALTHY';
  let hostSummary = 'Recursos básicos dentro de parámetros';
  if (activeCritDomains.has('HOST')) {
    hostStatus = 'CRITICAL';
    hostSummary = 'Alerta crítica de temperatura o memoria disponible';
  } else if (activeWarnDomains.has('HOST')) {
    hostStatus = 'WARNING';
    hostSummary = 'Advertencia en temperatura, RAM, disco o alimentación AC';
  } else if (input.hostAvailableMemoryGib === null && input.hostCpuTempC === null) {
    hostStatus = 'UNKNOWN';
    hostSummary = 'Telemetría de sistema no disponible en modo navegador';
  }

  // 8. NETWORK_HEALTH
  let netStatus: DomainHealthStatus = 'UNKNOWN';
  let netSummary = 'Sin métricas de congestión de salida';
  if (activeWarnDomains.has('NETWORK') || activeCritDomains.has('NETWORK')) {
    netStatus = 'WARNING';
    netSummary = 'Congestión sostenida en salida OBS';
  } else if (commStatus === 'HEALTHY') {
    netStatus = 'HEALTHY';
    netSummary = input.streamActive && input.streamCongestion !== null
      ? `Congestión OBS ${(input.streamCongestion * 100).toFixed(0)}%`
      : 'Sin congestión reportada por OBS';
  }

  const domains: UnifiedHealthReport['domains'] = {
    OBS_HEALTH: { domain: 'OBS_HEALTH', status: obsStatus, summary: obsSummary },
    STREAM_HEALTH: { domain: 'STREAM_HEALTH', status: streamStatus, summary: streamSummary },
    GRAPHICS_HEALTH: { domain: 'GRAPHICS_HEALTH', status: gfxStatus, summary: gfxSummary },
    AUDIO_HEALTH: { domain: 'AUDIO_HEALTH', status: audioStatus, summary: audioSummary },
    HOST_HEALTH: { domain: 'HOST_HEALTH', status: hostStatus, summary: hostSummary },
    NETWORK_HEALTH: { domain: 'NETWORK_HEALTH', status: netStatus, summary: netSummary },
    PERSISTENCE_HEALTH: { domain: 'PERSISTENCE_HEALTH', status: persStatus, summary: persSummary },
    COMMUNICATION_HEALTH: { domain: 'COMMUNICATION_HEALTH', status: commStatus, summary: commSummary },
  };

  // Global Operational Status
  const coreStatuses = [commStatus, obsStatus, streamStatus, gfxStatus, persStatus, hostStatus];
  let overallStatus: DomainHealthStatus = 'HEALTHY';
  if (coreStatuses.includes('CRITICAL') || gfxStatus === 'OFFLINE') {
    overallStatus = 'CRITICAL';
  } else if (coreStatuses.includes('WARNING') || commStatus === 'OFFLINE') {
    overallStatus = 'WARNING';
  } else if (coreStatuses.every((s) => s === 'UNKNOWN')) {
    overallStatus = 'UNKNOWN';
  }

  // Broadcast Operational State (ON AIR strictly from confirmed OBS streamActive)
  let broadcastState: BroadcastOperationalState = 'STATE UNKNOWN';
  if (commStatus === 'OFFLINE' || input.streamActive === null) {
    broadcastState = 'STATE UNKNOWN';
  } else if (input.streamActive && input.streamReconnecting) {
    broadcastState = 'RECONNECTING';
  } else if (input.streamActive) {
    broadcastState = overallStatus === 'CRITICAL' ? 'DEGRADED' : 'ON AIR';
  } else if (overallStatus === 'CRITICAL' || gfxStatus !== 'HEALTHY' || persStatus !== 'HEALTHY') {
    broadcastState = 'DEGRADED';
  } else if (commStatus === 'HEALTHY') {
    broadcastState = 'READY';
  } else {
    broadcastState = 'OFF AIR';
  }

  return {
    overallStatus,
    broadcastState,
    domains,
    youtubeVerificationDisclaimer: 'Los indicadores ON AIR y bitrate reflejan exclusivamente los contadores locales de OBS Studio; no constituyen verificación independiente del ingest o reproductor de YouTube.',
    evaluatedAtWallMs: nowWallMs,
  };
}
