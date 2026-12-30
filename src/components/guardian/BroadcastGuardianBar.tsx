/**
 * OBS MASTER V5.0 — Broadcast Guardian Operator Safety Console (Checkpoints 06.8, 06.9, 06.16, 06.18).
 *
 * Renders:
 * - Production Mode badge (DIRECT_OBS_YOUTUBE / EXTERNAL_PLATFORM_WORKFLOW)
 * - Explicit Operational State indicator (never ambiguous, never hiding UNKNOWN)
 * - Preflight Engine checklist (REQUIRED / WARNING / INFORMATIONAL / UNSUPPORTED / UNKNOWN)
 * - Explicitly separated StartStream and StopStream controls with action-bound expiring confirmations
 * - Emergency Graphics Clear (ALL_CLEAR / PARTIAL / OBS_DISCONNECTED) structured feedback
 * - Live Graphic Protection banner
 * - Sanitized Operator Audit Trail panel
 * - Safe keyboard shortcut guard (ignores repeat events and focused input/editable fields)
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  EyeOff,
  FileText,
  Info,
  Lock,
  Radio,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
  XCircle,
} from 'lucide-react';
import type { OBSStatus } from '../../types';
import {
  DIRECT_OBS_YOUTUBE_PROFILE,
  EXTERNAL_PLATFORM_PROFILE,
  type ConfirmationGrant,
  type EmergencyClearReport,
  type OperationalState,
  type OperatorAuditEntry,
  type ProductionProfile,
  type ProductionProfileConfig,
} from '../../services/guardian/guardianTypes';
import { evaluatePreflight, type PreflightReport } from '../../services/guardian/preflightEngine';
import {
  broadcastGuardian,
  deriveOperationalState,
  type GuardianContextSnapshot,
} from '../../services/guardian/broadcastGuardian';
import type { GuardianLabScenarioState } from '../../services/guardian/guardianLabScenarios';
import { createEmptyReconciledGraph } from '../../services/obsStateReconciler';
import { obsService } from '../../services/obsWebSocket';
import {
  telemetryEngine,
  GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
  type MissionControlSnapshot,
} from '../../services/telemetry/telemetryEngine';

/**
 * Pure keyboard safety guard (F06-35):
 * Blocks repeated keydown events (`e.repeat`) and any keystroke while an operator
 * is typing in an input, textarea, select, or contentEditable element.
 */
export function isProtectedShortcutIgnored(event: {
  repeat?: boolean;
  target?: EventTarget | { tagName?: string; isContentEditable?: boolean } | null;
}): boolean {
  if (event.repeat) return true;
  const tgt = event.target as { tagName?: string; isContentEditable?: boolean } | null | undefined;
  const tag = String(tgt?.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tgt?.isContentEditable) return true;
  return false;
}

interface BroadcastGuardianBarProps {
  obsStatus: OBSStatus;
  productionProfile?: ProductionProfile;
  onChangeProductionProfile?: (next: ProductionProfile) => void;
  emergencyClearReport?: EmergencyClearReport | null;
  emergencyClearBusy?: boolean;
  onDismissEmergencyClearReport?: () => void;
  linkedBrowserSourcesCount: number;
  pendingComponentsCount: number;
  onEmergencyGraphicsClear: () => Promise<EmergencyClearReport | void> | void;
  onShowFeedback?: (message: string) => void;
  auditRefreshKey?: number;
}

function stateBadgeStyle(state: OperationalState): { label: string; cls: string; dot: string } {
  switch (state) {
    case 'ON_AIR_CONFIRMED':
      return {
        label: 'ON AIR — OBS CONFIRMED',
        cls: 'bg-rose-500/20 text-rose-200 border-rose-500/60',
        dot: 'bg-rose-500 animate-pulse',
      };
    case 'OFF_AIR_CONFIRMED':
      return {
        label: 'OFF AIR — READY',
        cls: 'bg-emerald-500/15 text-emerald-200 border-emerald-500/40',
        dot: 'bg-emerald-400',
      };
    case 'STREAM_RECONNECTING':
      return {
        label: 'STREAM RECONNECTING',
        cls: 'bg-amber-500/20 text-amber-200 border-amber-500/50',
        dot: 'bg-amber-400 animate-pulse',
      };
    case 'TRANSITION_IN_PROGRESS':
      return {
        label: 'OPERATION IN PROGRESS',
        cls: 'bg-sky-500/20 text-sky-200 border-sky-500/40',
        dot: 'bg-sky-400 animate-pulse',
      };
    case 'OBS_SYNCHRONIZING':
      return {
        label: 'OBS SYNCHRONIZING',
        cls: 'bg-sky-500/15 text-sky-200 border-sky-500/40',
        dot: 'bg-sky-400',
      };
    case 'OBS_DISCONNECTED':
      return {
        label: 'OBS DISCONNECTED',
        cls: 'bg-slate-800/80 text-slate-300 border-slate-600/60',
        dot: 'bg-slate-500',
      };
    case 'STATE_UNKNOWN':
    default:
      return {
        label: 'STATE UNKNOWN',
        cls: 'bg-amber-950/60 text-amber-200 border-amber-500/60',
        dot: 'bg-amber-400',
      };
  }
}

