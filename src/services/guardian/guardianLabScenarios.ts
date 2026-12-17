/**
 * OBS MASTER V5.0 — Deterministic Broadcast Guardian Lab Scenarios (Checkpoint 06.16).
 *
 * Activated ONLY when the URL explicitly includes `?guardianScenario=<id>` during
 * controlled laboratory visual certification. Normal application execution never invokes
 * these synthetic fixtures.
 */

import {
  DIRECT_OBS_YOUTUBE_PROFILE,
  type ConfirmationGrant,
  type EmergencyClearReport,
  type LiveGraphicProtectionState,
  type OperationalState,
  type OperatorAuditEntry,
  type ProductionProfileConfig,
} from './guardianTypes.ts';
import { evaluatePreflight, type PreflightReport } from './preflightEngine.ts';

export type GuardianLabScenarioId =
  | 'preflight_ready'
  | 'preflight_blocked'
  | 'start_confirmation'
  | 'on_air_simulated'
  | 'stop_confirmation'
  | 'state_unknown'
  | 'live_graphic_protected'
  | 'publication_confirmation'
  | 'panic_complete'
  | 'panic_partial'
  | 'operator_audit_trail'
  | 'viewport_1366x768';

export interface GuardianLabScenarioState {
  scenarioId: GuardianLabScenarioId;
  bannerLabel: string;
  profile: ProductionProfileConfig;
  operationalState: OperationalState;
  obsConnected: boolean;
  obsProgramScene: string;
  obsPreviewScene: string;
  obsStudioMode: boolean;
  streamActive: boolean;
  preflight: PreflightReport;
  activeModal: null | {
    kind: 'START_STREAM' | 'STOP_STREAM' | 'PUBLISH_GRAPHIC';
    title: string;
    subtitle: string;
    actionLabel: string;
    tone: 'amber' | 'rose';
    grant: ConfirmationGrant;
    requireTypedKeyword?: string;
    extraNotice?: string;
  };
  protectedGraphicNotice: null | {
    graphicId: string;
    graphicName: string;
    state: LiveGraphicProtectionState;
    sceneName: string;
    sourceName: string;
    message: string;
  };
  panicReport: EmergencyClearReport | null;
  auditEntries: OperatorAuditEntry[];
  showAuditPanel: boolean;
  showPreflightPanel: boolean;
}

const SAMPLE_AUDIT_TRAIL: OperatorAuditEntry[] = [
  {
    actionId: 'EMERGENCY_GRAPHICS_CLEAR',
    operationClass: 'E_EMERGENCY',
    requestedAt: '2026-12-17T20:14:22.104Z',
    targetType: 'all_managed_browser_sources',
    decision: 'ALLOW',
    reasonCode: 'EMERGENCY_CLEAR_AUTHORIZED',
    connectionGeneration: 4,
    stateRevision: 31,
    confirmationStatus: 'NOT_REQUIRED',
    dispatchStatus: 'CONFIRMED',
    result: 'ALL_CLEAR: 3 fuentes Browser Source ocultadas. Cámara, audio y emisión intactos.',
    completedAt: '2026-12-17T20:14:22.290Z',
  },
  {
    actionId: 'PUBLISH_GRAPHIC',
    operationClass: 'C_AUDIOVISUAL',
    requestedAt: '2026-12-17T20:12:05.410Z',
    targetType: 'lower-third',
    decision: 'REQUIRE_CONFIRMATION',
    reasonCode: 'CONFIRMATION_REQUIRED',
    connectionGeneration: 4,
    stateRevision: 30,
    confirmationStatus: 'CONFIRMED',
    dispatchStatus: 'CONFIRMED',
    result: 'Publicación explícita confirmada sobre gráfica potencialmente visible (rev 18 -> 19).',
    completedAt: '2026-12-17T20:12:09.118Z',
  },
  {
    actionId: 'STOP_STREAM',
    operationClass: 'D_CRITICAL',
    requestedAt: '2026-12-17T20:10:41.002Z',
    targetType: 'obs_stream_output',
    decision: 'REQUIRE_CONFIRMATION',
    reasonCode: 'CONFIRMATION_EXPIRED',
    connectionGeneration: 4,
    stateRevision: 29,
    confirmationStatus: 'EXPIRED',
    dispatchStatus: 'CANCELLED',
    result: 'Confirmación caducada (>15s); operación StopStream cancelada sin mutar OBS.',
    completedAt: '2026-12-17T20:10:56.012Z',
  },
  {
    actionId: 'START_STREAM',
    operationClass: 'D_CRITICAL',
    requestedAt: '2026-12-17T20:05:11.880Z',
    targetType: 'obs_stream_output',
    decision: 'REQUIRE_CONFIRMATION',
    reasonCode: 'CONFIRMED_AND_FRESH',
    connectionGeneration: 4,
    stateRevision: 26,
    confirmationStatus: 'CONFIRMED',
    dispatchStatus: 'CONFIRMED',
    result: 'StartStream enviado y confirmado por OBS Studio (gen #4).',
    completedAt: '2026-12-17T20:05:14.215Z',
  },
  {
    actionId: 'DELETE_MEDIA_ASSET',
    operationClass: 'D_CRITICAL',
    requestedAt: '2026-12-17T20:02:18.004Z',
    targetType: 'asset-logo-program',
    decision: 'DENY',
    reasonCode: 'MEDIA_IN_USE_PUBLISHED',
    connectionGeneration: 4,
    stateRevision: 25,
    confirmationStatus: 'DENIED',
    dispatchStatus: 'REJECTED',
    result: 'Bloqueado (HTTP 409): recurso referenciado por gráfica publicada.',
    completedAt: '2026-12-17T20:02:18.010Z',
  },
  {
    actionId: 'OBSERVE_STATUS',
    operationClass: 'A_OBSERVATION',
    requestedAt: '2026-12-17T20:01:02.000Z',
    targetType: 'preflight',
    decision: 'ALLOW',
    reasonCode: 'OBSERVATION_ALLOWED',
    connectionGeneration: 4,
    stateRevision: 24,
    confirmationStatus: 'NOT_REQUIRED',
    dispatchStatus: 'CONFIRMED',
    result: 'Preflight completado: READY (0 bloqueos, YouTube ingesta: UNKNOWN).',
    completedAt: '2026-12-17T20:01:02.004Z',
  },
];

