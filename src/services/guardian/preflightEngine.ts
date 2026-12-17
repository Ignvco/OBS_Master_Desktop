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
  persistenceBlocked: boolean;
  managedGraphicsBoundCount: number;
  audioSources: Array<{
    sourceName: string;
    existsInObs: boolean | null;
    muted: boolean | null;
    signalActive: boolean | null;
  }>;
  activeFps: number | null;
  hostAvailableMemoryGib: number | null;
  hostCpuTempC: number | null;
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

  // 5. Independent Graphics Engine Ready (REQUIRED)
  const gfxOk = input.graphicsEngineStatus === 'READY';
  checks.push({
    checkId: 'graphics_engine_ready',
    label: 'Graphics Engine independiente READY',
    severity: 'REQUIRED',
    status: gfxOk ? 'PASS' : 'FAIL',
    blocking: !gfxOk,
    detail: gfxOk ? 'Servidor HTTP/SSE local READY.' : `Graphics Engine en estado ${input.graphicsEngineStatus}.`,
  });

  // 6. Persistence Clean (REQUIRED)
  const persOk = !input.persistenceBlocked;
  checks.push({
    checkId: 'persistence_unlocked',
    label: 'Persistencia sin bloqueo de recuperación',
    severity: 'REQUIRED',
    status: persOk ? 'PASS' : 'FAIL',
    blocking: !persOk,
    detail: persOk ? 'Almacenamiento atómico íntegro.' : 'RECOVERY_LOCKED activo por journal pendiente/corrupto.',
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

  // 10. Audio Sources Configured (WARNING — NEVER requires pre-stream live signal!)
  const existingAudio = input.audioSources.filter((s) => s.existsInObs === true);
  const mutedAudio = existingAudio.filter((s) => s.muted === true);
  checks.push({
    checkId: 'audio_sources_configured',
    label: 'Entradas de audio OBS configuradas (no exige señal previa)',
    severity: 'WARNING',
    status: existingAudio.length === 0 ? 'WARN' : mutedAudio.length > 0 ? 'WARN' : 'PASS',
    blocking: false,
    detail: existingAudio.length === 0
      ? 'No se detectaron entradas AUDIO — SONOBUS ni AUDIO — LEXICON ALPHA en escena.'
      : mutedAudio.length > 0
        ? `Entrada(s) en mute: ${mutedAudio.map((m) => m.sourceName).join(', ')}.`
        : `${existingAudio.length} entrada(s) de audio configuradas y sin mute.`,
  });

  // 11. FPS & Host Resources (WARNING)
  const hostWarn =
    (input.hostAvailableMemoryGib !== null && input.hostAvailableMemoryGib <= 4)
    || (input.hostCpuTempC !== null && input.hostCpuTempC >= 80)
    || (input.activeFps !== null && input.activeFps < 29);
  checks.push({
    checkId: 'host_and_obs_resources',
    label: 'Recursos del sistema y FPS OBS',
    severity: 'WARNING',
    status: hostWarn ? 'WARN' : 'PASS',
    blocking: false,
    detail: `FPS=${input.activeFps ?? 'N/D'} · RAM disp=${input.hostAvailableMemoryGib ?? 'N/D'} GiB · Temp=${input.hostCpuTempC ?? 'N/D'} °C.`,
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
