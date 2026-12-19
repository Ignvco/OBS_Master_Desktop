/**
 * OBS MASTER V5.0 — Honest OBS Video Format Presentation Helper (Fase 09H).
 *
 * Replaces static "FORMATO NO VERIFICADO" with real, read-only OBS `GetVideoSettings`
 * evidence while strictly separating configured target video settings from measured
 * render FPS, encoder output, pixel verification, and YouTube ingest.
 */
import type { OBSStatus } from '../types/index.ts';
import type { OBSCommunicationDiagnostics } from '../services/obsWebSocket.ts';

export interface OBSVideoFormatBadge {
  verified: boolean;
  scaled: boolean;
  label: string;
  detail: string;
  reason: string;
  tone: 'emerald' | 'amber' | 'rose' | 'slate';
}

export function formatObsVideoSettingsBadge(
  obsStatus: Partial<OBSStatus>,
  diagnostics?: Partial<OBSCommunicationDiagnostics> | null,
  maxFreshnessMs = 10_000,
): OBSVideoFormatBadge {
  const state = diagnostics?.connectionState ?? obsStatus.connectionState ?? (obsStatus.connected ? 'IDENTIFIED' : 'DISCONNECTED');
  const authenticated = diagnostics?.authenticated ?? Boolean(obsStatus.protocolAuthenticated ?? obsStatus.authenticated);
  const synchronized = diagnostics?.synchronized ?? Boolean(obsStatus.stateSynchronized);
  const freshnessMs = diagnostics?.stateFreshnessMs ?? null;
  const stale = freshnessMs !== null && freshnessMs > maxFreshnessMs;

  if (!authenticated || ['DISCONNECTED', 'CONNECTING', 'RECONNECTING', 'AUTH_FAILED', 'INCOMPATIBLE', 'CIRCUIT_OPEN', 'STOPPING'].includes(state)) {
    return {
      verified: false,
      scaled: false,
      label: 'FORMATO SIN VERIFICAR',
      detail: 'OBS desconectado o sin autenticar (sin lectura GetVideoSettings).',
      reason: 'OBS_DISCONNECTED',
      tone: 'slate',
    };
  }

  if (state !== 'READY' || !synchronized || stale) {
    const reasonText = stale
      ? `Evidencia OBS vencida (${freshnessMs} ms > ${maxFreshnessMs} ms).`
      : `Estado OBS ${state} — esperando reconciliación vigente.`;
    return {
      verified: false,
      scaled: false,
      label: 'FORMATO SIN VERIFICAR',
      detail: reasonText,
      reason: stale ? 'OBS_EVIDENCE_STALE' : `OBS_${state}`,
      tone: 'amber',
    };
  }

  const vs = obsStatus.videoSettings;
  if (!vs || obsStatus.videoSettingsStatus !== 'VERIFIED') {
    const reason = obsStatus.videoSettingsReason || 'Sin respuesta válida de GetVideoSettings';
    return {
      verified: false,
      scaled: false,
      label: 'FORMATO SIN VERIFICAR',
      detail: `${reason}. No se infiere resolución ni FPS.`,
      reason,
      tone: obsStatus.videoSettingsStatus === 'INVALID' ? 'rose' : 'amber',
    };
  }

  const fpsSuffix =
    vs.fpsDenominator > 1
      ? `${vs.fpsLabel} FPS (${vs.fpsNumerator}/${vs.fpsDenominator})`
      : `${vs.fpsLabel} FPS`;

  if (vs.scaled) {
    return {
      verified: true,
      scaled: true,
      label: `OBS: Base ${vs.baseWidth}×${vs.baseHeight} → Salida ${vs.outputWidth}×${vs.outputHeight} · ${fpsSuffix}`,
      detail: 'Ajustes OBS (GetVideoSettings). Base y salida difieren (reescalado activo). No verifica codificador, píxeles ni recepción YouTube.',
      reason: 'VERIFIED_SCALED',
      tone: 'amber',
    };
  }

  return {
    verified: true,
    scaled: false,
    label: `OBS: ${vs.outputWidth}×${vs.outputHeight} · ${fpsSuffix}`,
    detail: 'Ajustes OBS (GetVideoSettings). No verifica codificador, píxeles reales ni recepción en YouTube.',
    reason: 'VERIFIED',
    tone: 'emerald',
  };
}