export function buildGuardianLabScenario(rawScenario: string | null): GuardianLabScenarioState | null {
  if (!rawScenario) return null;
  const now = Date.now();
  const readyPreflight = evaluatePreflight({
    profile: DIRECT_OBS_YOUTUBE_PROFILE,
    obsConnectionState: 'READY',
    obsAuthenticated: true,
    obsSynchronized: true,
    obsGraphComplete: true,
    obsStateFreshnessMs: 180,
    currentProgramScene: 'CAM PRINCIPAL + LOWER THIRD',
    sceneCollectionKnown: true,
    streamActive: false,
    recordingActive: false,
    virtualCamActive: false,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    managedGraphicsBoundCount: 4,
    audioSources: [
      { sourceName: 'AUDIO — SONOBUS', existsInObs: true, muted: false, signalActive: false },
    ],
    activeFps: 30,
    hostAvailableMemoryGib: 11.4,
    hostCpuTempC: 61.5,
    gpuUtilizationSupported: false,
    activeAlertCount: 0,
    criticalAlertCount: 0,
    nowWallMs: now,
  });

  const blockedPreflight = evaluatePreflight({
    profile: DIRECT_OBS_YOUTUBE_PROFILE,
    obsConnectionState: 'DISCONNECTED',
    obsAuthenticated: false,
    obsSynchronized: false,
    obsGraphComplete: false,
    obsStateFreshnessMs: null,
    currentProgramScene: '',
    sceneCollectionKnown: false,
    streamActive: null,
    recordingActive: null,
    virtualCamActive: null,
    graphicsEngineStatus: 'DEGRADED',
    persistenceBlocked: true,
    managedGraphicsBoundCount: 0,
    audioSources: [],
    activeFps: null,
    hostAvailableMemoryGib: 1.4,
    hostCpuTempC: 84.0,
    gpuUtilizationSupported: false,
    activeAlertCount: 2,
    criticalAlertCount: 2,
    nowWallMs: now,
  });

  const base: Omit<GuardianLabScenarioState, 'scenarioId' | 'bannerLabel'> = {
    profile: DIRECT_OBS_YOUTUBE_PROFILE,
    operationalState: 'OFF_AIR_CONFIRMED',
    obsConnected: true,
    obsProgramScene: 'CAM PRINCIPAL + LOWER THIRD',
    obsPreviewScene: 'ENTREVISTA DOBLE',
    obsStudioMode: true,
    streamActive: false,
    preflight: readyPreflight,
    activeModal: null,
    protectedGraphicNotice: null,
    panicReport: null,
    auditEntries: SAMPLE_AUDIT_TRAIL,
    showAuditPanel: false,
    showPreflightPanel: true,
  };

  switch (rawScenario as GuardianLabScenarioId) {
    case 'preflight_ready':
      return {
        ...base,
        scenarioId: 'preflight_ready',
        bannerLabel: 'LABORATORIO 01 — PREFLIGHT READY (DIRECT_OBS_YOUTUBE)',
        showPreflightPanel: true,
      };
    case 'preflight_blocked':
      return {
        ...base,
        scenarioId: 'preflight_blocked',
        bannerLabel: 'LABORATORIO 02 — PREFLIGHT BLOCKED (SIN OBS / PERSISTENCIA BLOQUEADA)',
        operationalState: 'OBS_DISCONNECTED',
        obsConnected: false,
        preflight: blockedPreflight,
        showPreflightPanel: true,
      };
    case 'start_confirmation':
      return {
        ...base,
        scenarioId: 'start_confirmation',
        bannerLabel: 'LABORATORIO 03 — START STREAM CONFIRMATION (VINCULADA A GEN #4)',
        activeModal: {
          kind: 'START_STREAM',
          title: 'Confirmar Inicio de Transmisión (OBS Studio → YouTube)',
          subtitle: 'Operación Clase D vinculada exclusivamente a OBS Gen #4, Rev #26 y Program «CAM PRINCIPAL + LOWER THIRD».',
          actionLabel: 'Confirmar StartStream en OBS',
          tone: 'amber',
          extraNotice: 'Nota: OBS MASTER iniciará la salida configurada en OBS Studio. La ingesta real en YouTube Studio debe verificarse externamente (estado: UNKNOWN).',
          grant: {
            tokenId: 'cfm-lab-start-01',
            actionId: 'START_STREAM',
            targetKey: 'obs_stream_output',
            requiredConnectionGeneration: 4,
            requiredStateRevision: 26,
            requiredProgramScene: 'CAM PRINCIPAL + LOWER THIRD',
            requiredCollection: 'STDQ_DIRECTO_YOUTUBE',
            issuedAtMonoMs: now,
            expiresAtMonoMs: now + 15_000,
            used: false,
          },
        },
      };
    case 'on_air_simulated':
      return {
        ...base,
        scenarioId: 'on_air_simulated',
        bannerLabel: 'LABORATORIO 04 — ON AIR — SIMULATED (OBS CONFIRMED)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        showPreflightPanel: false,
        showAuditPanel: true,
      };
    case 'stop_confirmation':
      return {
        ...base,
        scenarioId: 'stop_confirmation',
        bannerLabel: 'LABORATORIO 05 — STOP STREAM CONFIRMATION (DOBLE PROTECCIÓN ON AIR)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        activeModal: {
          kind: 'STOP_STREAM',
          title: 'Confirmar Detención de Transmisión EN VIVO',
          subtitle: 'Operación Clase D irreversible durante emisión activa. Escribe DETENER para habilitar el botón de confirmación.',
          actionLabel: 'Confirmar StopStream en OBS',
          tone: 'rose',
          requireTypedKeyword: 'DETENER',
          extraNotice: 'Esta acción enviará StopStream explícito a OBS Studio (nunca ToggleStream). Si cambia la sesión o transcurren 15s, la confirmación caduca automáticamente.',
          grant: {
            tokenId: 'cfm-lab-stop-01',
            actionId: 'STOP_STREAM',
            targetKey: 'obs_stream_output',
            requiredConnectionGeneration: 4,
            requiredStateRevision: 29,
            requiredProgramScene: 'CAM PRINCIPAL + LOWER THIRD',
            requiredCollection: 'STDQ_DIRECTO_YOUTUBE',
            issuedAtMonoMs: now,
            expiresAtMonoMs: now + 15_000,
            used: false,
          },
        },
      };
    case 'state_unknown':
      return {
        ...base,
        scenarioId: 'state_unknown',
        bannerLabel: 'LABORATORIO 06 — STATE UNKNOWN (SIN RECONCILIACIÓN OBS)',
        operationalState: 'STATE_UNKNOWN',
        obsConnected: false,
        showPreflightPanel: false,
        showAuditPanel: true,
      };
    case 'live_graphic_protected':
      return {
        ...base,
        scenarioId: 'live_graphic_protected',
        bannerLabel: 'LABORATORIO 07 — LIVE GRAPHIC PROTECTED (VISIBILIDAD OBS CONFIRMADA)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        showPreflightPanel: false,
        protectedGraphicNotice: {
          graphicId: 'lower-third',
          graphicName: 'Lower Third — Conductor Principal',
          state: 'POTENTIALLY_VISIBLE',
          sceneName: 'CAM PRINCIPAL + LOWER THIRD',
          sourceName: 'OBS_MASTER_LOWER_THIRD',
          message: 'La edición del borrador en Content Studio sigue disponible sin mutar el aire. Publicar o eliminar esta gráfica requiere confirmación explícita de Broadcast Guardian.',
        },
      };
    case 'publication_confirmation':
      return {
        ...base,
        scenarioId: 'publication_confirmation',
        bannerLabel: 'LABORATORIO 08 — PUBLICATION CONFIRMATION (GRÁFICA VISIBLE EN PROGRAM)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        activeModal: {
          kind: 'PUBLISH_GRAPHIC',
          title: 'Confirmar Publicación sobre Gráfica Visible al Aire',
          subtitle: '«Lower Third» está POTENTIALLY_VISIBLE en Program. Publicar actualizará el overlay en vivo (rev 18 → 19).',
          actionLabel: 'Publicar en Vivo (Confirmado)',
          tone: 'amber',
          extraNotice: 'Los cambios ya están guardados como borrador (DRAFT). Si cancelas, el borrador se conserva intacto sin alterar la salida al aire.',
          grant: {
            tokenId: 'cfm-lab-pub-01',
            actionId: 'PUBLISH_GRAPHIC',
            targetKey: 'lower-third',
            requiredConnectionGeneration: 4,
            requiredStateRevision: 30,
            requiredProgramScene: 'CAM PRINCIPAL + LOWER THIRD',
            requiredCollection: 'STDQ_DIRECTO_YOUTUBE',
            issuedAtMonoMs: now,
            expiresAtMonoMs: now + 15_000,
            used: false,
          },
        },
      };
    case 'panic_complete':
      return {
        ...base,
        scenarioId: 'panic_complete',
        bannerLabel: 'LABORATORIO 09 — EMERGENCY GRAPHICS CLEAR (ALL_CLEAR)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        showPreflightPanel: false,
        panicReport: {
          status: 'ALL_CLEAR',
          attemptedManagedSources: 3,
          hiddenSources: 3,
          failures: [],
          untouchedNonManagedSources: 3,
          cameraTouched: false,
          audioTouched: false,
          streamTouched: false,
          recordingTouched: false,
          publishedContentPreserved: true,
          completedAt: new Date(now).toISOString(),
        },
      };
    case 'panic_partial':
      return {
        ...base,
        scenarioId: 'panic_partial',
        bannerLabel: 'LABORATORIO 10 — EMERGENCY GRAPHICS CLEAR (PARTIAL — FALLO REPORTADO)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        showPreflightPanel: false,
        panicReport: {
          status: 'PARTIAL',
          attemptedManagedSources: 3,
          hiddenSources: 2,
          failures: ['ESCENA_INVITADOS/GRP_OVERLAYS/OBS_MASTER_TICKER: Timeout de solicitud OBS (item #14)'],
          untouchedNonManagedSources: 3,
          cameraTouched: false,
          audioTouched: false,
          streamTouched: false,
          recordingTouched: false,
          publishedContentPreserved: true,
          completedAt: new Date(now).toISOString(),
        },
      };
    case 'operator_audit_trail':
      return {
        ...base,
        scenarioId: 'operator_audit_trail',
        bannerLabel: 'LABORATORIO 11 — OPERATOR AUDIT TRAIL (SANITIZADO SIN SECRETOS)',
        operationalState: 'ON_AIR_CONFIRMED',
        streamActive: true,
        showPreflightPanel: false,
        showAuditPanel: true,
      };
    case 'viewport_1366x768':
      return {
        ...base,
        scenarioId: 'viewport_1366x768',
        bannerLabel: 'LABORATORIO 12 — VIEWPORT 1366×768 (SIN SOLAPAMIENTOS)',
        operationalState: 'OFF_AIR_CONFIRMED',
        streamActive: false,
        showPreflightPanel: true,
        showAuditPanel: false,
      };
    default:
      return null;
  }
}
