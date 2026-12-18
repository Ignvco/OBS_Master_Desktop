/**
 * OBS MASTER V5.0 — Evidence-Driven Handshake Pipeline & Status Presentation (Fase 09F / B01-RC2-004).
 * Pure helper shared by OBSSettingsTab, ConnectionModal, and regression tests so visual indicators
 * NEVER mark reconciliation complete from bare `connected === true` alone.
 */
import type { OBSStatus } from '../types/index.ts';
import type { OBSConnectionState } from '../services/obsProtocol.ts';

export type HandshakeStepState = 'idle' | 'active' | 'done' | 'degraded' | 'error';

export interface HandshakePresentation {
  connectionState: OBSConnectionState;
  steps: [HandshakeStepState, HandshakeStepState, HandshakeStepState, HandshakeStepState, HandshakeStepState];
  badgeLabel: string;
  badgeTone: 'emerald' | 'sky' | 'amber' | 'rose' | 'slate';
  liveBannerLabel: string;
  liveBannerTone: 'emerald' | 'sky' | 'amber';
}

export function deriveHandshakePresentation(status: Partial<OBSStatus>): HandshakePresentation {
  const state: OBSConnectionState = status.connectionState
    ?? (status.operationallyReady ? 'READY' : status.connected ? 'IDENTIFIED' : status.connecting ? 'CONNECTING' : 'DISCONNECTED');

  const transportUp = Boolean(status.transportConnected)
    || ['AUTHENTICATING', 'IDENTIFIED', 'SYNCHRONIZING', 'READY', 'DEGRADED'].includes(state);
  const authUp = Boolean(status.protocolAuthenticated)
    || ['IDENTIFIED', 'SYNCHRONIZING', 'READY', 'DEGRADED'].includes(state);
  const fullyReconciled = state === 'READY' && Boolean(status.operationallyReady) && Boolean(status.stateSynchronized);

  const step1: HandshakeStepState = transportUp
    ? 'done'
    : state === 'CONNECTING' || state === 'RECONNECTING'
      ? 'active'
      : state === 'CIRCUIT_OPEN' || state === 'AUTH_FAILED' || state === 'INCOMPATIBLE'
        ? 'error'
        : 'idle';

  const step2: HandshakeStepState =
    ['AUTHENTICATING', 'IDENTIFIED', 'SYNCHRONIZING', 'READY', 'DEGRADED'].includes(state)
    || status.handshakeStage === 'received_hello'
    || Boolean(status.obsWebSocketVersion)
      ? 'done'
      : state === 'INCOMPATIBLE'
        ? 'error'
        : 'idle';

  const step3: HandshakeStepState = authUp
    ? 'done'
    : state === 'AUTHENTICATING'
      ? 'active'
      : state === 'AUTH_FAILED' || state === 'INCOMPATIBLE'
        ? 'error'
        : 'idle';

  const step4: HandshakeStepState = authUp
    ? 'done'
    : state === 'AUTH_FAILED' || state === 'INCOMPATIBLE'
      ? 'error'
      : 'idle';

  const step5: HandshakeStepState = fullyReconciled
    ? 'done'
    : state === 'SYNCHRONIZING' || state === 'IDENTIFIED'
      ? 'active'
      : state === 'DEGRADED' || (state === 'READY' && !fullyReconciled)
        ? 'degraded'
        : 'idle';

  let badgeLabel = 'DESCONECTADO';
  let badgeTone: HandshakePresentation['badgeTone'] = 'slate';
  switch (state) {
    case 'READY':
      badgeLabel = fullyReconciled ? 'OPERATIVO VERIFICADO (READY)' : 'CONECTADO — ESTADO DESCONOCIDO';
      badgeTone = fullyReconciled ? 'emerald' : 'amber';
      break;
    case 'DEGRADED':
      badgeLabel = 'CONECTADO — ESTADO DEGRADADO';
      badgeTone = 'amber';
      break;
    case 'SYNCHRONIZING':
      badgeLabel = 'AUTENTICADO — SINCRONIZANDO...';
      badgeTone = 'sky';
      break;
    case 'IDENTIFIED':
      badgeLabel = 'AUTENTICADO (PENDIENTE SYNC)';
      badgeTone = 'sky';
      break;
    case 'AUTHENTICATING':
      badgeLabel = 'AUTENTICANDO SHA-256...';
      badgeTone = 'sky';
      break;
    case 'CONNECTING':
      badgeLabel = 'CONECTANDO TRANSPORTE...';
      badgeTone = 'amber';
      break;
    case 'RECONNECTING':
      badgeLabel = 'RECONECTANDO CON OBS...';
      badgeTone = 'amber';
      break;
    case 'CIRCUIT_OPEN':
      badgeLabel = 'CIRCUIT BREAKER ABIERTO';
      badgeTone = 'rose';
      break;
    case 'AUTH_FAILED':
      badgeLabel = 'ERROR DE AUTENTICACIÓN';
      badgeTone = 'rose';
      break;
    case 'INCOMPATIBLE':
      badgeLabel = 'PROTOCOLO INCOMPATIBLE';
      badgeTone = 'rose';
      break;
    case 'STOPPING':
      badgeLabel = 'DETENIENDO ENLACE...';
      badgeTone = 'slate';
      break;
    default:
      badgeLabel = 'DESCONECTADO';
      badgeTone = 'slate';
      break;
  }

  const liveBannerLabel = fullyReconciled
    ? 'OBS Studio Reconciliado y Verificado'
    : state === 'SYNCHRONIZING' || state === 'IDENTIFIED'
      ? 'OBS Autenticado — Sincronizando estado...'
      : 'OBS Conectado — Estado Degradado / No Verificado';
  const liveBannerTone: HandshakePresentation['liveBannerTone'] = fullyReconciled
    ? 'emerald'
    : state === 'SYNCHRONIZING' || state === 'IDENTIFIED'
      ? 'sky'
      : 'amber';

  return {
    connectionState: state,
    steps: [step1, step2, step3, step4, step5],
    badgeLabel,
    badgeTone,
    liveBannerLabel,
    liveBannerTone,
  };
}