export const BroadcastGuardianBar: React.FC<BroadcastGuardianBarProps> = ({
  obsStatus,
  productionProfile,
  onChangeProductionProfile,
  emergencyClearReport,
  emergencyClearBusy,
  onDismissEmergencyClearReport,
  linkedBrowserSourcesCount,
  pendingComponentsCount,
  onEmergencyGraphicsClear,
  onShowFeedback,
  auditRefreshKey,
}) => {
  const [labScenario, setLabScenario] = useState<GuardianLabScenarioState | null>(null);
  useEffect(() => {
    // 08.1.B — Compile-time exclusion of lab simulations from production builds!
    // When VITE_OBS_LAB_SIMULATIONS is not 'true', Vite/Rolldown statically tree-shakes
    // guardianLabScenarios out of dist/ and app.asar completely (zero production simulation bypasses).
    if (import.meta.env.VITE_OBS_LAB_SIMULATIONS !== 'true') return;
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('obsLabMode') !== '1') return;
    const scenarioParam = params.get('guardianScenario');
    if (!scenarioParam) return;
    let active = true;
    void import('../../services/guardian/guardianLabScenarios').then(({ buildGuardianLabScenario }) => {
      if (!active) return;
      const built = buildGuardianLabScenario(scenarioParam);
      if (!built) return;
      setLabScenario(built);
      setProfileMode(built.profile.mode);
      setShowPreflight(built.showPreflightPanel);
      setShowAudit(built.showAuditPanel);
      setLocalPanicReport(built.panicReport);
      setActiveModal(built.activeModal);
      setAuditEntries(built.auditEntries);
    });
    return () => { active = false; };
  }, []);

  const [localProfileMode, setLocalProfileMode] = useState<ProductionProfile>(
    labScenario?.profile.mode ?? productionProfile ?? 'DIRECT_OBS_YOUTUBE',
  );
  const profileMode: ProductionProfile = labScenario
    ? labScenario.profile.mode
    : (productionProfile ?? localProfileMode);
  const setProfileMode = (next: ProductionProfile) => {
    if (labScenario) return;
    if (next === profileMode) return;
    setActiveModal(null);
    setTypedStopKeyword('');
    if (onChangeProductionProfile) {
      onChangeProductionProfile(next);
    } else {
      broadcastGuardian.setProductionProfile(next);
      broadcastGuardian.invalidateAllConfirmations('PROFILE_CHANGED');
      setLocalProfileMode(next);
    }
  };
  const [showPreflight, setShowPreflight] = useState<boolean>(labScenario?.showPreflightPanel ?? false);
  const [showAudit, setShowAudit] = useState<boolean>(labScenario?.showAuditPanel ?? false);
  const [localPanicReport, setLocalPanicReport] = useState<EmergencyClearReport | null>(labScenario?.panicReport ?? null);
  const panicReport: EmergencyClearReport | null = labScenario
    ? (labScenario.panicReport ?? null)
    : (emergencyClearReport !== undefined ? emergencyClearReport : localPanicReport);
  const [localPanicBusy, setLocalPanicBusy] = useState(false);
  const panicBusy = Boolean(emergencyClearBusy || localPanicBusy);
  const [streamBusy, setStreamBusy] = useState(false);
  const [guardianStatusNote, setGuardianStatusNote] = useState<string>('');
  const [typedStopKeyword, setTypedStopKeyword] = useState<string>('');
  const [activeModal, setActiveModal] = useState<{
    kind: 'START_STREAM' | 'STOP_STREAM' | 'PUBLISH_GRAPHIC';
    title: string;
    subtitle: string;
    actionLabel: string;
    tone: 'amber' | 'rose';
    grant: ConfirmationGrant;
    requireTypedKeyword?: string;
    extraNotice?: string;
  } | null>(labScenario?.activeModal ?? null);

  const [auditEntries, setAuditEntries] = useState<OperatorAuditEntry[]>(
    labScenario?.auditEntries ?? broadcastGuardian.getAuditTrail(),
  );

  const profile: ProductionProfileConfig =
    profileMode === 'DIRECT_OBS_YOUTUBE' ? DIRECT_OBS_YOUTUBE_PROFILE : EXTERNAL_PLATFORM_PROFILE;

  useEffect(() => {
    if (labScenario) return;
    setAuditEntries(broadcastGuardian.getAuditTrail());
  }, [labScenario, emergencyClearReport, auditRefreshKey]);

  // Close stale confirmation modals if session output profile changes externally
  useEffect(() => {
    if (labScenario) return;
    broadcastGuardian.setProductionProfile(profileMode);
    setActiveModal(null);
    setTypedStopKeyword('');
  }, [labScenario, profileMode]);

  const refreshAudit = () => {
    if (!labScenario) {
      setAuditEntries(broadcastGuardian.getAuditTrail());
    }
  };

  // Safe keyboard guard (F06-35): never trigger repeated shortcuts or fire while typing in inputs
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isProtectedShortcutIgnored(event)) return;
      if (event.key === 'Escape' && activeModal && !labScenario) {
        setActiveModal(null);
        setTypedStopKeyword('');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeModal, labScenario]);

  // 09H: Reactive subscription to TelemetryEngine so Guardian & Preflight update in real time
  // whenever Graphics Engine, Host, Audio, or Alerts change—even when obsStatus does not change.
  const [liveTelemetry, setLiveTelemetry] = useState<MissionControlSnapshot>(() => telemetryEngine.getSnapshot());
  useEffect(() => {
    if (labScenario) return;
    return telemetryEngine.subscribe((next) => {
      setLiveTelemetry(next);
    });
  }, [labScenario]);

  const liveDiagnostics = obsService.getDiagnostics();

  const runtimeContext: GuardianContextSnapshot = useMemo(() => {
    if (labScenario) {
      const labGraph = createEmptyReconciledGraph(4);
      labGraph.currentProgramScene = labScenario.obsProgramScene;
      labGraph.currentPreviewScene = labScenario.obsPreviewScene;
      labGraph.graphComplete = labScenario.obsConnected && labScenario.operationalState !== 'STATE_UNKNOWN';
      labGraph.synchronized = labGraph.graphComplete;
      labGraph.stale = !labGraph.graphComplete;
      labGraph.revision = 30;
      return {
        obsConnectionState: labScenario.obsConnected ? 'READY' : 'DISCONNECTED',
        obsConnectionGeneration: 4,
        obsAuthenticated: labScenario.obsConnected,
        obsSynchronized: labGraph.synchronized,
        obsGraph: labGraph,
        obsStateFreshnessMs: labGraph.synchronized ? 180 : null,
        streamActive: labScenario.obsConnected ? labScenario.streamActive : null,
        streamReconnecting: false,
        recordingActive: false,
        virtualCamActive: false,
        studioMode: labScenario.obsStudioMode,
        sceneCollectionName: 'STDQ_DIRECTO_YOUTUBE',
        sceneCollectionKnown: labScenario.obsConnected,
        graphicsEngineStatus: labScenario.scenarioId === 'preflight_blocked' ? 'DEGRADED' : 'READY',
        persistenceBlocked: labScenario.scenarioId === 'preflight_blocked',
        publishedMediaUrls: new Set<string>(),
        publishedGraphicStates: {},
        stationRevision: 18,
        audioSources: [
          { sourceName: 'AUDIO — SONOBUS', existsInObs: true, muted: false, signalActive: false },
        ],
        activeFps: 30,
        hostAvailableMemoryGib: 11.4,
        hostCpuTempC: 61.5,
        activeAlertCount: labScenario.scenarioId === 'preflight_blocked' ? 2 : 0,
        criticalAlertCount: labScenario.scenarioId === 'preflight_blocked' ? 2 : 0,
      };
    }
    const graph = obsService.getReconciledGraph();
    return {
      obsConnectionState: liveDiagnostics.connectionState,
      obsConnectionGeneration: liveDiagnostics.connectionGeneration,
      obsAuthenticated: liveDiagnostics.authenticated,
      obsSynchronized: liveDiagnostics.synchronized,
      obsGraph: graph,
      obsStateFreshnessMs: liveDiagnostics.stateFreshnessMs,
      // 09F-R1: NEVER coerce null stream/record/virtualCam states into false; preserve null as UNKNOWN.
      streamActive: liveDiagnostics.authenticated && graph.streamActive !== null ? graph.streamActive : null,
      streamReconnecting: Boolean(liveTelemetry.streamReconnecting),
      recordingActive: liveDiagnostics.authenticated && graph.recordingActive !== null ? graph.recordingActive : null,
      virtualCamActive: liveDiagnostics.authenticated && graph.virtualCamActive !== null ? graph.virtualCamActive : null,
      studioMode: graph.studioMode === true,
      sceneCollectionName: 'default',
      sceneCollectionKnown: liveDiagnostics.synchronized && graph.graphComplete,
      graphicsEngineStatus: liveTelemetry.graphics.status,
      graphicsEngineFreshnessMs: liveTelemetry.graphics.freshnessMs ?? null,
      graphicsEngineStale: Boolean(liveTelemetry.graphics.stale),
      graphicsEngineStatusReason: liveTelemetry.graphics.statusReason,
      graphicsEngineInstanceId: liveTelemetry.graphics.instanceId,
      graphicsEngineDataDirHash: liveTelemetry.graphics.dataDirHash ?? null,
      persistenceBlocked: liveTelemetry.graphics.recoveryBlocked,
      persistenceStatus: liveTelemetry.graphics.persistenceStatus,
      recoveryStatus: liveTelemetry.graphics.recoveryAction,
      publishedMediaUrls: new Set<string>(),
      publishedGraphicStates: {},
      stationRevision: liveTelemetry.graphics.publishedRevision ?? 0,
      audioSources: liveTelemetry.audio.sources.map((src) => ({
        sourceName: src.sourceName,
        existsInObs: src.existsInObs,
        muted: src.muted,
        signalActive: src.signalActive,
      })),
      targetFps: liveTelemetry.frames.targetFps ?? graph.videoSettings?.fps ?? null,
      activeFps: liveTelemetry.frames.activeFps,
      hostAvailableMemoryGib: liveTelemetry.host.memoryAvailableGib,
      hostCpuTempC: liveTelemetry.host.cpuPackageTempC,
      activeAlertCount: liveTelemetry.activeAlerts.length,
      criticalAlertCount: liveTelemetry.activeAlerts.filter((a) => a.severity === 'CRITICAL').length,
    };
  }, [labScenario, liveDiagnostics, liveTelemetry, obsStatus]);

  const operationalState: OperationalState = labScenario
    ? labScenario.operationalState
    : deriveOperationalState(runtimeContext);

  const preflight: PreflightReport = useMemo(() => {
    if (labScenario) return labScenario.preflight;
    return evaluatePreflight({
      profile,
      obsConnectionState: runtimeContext.obsConnectionState,
      obsAuthenticated: runtimeContext.obsAuthenticated,
      obsSynchronized: runtimeContext.obsSynchronized,
      obsGraphComplete: runtimeContext.obsGraph.graphComplete,
      obsStateFreshnessMs: runtimeContext.obsStateFreshnessMs,
      currentProgramScene: runtimeContext.obsGraph.currentProgramScene,
      sceneCollectionKnown: runtimeContext.sceneCollectionKnown,
      streamActive: runtimeContext.streamActive,
      recordingActive: runtimeContext.recordingActive,
      virtualCamActive: runtimeContext.virtualCamActive,
      graphicsEngineStatus: runtimeContext.graphicsEngineStatus,
      graphicsEngineFreshnessMs: runtimeContext.graphicsEngineFreshnessMs,
      maxGraphicsFreshnessMs: GRAPHICS_HEALTH_MAX_FRESHNESS_MS,
      graphicsEngineStale: runtimeContext.graphicsEngineStale,
      graphicsEngineStatusReason: runtimeContext.graphicsEngineStatusReason,
      persistenceBlocked: runtimeContext.persistenceBlocked,
      persistenceStatus: runtimeContext.persistenceStatus,
      recoveryStatus: runtimeContext.recoveryStatus,
      managedGraphicsBoundCount: linkedBrowserSourcesCount,
      audioSources: runtimeContext.audioSources,
      targetFps: runtimeContext.targetFps,
      activeFps: runtimeContext.activeFps,
      hostAvailableMemoryGib: runtimeContext.hostAvailableMemoryGib,
      hostCpuTempC: runtimeContext.hostCpuTempC,
      gpuUtilizationSupported: liveTelemetry.host.gpus.some((g) => g.utilizationQuality === 'VALID'),
      activeAlertCount: runtimeContext.activeAlertCount,
      criticalAlertCount: runtimeContext.criticalAlertCount,
    });
  }, [labScenario, profile, runtimeContext, linkedBrowserSourcesCount, liveTelemetry]);

  const preflightLabel = preflight.readyToStart
    ? preflight.warningCount > 0
      ? 'READY_WITH_WARNINGS'
      : 'READY'
    : 'BLOCKED';

  const badge = stateBadgeStyle(operationalState);

  const buildFreshGuardianContext = async (options?: {
    requireEngineRevalidation?: boolean;
    forceObsRevalidation?: boolean;
  }): Promise<GuardianContextSnapshot> => {
    const requireEngine = options?.requireEngineRevalidation !== false;
    const diagNow = obsService.getDiagnostics();
    const needsObsRevalidate =
      Boolean(options?.forceObsRevalidation)
      || (
        diagNow.authenticated
        && (
          diagNow.stateFreshnessMs === null
          || diagNow.stateFreshnessMs > 10_000
          || (diagNow.programSourcesFreshnessMs !== undefined && (diagNow.programSourcesFreshnessMs === null || diagNow.programSourcesFreshnessMs > 10_000))
        )
      );

    const [, obsRevalOk] = await Promise.all([
      requireEngine ? telemetryEngine.revalidateGraphicsEngineNow() : Promise.resolve(null),
      needsObsRevalidate && diagNow.authenticated
        ? obsService.revalidateCriticalEvidence({ force: Boolean(options?.forceObsRevalidation) })
        : Promise.resolve(!options?.forceObsRevalidation),
    ]);
    const obsRevalidationConfirmed = options?.forceObsRevalidation
      ? (diagNow.authenticated && obsRevalOk === true)
      : undefined;

    const freshDiag = obsService.getDiagnostics();
    const freshGraph = obsService.getReconciledGraph();
    const freshTel = telemetryEngine.getSnapshot();
    setLiveTelemetry(freshTel);

    return {
      obsConnectionState: freshDiag.connectionState,
      obsConnectionGeneration: freshDiag.connectionGeneration,
      obsAuthenticated: freshDiag.authenticated,
      obsSynchronized: freshDiag.synchronized,
      obsGraph: freshGraph,
      obsStateFreshnessMs: obsRevalidationConfirmed === false ? null : freshDiag.stateFreshnessMs,
      obsRevalidationConfirmed,
      streamActive: freshDiag.authenticated && freshGraph.streamActive !== null ? freshGraph.streamActive : null,
      streamReconnecting: Boolean(freshTel.streamReconnecting),
      recordingActive: freshDiag.authenticated && freshGraph.recordingActive !== null ? freshGraph.recordingActive : null,
      virtualCamActive: freshDiag.authenticated && freshGraph.virtualCamActive !== null ? freshGraph.virtualCamActive : null,
      studioMode: freshGraph.studioMode === true,
      sceneCollectionName: 'default',
      sceneCollectionKnown: freshDiag.synchronized && freshGraph.graphComplete,
      graphicsEngineStatus: freshTel.graphics.status,
      graphicsEngineFreshnessMs: freshTel.graphics.freshnessMs ?? null,
      graphicsEngineStale: Boolean(freshTel.graphics.stale),
      graphicsEngineStatusReason: freshTel.graphics.statusReason,
      graphicsEngineInstanceId: freshTel.graphics.instanceId,
      graphicsEngineDataDirHash: freshTel.graphics.dataDirHash ?? null,
      persistenceBlocked: freshTel.graphics.recoveryBlocked,
      persistenceStatus: freshTel.graphics.persistenceStatus,
      recoveryStatus: freshTel.graphics.recoveryAction,
      publishedMediaUrls: new Set<string>(),
      publishedGraphicStates: {},
      stationRevision: freshTel.graphics.publishedRevision ?? 0,
      audioSources: freshTel.audio.sources.map((src) => ({
        sourceName: src.sourceName,
        existsInObs: src.existsInObs,
        muted: src.muted,
        signalActive: src.signalActive,
      })),
      targetFps: freshTel.frames.targetFps ?? freshGraph.videoSettings?.fps ?? null,
      activeFps: freshTel.frames.activeFps,
      hostAvailableMemoryGib: freshTel.host.memoryAvailableGib,
      hostCpuTempC: freshTel.host.cpuPackageTempC,
      activeAlertCount: freshTel.activeAlerts.length,
      criticalAlertCount: freshTel.activeAlerts.filter((a) => a.severity === 'CRITICAL').length,
    };
  };

  const handleRequestStartStream = async () => {
    if (labScenario || streamBusy) return;
    broadcastGuardian.setProductionProfile(profileMode);
    const ctx = await buildFreshGuardianContext({ requireEngineRevalidation: true });
    const evaluation = broadcastGuardian.evaluateAction(ctx, {
      actionId: 'START_STREAM',
      targetKey: 'obs_stream_output',
    });
    refreshAudit();
    if (evaluation.decision === 'REQUIRE_CONFIRMATION') {
      const grant = broadcastGuardian.issueConfirmation(ctx, 'START_STREAM', 'obs_stream_output');
      setTypedStopKeyword('');
      setActiveModal({
        kind: 'START_STREAM',
        title: 'Confirmar Inicio de Transmisión (OBS Studio → YouTube)',
        subtitle: `Operación Clase D vinculada a OBS Gen #${grant.requiredConnectionGeneration} · OBS Rev #${grant.requiredStateRevision}. Expira en 15s.`,
        actionLabel: 'Confirmar StartStream en OBS',
        tone: 'amber',
        extraNotice:
          'OBS MASTER revalidará Graphics Engine y OBS al confirmar y enviará StartStream explícito (nunca ToggleStream). La recepción en YouTube Studio debe confirmarse externamente (estado: UNKNOWN).',
        grant,
      });
    } else {
      setGuardianStatusNote(`${evaluation.decision}: ${evaluation.message}`);
      onShowFeedback?.(evaluation.message);
    }
  };

  const handleRequestStopStream = async () => {
    if (labScenario || streamBusy) return;
    broadcastGuardian.setProductionProfile(profileMode);
    // 09H: Never block STOP_STREAM because of a START_STREAM-only Graphics Engine health issue.
    const ctx = await buildFreshGuardianContext({ requireEngineRevalidation: false });
    const evaluation = broadcastGuardian.evaluateAction(ctx, {
      actionId: 'STOP_STREAM',
      targetKey: 'obs_stream_output',
    });
    refreshAudit();
    if (evaluation.decision === 'REQUIRE_CONFIRMATION') {
      const grant = broadcastGuardian.issueConfirmation(ctx, 'STOP_STREAM', 'obs_stream_output');
      setTypedStopKeyword('');
      setActiveModal({
        kind: 'STOP_STREAM',
        title: 'Confirmar Detención de Transmisión EN VIVO',
        subtitle: `Operación Clase D vinculada a OBS Gen #${grant.requiredConnectionGeneration} · OBS Rev #${grant.requiredStateRevision}. Escribe DETENER para continuar.`,
        actionLabel: 'Confirmar StopStream en OBS',
        tone: 'rose',
        requireTypedKeyword: 'DETENER',
        extraNotice:
          'OBS MASTER enviará StopStream explícito a OBS Studio. Si cambia la conexión o pasan 15s, la confirmación caduca automáticamente.',
        grant,
      });
    } else {
      setGuardianStatusNote(`${evaluation.decision}: ${evaluation.message}`);
      onShowFeedback?.(evaluation.message);
    }
  };

  const handleConfirmModal = async () => {
    if (!activeModal || labScenario || streamBusy) return;
    if (activeModal.requireTypedKeyword && typedStopKeyword.trim().toUpperCase() !== activeModal.requireTypedKeyword) {
      return;
    }
    const modal = activeModal;
    setStreamBusy(true);
    try {
      const actionId = modal.kind === 'START_STREAM' ? 'START_STREAM' : 'STOP_STREAM';
      // 09H: Revalidate fresh Graphics Engine & OBS evidence at confirm time; NEVER reuse modal-captured runtimeContext!
      const freshConfirmCtx = await buildFreshGuardianContext({
        requireEngineRevalidation: actionId === 'START_STREAM',
        forceObsRevalidation: true,
      });
      const outcome = await broadcastGuardian.dispatchProtected(
        () => freshConfirmCtx,
        {
          actionId,
          targetKey: 'obs_stream_output',
          confirmationTokenId: modal.grant.tokenId,
        },
        async () => {
          const res = modal.kind === 'START_STREAM' ? await obsService.startStream() : await obsService.stopStream();
          if (res.outcome === 'OUTCOME_UNKNOWN') {
            throw new Error(res.error || 'OUTCOME_UNKNOWN: desconexión o timeout tras enviar el comando a OBS.');
          }
          if (res.outcome !== 'COMMAND_ACKNOWLEDGED' && res.outcome !== 'STATE_CONFIRMED') {
            throw new Error(res.error || `OBS rechazó la operación (${res.outcome}).`);
          }
          return res;
        },
      );
      setGuardianStatusNote(`${outcome.lifecycleState}: ${outcome.message}`);
      onShowFeedback?.(outcome.message);
      refreshAudit();
    } finally {
      setStreamBusy(false);
      setActiveModal(null);
      setTypedStopKeyword('');
    }
  };

  const handleEmergencyClear = async () => {
    if (labScenario || panicBusy) return;
    setLocalPanicBusy(true);
    try {
      const result = await onEmergencyGraphicsClear();
      if (result && typeof result === 'object' && 'status' in result && emergencyClearReport === undefined) {
        setLocalPanicReport(result);
      }
      refreshAudit();
    } finally {
      setLocalPanicBusy(false);
    }
  };

  const preflightPillStyle =
    preflightLabel === 'READY'
      ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
      : preflightLabel === 'READY_WITH_WARNINGS'
      ? 'bg-amber-500/15 text-amber-200 border-amber-500/40'
      : 'bg-rose-500/20 text-rose-200 border-rose-500/50';

  return (
    <section
      aria-label="Broadcast Guardian — Protección Operacional"
      className="rounded-2xl bg-[#111318] border border-white/10 p-4 space-y-3.5 shadow-xl"
    >
      {/* Synthetic Laboratory Banner (ONLY when ?guardianScenario is explicitly present) */}
      {labScenario && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-[11px] font-mono font-bold">
          <span>[ESCENARIO SINTÉTICO DE LABORATORIO — NO ES PRODUCCIÓN] {labScenario.bannerLabel}</span>
          <span>STDQ · BROADCAST-01 LAB</span>
        </div>
      )}

      {/* Primary Safety Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-sky-400 shrink-0" />
            <span className="text-xs font-extrabold uppercase tracking-wider text-white">
              Broadcast Guardian
            </span>
          </div>

          {/* Operational State Pill */}
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-mono font-bold ${badge.cls}`}
          >
            <span className={`w-2 h-2 rounded-full ${badge.dot}`} />
            {badge.label}
          </span>

          {/* Production Mode Selector (DIRECT_OBS_YOUTUBE vs EXTERNAL_PLATFORM_WORKFLOW) */}
          <div className="inline-flex items-center gap-1 rounded-lg bg-black/40 border border-white/10 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => !labScenario && setProfileMode('DIRECT_OBS_YOUTUBE')}
              className={`px-2 py-0.5 rounded-md font-semibold transition-all ${
                profileMode === 'DIRECT_OBS_YOUTUBE'
                  ? 'bg-sky-500/25 text-sky-200 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              title="Perfil principal de producción: OBS Studio transmite directamente a YouTube (VAAPI H264)"
            >
              Directo OBS → YouTube
            </button>
            <button
              type="button"
              onClick={() => !labScenario && setProfileMode('EXTERNAL_PLATFORM_WORKFLOW')}
              className={`px-2 py-0.5 rounded-md font-semibold transition-all ${
                profileMode === 'EXTERNAL_PLATFORM_WORKFLOW'
                  ? 'bg-purple-500/25 text-purple-200 border border-purple-500/40'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
              title="Compatibilidad histórica para flujos externos (Cámara Virtual / StreamYard)"
            >
              Flujo Externo
            </button>
          </div>

          {/* Preflight Status Pill */}
          <button
            type="button"
            onClick={() => setShowPreflight((v) => !v)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-mono font-bold transition-all ${preflightPillStyle}`}
            aria-expanded={showPreflight}
          >
            <span>PREFLIGHT: {preflightLabel}</span>
            <span className="opacity-75">
              ({preflight.blockingCount} bloq · {preflight.warningCount} adv)
            </span>
          </button>
        </div>

        {/* Separated Protected Stream Controls & Utilities (NEVER a single toggle!) */}
        <div className="flex flex-wrap items-center gap-2">
          {/* StartStream (explicit, never toggle) */}
          <button
            type="button"
            disabled={
              streamBusy
              || operationalState === 'ON_AIR_CONFIRMED'
              || operationalState === 'OBS_DISCONNECTED'
              || operationalState === 'STATE_UNKNOWN'
              || !preflight.readyToStart
            }
            onClick={handleRequestStartStream}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-emerald-600/25 hover:bg-emerald-600/35 border border-emerald-500/50 text-emerald-200 text-xs font-bold transition-all disabled:opacity-40 disabled:cursor-not-allowed"
            title="Iniciar transmisión en OBS Studio (requiere Preflight y confirmación explícita)"
          >
            <Radio className="w-3.5 h-3.5" />
            <span>Iniciar Transmisión</span>
          </button>

          {/* Visual separator so Start and Stop are never ambiguously adjacent */}
          <span className="h-5 w-px bg-white/15 mx-0.5" aria-hidden="true" />

          {/* StopStream (explicit, never toggle) */}
          <button
            type="button"
            disabled={
              streamBusy
              || (operationalState !== 'ON_AIR_CONFIRMED' && operationalState !== 'STREAM_RECONNECTING')
            }
            onClick={handleRequestStopStream}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600/25 hover:bg-rose-600/35 border border-rose-500/60 text-rose-200 text-xs font-bold transition-all disabled:opacity-35 disabled:cursor-not-allowed"
            title="Detener transmisión activa en OBS Studio (requiere doble confirmación)"
          >
            <Square className="w-3.5 h-3.5 fill-current" />
            <span>Detener Transmisión</span>
          </button>

          <span className="h-5 w-px bg-white/15 mx-0.5" aria-hidden="true" />

          {/* Emergency Graphics Clear */}
          <button
            type="button"
            disabled={panicBusy || pendingComponentsCount > 0}
            onClick={handleEmergencyClear}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-amber-200 text-xs font-bold transition-all disabled:opacity-40"
            title="Ocultar inmediatamente solo las gráficas Browser Source administradas. Nunca afecta cámara, audio ni emisión."
          >
            <EyeOff className="w-3.5 h-3.5" />
            <span>{panicBusy ? 'Despejando…' : 'Despeje de Gráficas'}</span>
          </button>

          {/* Operator Audit Trail Toggle */}
          <button
            type="button"
            onClick={() => {
              refreshAudit();
              setShowAudit((v) => !v);
            }}
            aria-expanded={showAudit}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-semibold transition-all ${
              showAudit
                ? 'bg-sky-500/20 text-sky-200 border-sky-500/40'
                : 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10'
            }`}
          >
            <FileText className="w-3.5 h-3.5" />
            <span>Auditoría ({auditEntries.length})</span>
          </button>
        </div>
      </div>

      <details className="guardian-runtime">
        <summary className="cursor-pointer text-xs text-slate-300">Detalles técnicos de Guardian</summary>
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 border-t border-white/5 pt-2">
        <div className="flex flex-wrap items-center gap-3 font-mono">
          <span>PERFIL: <strong className="text-slate-200">{profile.mode}</strong></span>
          <span>ENCODER: <strong className="text-slate-200">{profile.videoEncoderOwner}</strong></span>
          <span>V-CAM REQUERIDA: <strong className="text-slate-200">{profile.virtualCameraRequired ? 'SÍ' : 'NO'}</strong></span>
          <span>OBS GEN: <strong className="text-slate-200">#{runtimeContext.obsConnectionGeneration}</strong></span>
          <span>OBS REV: <strong className="text-slate-200">#{runtimeContext.obsGraph.revision}</strong></span>
          <span>PUB REV: <strong className="text-slate-200">#{runtimeContext.stationRevision}</strong></span>
        </div>
        <span className="text-[11px] text-slate-400">
          Guardian protege acciones desde OBS MASTER · Acciones directas en OBS Studio son externas.
        </span>
      </div>

      </details>

      {/* Guardian Status / Decision Feedback */}
      {guardianStatusNote && (
        <div
          role="status"
          className="px-3 py-2 rounded-xl bg-sky-500/10 border border-sky-500/30 text-xs text-sky-200 flex items-center justify-between gap-2"
        >
          <span>{guardianStatusNote}</span>
          <button
            type="button"
            onClick={() => setGuardianStatusNote('')}
            className="text-sky-300/70 hover:text-sky-200"
            aria-label="Cerrar aviso"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* STATE_UNKNOWN Explicit Warning */}
      {operationalState === 'STATE_UNKNOWN' && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-amber-950/40 border border-amber-500/50 flex items-start gap-2.5 text-xs text-amber-100"
        >
          <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <div className="font-bold text-amber-200">
              ESTADO OPERATIVO DESCONOCIDO (STATE_UNKNOWN) — Controles críticos bloqueados
            </div>
            <p className="text-amber-100/80 mt-0.5">
              OBS MASTER no puede confirmar si OBS está transmitiendo o qué gráficas permanecen visibles al aire.
              La edición de borradores en Content Studio continúa disponible; las acciones Clase C/D permanecen protegidas hasta reconciliar con OBS.
            </p>
          </div>
        </div>
      )}

      {/* Live Graphic Protection Notice */}
      {labScenario?.protectedGraphicNotice && (
        <div
          role="status"
          className="p-3 rounded-xl bg-rose-950/35 border border-rose-500/50 flex items-start justify-between gap-3 text-xs"
        >
          <div className="flex items-start gap-2.5">
            <Lock className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold text-rose-200">
                  GRÁFICA PROTEGIDA AL AIRE: {labScenario.protectedGraphicNotice.graphicName}
                </span>
                <span className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-500/50 text-[10px] font-mono font-bold text-rose-200">
                  {labScenario.protectedGraphicNotice.state}
                </span>
              </div>
              <p className="text-slate-300 mt-1">{labScenario.protectedGraphicNotice.message}</p>
              <div className="mt-1 font-mono text-[11px] text-slate-400">
                Escena Program: <strong className="text-slate-200">{labScenario.protectedGraphicNotice.sceneName}</strong>
                {' · '}
                Fuente OBS: <strong className="text-slate-200">{labScenario.protectedGraphicNotice.sourceName}</strong>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Emergency Graphics Clear Structured Report (ALL_CLEAR / PARTIAL / OBS_DISCONNECTED) */}
      {panicReport && (
        <div
          role="status"
          className={`p-3 rounded-xl border text-xs space-y-1.5 ${
            panicReport.status === 'ALL_CLEAR'
              ? 'bg-emerald-950/35 border-emerald-500/45 text-emerald-100'
              : panicReport.status === 'PARTIAL'
              ? 'bg-amber-950/45 border-amber-500/55 text-amber-100'
              : 'bg-rose-950/40 border-rose-500/50 text-rose-100'
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold">
              {panicReport.status === 'ALL_CLEAR' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              ) : (
                <AlertTriangle className="w-4 h-4 text-amber-400" />
              )}
              <span>DESPEJE DE EMERGENCIA — {panicReport.status}</span>
            </div>
            {!labScenario && (
              <button
                type="button"
                onClick={() => {
                  if (onDismissEmergencyClearReport) onDismissEmergencyClearReport();
                  else setLocalPanicReport(null);
                }}
                className="opacity-70 hover:opacity-100"
                aria-label="Cerrar reporte de pánico"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
          <p>
            {panicReport.status === 'ALL_CLEAR'
              ? `Despeje verificado: ${panicReport.hiddenSources}/${panicReport.attemptedManagedSources} Browser Sources gestionadas ocultadas${(panicReport.alreadyHiddenManagedSources ?? 0) > 0 ? ` (${panicReport.alreadyHiddenManagedSources} ya ocultas)` : ''}. Cámara, audio, grabación y transmisión intactos.`
              : panicReport.status === 'PARTIAL'
              ? `Despeje PARCIAL: ${panicReport.hiddenSources}/${panicReport.attemptedManagedSources} ocultadas, ${panicReport.failures.length} incidencia(s) pendiente(s). Verificar en OBS Studio.`
              : panicReport.htmlCleared
              ? 'OBS desconectado: gráficas HTML locales ocultadas, sin confirmación del apagado de fuentes en OBS Studio.'
              : 'No se pudo confirmar el despeje completo en OBS Studio.'}
          </p>
          <div className="flex flex-wrap gap-3 font-mono text-[11px] opacity-90">
            <span>Ocultadas: <strong>{panicReport.hiddenSources}/{panicReport.attemptedManagedSources}</strong></span>
            <span>URL verificadas: <strong>{panicReport.identityVerifiedCount ?? 0}</strong></span>
            <span>Excluidas/Ajenas: <strong>{panicReport.excludedSources?.length ?? 0}</strong></span>
            {(panicReport.uncertainSources?.length ?? 0) > 0 && (
              <span>Inciertas (sin tocar): <strong>{panicReport.uncertainSources?.length}</strong></span>
            )}
            <span>No-gráficas intactas: <strong>{panicReport.untouchedNonManagedSources}</strong></span>
            <span>Cámara/Audio/Stream: <strong>INTACTOS</strong></span>
            <span>Contenido publicado: <strong>PRESERVADO</strong></span>
          </div>
          {panicReport.excludedSources && panicReport.excludedSources.length > 0 && (
            <div className="text-[11px] font-mono text-slate-300/90">
              Excluidas (preservadas): {panicReport.excludedSources.map((s) => `${s.container}/${s.sourceName} (${s.reason})`).join(' · ')}
            </div>
          )}
          {panicReport.failures.length > 0 && (
            <ul className="list-disc pl-5 text-amber-200 font-mono text-[11px] pt-1">
              {panicReport.failures.map((f, idx) => (
                <li key={idx}>{f}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Preflight Checklist Panel */}
      {showPreflight && (
        <div className="rounded-xl bg-black/40 border border-white/10 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-extrabold uppercase tracking-wider text-white">
                Preflight Engine — Verificación Previa a Transmisión
              </h4>
              <p className="text-[11px] text-slate-400">
                Perfil {preflight.profileMode} · {preflight.blockingCount} bloqueos requeridos · {preflight.warningCount} advertencias.
              </p>
            </div>
            <span className={`px-2 py-0.5 rounded-md border text-[10px] font-mono font-bold ${preflightPillStyle}`}>
              {preflightLabel}
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2">
            {preflight.checks.map((chk) => {
              const icon =
                chk.status === 'PASS' ? (
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                ) : chk.status === 'FAIL' ? (
                  <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                ) : chk.status === 'WARN' ? (
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                ) : (
                  <Info className="w-3.5 h-3.5 text-slate-400 shrink-0 mt-0.5" />
                );
              const borderCls =
                chk.status === 'FAIL'
                  ? 'border-rose-500/40 bg-rose-950/20'
                  : chk.status === 'WARN'
                  ? 'border-amber-500/35 bg-amber-950/15'
                  : 'border-white/10 bg-white/[0.02]';
              return (
                <div key={chk.checkId} className={`p-2 rounded-lg border text-[11px] flex items-start gap-2 ${borderCls}`}>
                  {icon}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="font-bold text-slate-100">{chk.label}</span>
                      <span className="px-1 py-0.2 rounded bg-black/50 border border-white/10 text-[9px] font-mono text-slate-300">
                        {chk.severity} · {chk.status}
                      </span>
                    </div>
                    <p className="text-slate-400 leading-snug mt-0.5">{chk.detail}</p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Sanitized Operator Audit Trail Panel */}
      {showAudit && (
        <div className="rounded-xl bg-black/40 border border-white/10 p-3.5 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="text-xs font-extrabold uppercase tracking-wider text-white">
                Registro de Auditoría del Operador (Sanitizado · Sin Secretos)
              </h4>
              <p className="text-[11px] text-slate-400">
                Buffer acotado (máx. 500 eventos). Se exporta sanitizado en el paquete de incidentes de Mission Control.
              </p>
            </div>
            <span className="text-[10px] font-mono text-slate-400">{auditEntries.length} registros</span>
          </div>

          {auditEntries.length === 0 ? (
            <p className="text-xs text-slate-500 py-2">Sin operaciones registradas en esta sesión.</p>
          ) : (
            <div className="overflow-x-auto max-h-56 overflow-y-auto">
              <table className="w-full text-left border-collapse text-[11px] font-mono">
                <thead>
                  <tr className="border-b border-white/10 text-slate-400 text-[10px]">
                    <th className="py-1 pr-2">HORA UTC</th>
                    <th className="py-1 pr-2">CLASE</th>
                    <th className="py-1 pr-2">ACCIÓN</th>
                    <th className="py-1 pr-2">DECISIÓN</th>
                    <th className="py-1 pr-2">DESPACHO</th>
                    <th className="py-1 pr-2">GEN/REV</th>
                    <th className="py-1">RESULTADO</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/5 text-slate-200">
                  {auditEntries.slice(0, 12).map((entry, idx) => (
                    <tr key={`${entry.requestedAt}-${entry.actionId}-${idx}`}>
                      <td className="py-1.5 pr-2 whitespace-nowrap text-slate-400">
                        {entry.requestedAt.slice(11, 19)}
                      </td>
                      <td className="py-1.5 pr-2">
                        <span className="px-1.5 py-0.5 rounded bg-white/10 text-[10px] font-bold">
                          {entry.operationClass.slice(0, 1)}
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 whitespace-nowrap text-sky-300">{entry.actionId}</td>
                      <td className="py-1.5 pr-2 whitespace-nowrap">
                        <span
                          className={
                            entry.decision === 'DENY'
                              ? 'text-rose-300 font-bold'
                              : entry.decision === 'REQUIRE_CONFIRMATION'
                              ? 'text-amber-300 font-bold'
                              : 'text-emerald-300 font-bold'
                          }
                        >
                          {entry.decision}
                        </span>
                      </td>
                      <td className="py-1.5 pr-2 whitespace-nowrap text-slate-300">{entry.dispatchStatus}</td>
                      <td className="py-1.5 pr-2 whitespace-nowrap text-slate-400">
                        g{entry.connectionGeneration}/r{entry.stateRevision}
                      </td>
                      <td className="py-1.5 text-slate-300 font-sans text-[11px]">{entry.result}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Action-Bound Expiring Confirmation Modal (Class C/D Operations) */}
      {activeModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="guardian-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
        >
          <div
            className={`w-full max-w-lg rounded-2xl bg-[#13161D] border-2 shadow-2xl p-5 space-y-4 ${
              activeModal.tone === 'rose' ? 'border-rose-500/70' : 'border-amber-500/70'
            }`}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Shield
                  className={`w-5 h-5 shrink-0 mt-0.5 ${
                    activeModal.tone === 'rose' ? 'text-rose-400' : 'text-amber-400'
                  }`}
                />
                <div>
                  <h3 id="guardian-modal-title" className="text-sm font-extrabold text-white">
                    {activeModal.title}
                  </h3>
                  <p className="text-xs text-slate-300 mt-1">{activeModal.subtitle}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !labScenario && setActiveModal(null)}
                className="text-slate-400 hover:text-white"
                aria-label="Cancelar confirmación"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Bound Context Metadata (TOCTOU visibility) */}
            <div className="grid grid-cols-2 gap-2 p-3 rounded-xl bg-black/50 border border-white/10 text-[11px] font-mono">
              <div>
                <span className="text-slate-400 block">ACCIÓN VINCULADA</span>
                <strong className="text-white">{activeModal.grant.actionId}</strong>
              </div>
              <div>
                <span className="text-slate-400 block">GRANT ID (USO ÚNICO)</span>
                <strong className="text-sky-300">{activeModal.grant.tokenId}</strong>
              </div>
              <div>
                <span className="text-slate-400 block">GENERACIÓN / REVISIÓN</span>
                <strong className="text-white">
                  Gen #{activeModal.grant.requiredConnectionGeneration} · Rev #{activeModal.grant.requiredStateRevision}
                </strong>
              </div>
              <div>
                <span className="text-slate-400 block">ESCENA PROGRAM</span>
                <strong className="text-emerald-300 truncate block">
                  {activeModal.grant.requiredProgramScene || 'Sin confirmar'}
                </strong>
              </div>
            </div>

            {activeModal.extraNotice && (
              <p className="text-xs text-slate-300 bg-white/[0.03] border border-white/10 rounded-xl p-2.5">
                {activeModal.extraNotice}
              </p>
            )}

            {activeModal.requireTypedKeyword && (
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-rose-200">
                  Escribe <span className="font-mono bg-rose-500/20 px-1.5 py-0.5 rounded">{activeModal.requireTypedKeyword}</span> para habilitar la confirmación:
                </label>
                <input
                  type="text"
                  value={typedStopKeyword}
                  onChange={(e) => setTypedStopKeyword(e.target.value)}
                  placeholder={activeModal.requireTypedKeyword}
                  className="w-full rounded-xl bg-black/60 border border-rose-500/40 px-3 py-2 text-sm font-mono text-white focus:outline-none focus:border-rose-400"
                />
              </div>
            )}

            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="inline-flex items-center gap-1 text-[11px] font-mono text-slate-400">
                <Clock className="w-3.5 h-3.5" />
                Caduca en 15s · Revalidación TOCTOU antes de enviar
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    if (!labScenario) {
                      setActiveModal(null);
                      setTypedStopKeyword('');
                    }
                  }}
                  className="px-3.5 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-bold text-slate-200"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  disabled={
                    streamBusy
                    || (Boolean(activeModal.requireTypedKeyword)
                      && typedStopKeyword.trim().toUpperCase() !== activeModal.requireTypedKeyword)
                  }
                  onClick={handleConfirmModal}
                  className={`px-4 py-2 rounded-xl text-xs font-extrabold text-white transition-all disabled:opacity-40 disabled:cursor-not-allowed ${
                    activeModal.tone === 'rose'
                      ? 'bg-rose-600 hover:bg-rose-500'
                      : 'bg-amber-600 hover:bg-amber-500'
                  }`}
                >
                  {streamBusy ? 'Ejecutando…' : activeModal.actionLabel}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
