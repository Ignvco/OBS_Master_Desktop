/**
 * OBS MASTER V5.0 — Pre-Broadcast Preflight Engine (Checkpoint 06.9).
 *
 * Strictly observational & protective:
 * - Classifies each check as REQUIRED | WARNING | INFORMATIONAL | UNSUPPORTED | UNKNOWN.
 * - NEVER blocks start because of unsupported GPU telemetry or absence of audio signal before going live.
 * - NEVER claims independent YouTube ingest verification from OBS alone.
 * - NEVER modifies OBS configuration or runs external network speed tests.
 */

import type { ProductionProfileConfig } from './guardianTypes.ts';

export type PreflightSeverity =
  | 'REQUIRED'
  | 'WARNING'
  | 'INFORMATIONAL'
  | 'UNSUPPORTED'
  | 'UNKNOWN';

export type PreflightCheckStatus = 'PASS' | 'FAIL' | 'WARN' | 'INFO' | 'UNSUPPORTED' | 'UNKNOWN';

export interface PreflightCheck {
  checkId: string;
  label: string;
  severity: PreflightSeverity;
  status: PreflightCheckStatus;
  blocking: boolean;
  detail: string;
}

export interface PreflightReport {
  readyToStart: boolean;
  profileMode: ProductionProfileConfig['mode'];
  blockingCount: number;
  warningCount: number;
  checks: PreflightCheck[];
  evaluatedAtWallMs: number;
}

export interface PreflightInput {
  profile: ProductionProfileConfig;
  obsConnectionState: string;
  obsAuthenticated: boolean;
  obsSynchronized: boolean;
  obsGraphComplete: boolean;
  obsStateFreshnessMs: number | null;
  maxFreshnessMs?: number;
  currentProgramScene: string;
  sceneCollectionKnown: boolean;
  streamActive: boolean | null;
  recordingActive: boolean | null;
  virtualCamActive: boolean | null;
  graphicsEngineStatus: 'READY' | 'DEGRADED' | 'OFFLINE' | 'UNKNOWN';
  /** Monotonic age in ms of the last validated Graphics Engine health sample (Fase 09H). */
  graphicsEngineFreshnessMs?: number | null;
  maxGraphicsFreshnessMs?: number;
  graphicsEngineStale?: boolean;
  graphicsEngineStatusReason?: string;
  persistenceBlocked: boolean;
  persistenceStatus?: string | null;
  recoveryStatus?: string | null;
  managedGraphicsBoundCount: number;
  audioSources: Array<{
    sourceName: string;
    existsInObs: boolean | null;
    muted: boolean | null;
    signalActive: boolean | null;
  }>;
  /** Optional verified OBS target FPS from GetVideoSettings (used to derive FPS threshold dynamically). */
  targetFps?: number | null;
  activeFps: number | null;
  hostAvailableMemoryGib: number | null;
  hostCpuTempC: number | null;
  hostTelemetryStale?: boolean;
  gpuUtilizationSupported: boolean;
  activeAlertCount: number;
  criticalAlertCount: number;
  nowWallMs?: number;
}

export function evaluatePreflight(input: PreflightInput): PreflightReport {
  const maxFreshnessMs = input.maxFreshnessMs ?? 10_000;
  const checks: PreflightCheck[] = [];

  // 1. OBS Authenticated (REQUIRED)
  const authOk = input.obsAuthenticated && input.obsConnectionState === 'READY';
  checks.push({
    checkId: 'obs_authenticated',
    label: 'Conexión OBS WebSocket v5 autenticada',
    severity: 'REQUIRED',
    status: authOk ? 'PASS' : 'FAIL',
    blocking: !authOk,
    detail: authOk ? 'Sesión OBS autenticada en estado READY.' : `Estado actual: ${input.obsConnectionState}.`,
  });

  // 2. OBS Synchronized & Fresh (REQUIRED)
  const freshOk = input.obsSynchronized
    && input.obsGraphComplete
    && input.obsStateFreshnessMs !== null
    && input.obsStateFreshnessMs <= maxFreshnessMs;
  checks.push({
    checkId: 'obs_synchronized_fresh',
    label: 'Estado operativo OBS sincronizado y fresco',
    severity: 'REQUIRED',
    status: freshOk ? 'PASS' : 'FAIL',
    blocking: !freshOk,
    detail: freshOk
      ? `Grafo completo (edad ${input.obsStateFreshnessMs} ms <= ${maxFreshnessMs} ms).`
      : 'Estado OBS desincronizado, incompleto o vencido.',
  });

  // 3. Program Scene Confirmed (REQUIRED)
  const hasProgram = Boolean(input.currentProgramScene && input.currentProgramScene.trim());
  checks.push({
    checkId: 'program_scene_confirmed',
    label: 'Escena Program confirmada en OBS',
    severity: 'REQUIRED',
    status: hasProgram ? 'PASS' : 'FAIL',
    blocking: !hasProgram,
    detail: hasProgram ? `Program confirmado: ${input.currentProgramScene}.` : 'Sin escena Program confirmada.',
  });

  // 4. Stream Not Already Active (REQUIRED for StartStream)
  const notLive = input.streamActive === false;
  checks.push({
    checkId: 'stream_off_air_confirmed',
    label: 'Transmisión actualmente detenida (OFF AIR)',
    severity: 'REQUIRED',
    status: notLive ? 'PASS' : input.streamActive === true ? 'FAIL' : 'UNKNOWN',
    blocking: !notLive,
    detail: notLive
      ? 'OBS confirma stream inactivo.'
      : input.streamActive === true
        ? 'OBS reporta transmisión ya activa (ON AIR).'
        : 'Estado de transmisión desconocido.',
  });

  // 5. Independent Graphics Engine Ready & Fresh (REQUIRED — Fase 09H monotonic freshness)
  const maxGfxFreshnessMs = input.maxGraphicsFreshnessMs ?? 10_000;
  const gfxAge = input.graphicsEngineFreshnessMs;
  const gfxFresh =
    gfxAge === undefined
      ? !input.graphicsEngineStale
      : (gfxAge !== null && Number.isFinite(gfxAge) && gfxAge >= 0 && gfxAge <= maxGfxFreshnessMs && !input.graphicsEngineStale);
  const gfxOk = input.graphicsEngineStatus === 'READY' && gfxFresh;
  const gfxStatus: PreflightCheckStatus = gfxOk
    ? 'PASS'
    : (input.graphicsEngineStatus === 'UNKNOWN' || (input.graphicsEngineStatus === 'READY' && !gfxFresh))
      ? 'UNKNOWN'
      : 'FAIL';
  const gfxReason = input.graphicsEngineStatusReason || (!gfxFresh ? 'HEALTH_EXPIRED' : input.graphicsEngineStatus);
  const gfxAgeLabel = gfxAge !== undefined && gfxAge !== null && Number.isFinite(gfxAge) ? `${Math.round(gfxAge)} ms` : 'N/D';
  checks.push({
    checkId: 'graphics_engine_ready',
    label: 'Graphics Engine independiente READY',
    severity: 'REQUIRED',
    status: gfxStatus,
    blocking: !gfxOk,
    detail: gfxOk
      ? (gfxAge !== undefined && gfxAge !== null
          ? `Servidor HTTP/SSE local READY (edad ${gfxAgeLabel} <= ${maxGfxFreshnessMs} ms).`
          : 'Servidor HTTP/SSE local READY.')
      : `Graphics Engine no vigente (${input.graphicsEngineStatus} · motivo=${gfxReason} · edad=${gfxAgeLabel}).`,
  });

  // 6. Persistence Clean (REQUIRED — 09H-R1: separate unknown/inconsistent recovery contract from confirmed RECOVERY_LOCKED)
  const hasExplicitPersistence = input.persistenceStatus !== undefined && input.persistenceStatus !== null;
  const hasExplicitRecovery = input.recoveryStatus !== undefined && input.recoveryStatus !== null;
  let persStatus: PreflightCheckStatus;
  let persBlocking: boolean;
  let persDetail: string;

  if (input.persistenceBlocked) {
    persStatus = 'FAIL';
    persBlocking = true;
    persDetail = 'RECOVERY_LOCKED activo por journal pendiente/corrupto.';
  } else if (hasExplicitPersistence && input.persistenceStatus === 'CORRUPT') {
    persStatus = 'FAIL';
    persBlocking = true;
    persDetail = 'Almacenamiento reportó corrupción de datos (CORRUPT).';
  } else if (hasExplicitPersistence && input.persistenceStatus !== 'OK') {
    persStatus = 'UNKNOWN';
    persBlocking = true;
    persDetail = `Estado de persistencia no confirmado (${input.persistenceStatus}); inicio bloqueado sin declarar RECOVERY_LOCKED.`;
  } else if (hasExplicitRecovery && input.recoveryStatus !== 'CLEAN' && input.recoveryStatus !== 'RECOVERED') {
    persStatus = 'UNKNOWN';
    persBlocking = true;
    persDetail = `Estado de recuperación no confirmado (${input.recoveryStatus}); inicio bloqueado sin declarar RECOVERY_LOCKED.`;
  } else {
    persStatus = 'PASS';
    persBlocking = false;
    persDetail = 'Almacenamiento atómico íntegro.';
  }

  checks.push({
    checkId: 'persistence_unlocked',
    label: 'Persistencia sin bloqueo de recuperación',
    severity: 'REQUIRED',
    status: persStatus,
    blocking: persBlocking,
    detail: persDetail,
  });

  // 7. Virtual Camera (ONLY required in EXTERNAL_PLATFORM_WORKFLOW, never in DIRECT_OBS_YOUTUBE)
  if (input.profile.virtualCameraRequired) {
    const vcamOk = input.virtualCamActive === true;
    checks.push({
      checkId: 'virtual_camera_external_workflow',
      label: 'Cámara Virtual OBS (Perfil plataforma externa)',
      severity: 'REQUIRED',
      status: vcamOk ? 'PASS' : 'FAIL',
      blocking: !vcamOk,
      detail: vcamOk ? 'Cámara virtual activa.' : 'Requerida por perfil EXTERNAL_PLATFORM_WORKFLOW.',
    });
  } else {
    checks.push({
      checkId: 'production_profile_direct_youtube',
      label: 'Perfil de producción: DIRECT_OBS_YOUTUBE',
      severity: 'INFORMATIONAL',
      status: 'INFO',
      blocking: false,
      detail: 'Transmisión directa OBS -> YouTube; cámara virtual y grabación local no requeridas.',
    });
  }

  // 8. Scene Collection Known (WARNING)
  checks.push({
    checkId: 'scene_collection',
    label: 'Colección de escenas verificada',
    severity: 'WARNING',
    status: input.sceneCollectionKnown ? 'PASS' : 'WARN',
    blocking: false,
    detail: input.sceneCollectionKnown ? 'Colección estable y reconciliada.' : 'Colección recién cambiada o no verificada.',
  });

  // 9. Managed Graphics Bound (WARNING)
  checks.push({
    checkId: 'managed_graphics_bound',
    label: 'Fuentes gráficas vinculadas en Program',
    severity: 'WARNING',
    status: input.managedGraphicsBoundCount > 0 ? 'PASS' : 'WARN',
    blocking: false,
    detail: input.managedGraphicsBoundCount > 0
      ? `${input.managedGraphicsBoundCount} Browser Source(s) verificadas.`
      : 'Sin Browser Sources de OBS MASTER detectadas en Program (informativo/advertencia).',
  });

  // 10. Audio Sources Configured (WARNING — NEVER requires pre-stream live signal! Fase 09H)
  // Explicitly distinguishes: unavailable telemetry (UNKNOWN), absent sources (WARN),
  // muted sources (WARN), unverified mute state (UNKNOWN), and configured unmuted sources (PASS),
  // preserving primary route AUDIO — LEXICON ALPHA and contingency AUDIO — SONOBUS.
  const audioRole = (name: string) =>
    name === 'AUDIO — LEXICON ALPHA' ? `${name} (principal)`
      : name === 'AUDIO — SONOBUS' ? `${name} (contingencia)`
        : name;
  const hasAnyAudioTelemetry = input.audioSources.length > 0 && input.audioSources.some((s) => s.existsInObs !== null);
  const existingAudio = input.audioSources.filter((s) => s.existsInObs === true);
  const mutedAudio = existingAudio.filter((s) => s.muted === true);
  const unmutedAudio = existingAudio.filter((s) => s.muted === false);
  const muteUnknownAudio = existingAudio.filter((s) => s.muted === null);

  let audioStatus: PreflightCheckStatus;
  let audioDetail: string;
  if (!hasAnyAudioTelemetry) {
    audioStatus = 'UNKNOWN';
    audioDetail = 'Telemetría de audio OBS no disponible o sin verificar (AUDIO — LEXICON ALPHA [principal] / AUDIO — SONOBUS [contingencia]).';
  } else if (existingAudio.length === 0) {
    audioStatus = 'WARN';
    audioDetail = 'Fuentes ausentes en OBS: no se detectaron AUDIO — LEXICON ALPHA (principal) ni AUDIO — SONOBUS (contingencia).';
  } else if (mutedAudio.length > 0) {
    audioStatus = 'WARN';
    audioDetail = `Entrada(s) silenciada(s) (mute): ${mutedAudio.map((m) => audioRole(m.sourceName)).join(', ')}.`;
  } else if (unmutedAudio.length === 0 && muteUnknownAudio.length > 0) {
    audioStatus = 'UNKNOWN';
    audioDetail = `Entrada(s) detectada(s) sin lectura confirmada de mute: ${muteUnknownAudio.map((m) => audioRole(m.sourceName)).join(', ')}.`;
  } else {
    audioStatus = 'PASS';
    const signalNotes = unmutedAudio.map((s) => {
      const sig = s.signalActive === true
        ? 'con señal'
        : s.signalActive === false
          ? 'sin señal previa (no requerida)'
          : 'nivel sin lectura';
      return `${audioRole(s.sourceName)} [${sig}]`;
    });
    audioDetail = `Audio listo sin mute: ${signalNotes.join('; ')}.`;
  }
  checks.push({
    checkId: 'audio_sources_configured',
    label: 'Entradas de audio OBS configuradas (no exige señal previa)',
    severity: 'WARNING',
    status: audioStatus,
    blocking: false,
    detail: audioDetail,
  });

  // 11. FPS & Host Resources (WARNING — Fase 09H: NEVER misleading PASS on missing/partial/non-finite/invalid/stale data!)
  const fpsValid = typeof input.activeFps === 'number' && Number.isFinite(input.activeFps) && input.activeFps >= 0 && input.activeFps <= 500;
  const ramValid = typeof input.hostAvailableMemoryGib === 'number' && Number.isFinite(input.hostAvailableMemoryGib) && input.hostAvailableMemoryGib >= 0;
  const tempValid = typeof input.hostCpuTempC === 'number' && Number.isFinite(input.hostCpuTempC) && input.hostCpuTempC > -40 && input.hostCpuTempC < 150;
  const targetFpsValid = typeof input.targetFps === 'number' && Number.isFinite(input.targetFps) && input.targetFps > 0;
  const fpsWarnThreshold = targetFpsValid ? input.targetFps! * (29 / 30) : 29;

  const fpsLow = fpsValid && input.activeFps! < fpsWarnThreshold;
  const ramLow = ramValid && input.hostAvailableMemoryGib! <= 4;
  const tempHigh = tempValid && input.hostCpuTempC! >= 80;
  const hasAnyInvalidProvided =
    (input.activeFps !== null && !fpsValid)
    || (input.hostAvailableMemoryGib !== null && !ramValid)
    || (input.hostCpuTempC !== null && !tempValid);
  const validCount = (fpsValid ? 1 : 0) + (ramValid ? 1 : 0) + (tempValid ? 1 : 0);

  let resourceStatus: PreflightCheckStatus;
  const missingLabels: string[] = [];
  if (!fpsValid) missingLabels.push('FPS');
  if (!ramValid) missingLabels.push('RAM');
  if (!tempValid) missingLabels.push('Temp CPU');

  if (fpsLow || ramLow || tempHigh) {
    resourceStatus = 'WARN';
  } else if (input.hostTelemetryStale || hasAnyInvalidProvided || validCount === 0 || !fpsValid) {
    resourceStatus = 'UNKNOWN';
  } else if (validCount < 3) {
    // Partial optional host telemetry: explicitly NOT a full PASS
    resourceStatus = 'INFO';
  } else {
    resourceStatus = 'PASS';
  }

  const fpsLabel = fpsValid ? String(input.activeFps) : 'N/D';
  const ramLabel = ramValid ? `${input.hostAvailableMemoryGib} GiB` : 'N/D';
  const tempLabel = tempValid ? `${input.hostCpuTempC} °C` : 'N/D';
  const suffix = input.hostTelemetryStale
    ? ' · telemetría vencida'
    : hasAnyInvalidProvided
      ? ' · valores no finitos/inválidos'
      : missingLabels.length > 0
        ? ` · parcial/sin lectura (${missingLabels.join(', ')})`
        : '';

  checks.push({
    checkId: 'host_and_obs_resources',
    label: 'Recursos del sistema y FPS OBS',
    severity: 'WARNING',
    status: resourceStatus,
    blocking: false,
    detail: `FPS=${fpsLabel} · RAM disp=${ramLabel} · Temp=${tempLabel}${suffix}.`,
  });

  // 12. Active Mission Control Alerts (WARNING — alerts inform, never auto-start/stop)
  checks.push({
    checkId: 'mission_control_alerts',
    label: 'Alertas activas de Mission Control',
    severity: 'WARNING',
    status: input.activeAlertCount > 0 ? 'WARN' : 'PASS',
    blocking: false,
    detail: input.activeAlertCount > 0
      ? `${input.activeAlertCount} alerta(s) activa(s) (${input.criticalAlertCount} crítica(s)); revisar antes de salir al aire.`
      : 'Sin alertas activas.',
  });

  // 13. GPU Telemetry (UNSUPPORTED — NEVER blocks preflight!)
  checks.push({
    checkId: 'gpu_telemetry_capability',
    label: 'Utilización motor GPU (Intel UHD 620 / Quadro P520)',
    severity: 'UNSUPPORTED',
    status: input.gpuUtilizationSupported ? 'PASS' : 'UNSUPPORTED',
    blocking: false,
    detail: input.gpuUtilizationSupported
      ? 'Telemetría GPU disponible.'
      : 'UNSUPPORTED sin privilegios (no bloquea preflight ni emisión).',
  });

  // 14. YouTube Ingest Independence (UNKNOWN — NEVER claims independent verification!)
  checks.push({
    checkId: 'youtube_ingest_independent',
    label: 'Recepción independiente de YouTube Ingest',
    severity: 'UNKNOWN',
    status: 'UNKNOWN',
    blocking: false,
    detail: 'UNKNOWN: OBS MASTER no consulta YouTube API ni realiza pruebas de carga de red; verificar en YouTube Studio.',
  });

  const blockingCount = checks.filter((c) => c.blocking).length;
  const warningCount = checks.filter((c) => c.status === 'WARN').length;

  return {
    readyToStart: blockingCount === 0,
    profileMode: input.profile.mode,
    blockingCount,
    warningCount,
    checks,
    evaluatedAtWallMs: input.nowWallMs ?? Date.now(),
  };
}
