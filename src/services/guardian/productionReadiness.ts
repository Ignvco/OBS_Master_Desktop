import type { OBSStatus } from '../../types';
import type { OBSCommunicationDiagnostics } from '../obsWebSocket';
import type { GraphicsEngineHealthView } from '../telemetry/telemetryEngine';
import { DIRECT_OBS_YOUTUBE_PROFILE, EXTERNAL_PLATFORM_PROFILE, type ProductionProfile } from './guardianTypes.ts';

type Communication = Pick<OBSCommunicationDiagnostics,
  'authenticated' | 'connectionState' | 'synchronized' | 'stateFreshnessMs'>;
type Graphics = Pick<GraphicsEngineHealthView,
  'reachable' | 'status' | 'stale' | 'freshnessMs' | 'persistenceStatus' | 'recoveryBlocked' | 'recoveryAction'>;

function fresh(age: number | null | undefined) {
  return typeof age === 'number' && Number.isFinite(age) && age >= 0 && age <= 10_000;
}

export function localObsState(diag: Communication, graph: { graphComplete: boolean; virtualCamActive: boolean | null }) {
  if (!diag.authenticated || diag.connectionState !== 'READY' || !diag.synchronized ||
      !graph.graphComplete || !fresh(diag.stateFreshnessMs)) return 'pending';
  if (graph.virtualCamActive === true) return 'active';
  if (graph.virtualCamActive === false) return 'inactive';
  return 'unknown';
}

export function localGraphicsState(g: Graphics) {
  if (!g.reachable || g.status === 'OFFLINE') return 'offline';
  if (g.stale !== false || !fresh(g.freshnessMs)) return 'stale';
  if (g.recoveryBlocked !== false || g.persistenceStatus !== 'OK' ||
      !['CLEAN', 'RECOVERED'].includes(g.recoveryAction)) return 'storage';
  return g.status === 'READY' ? 'ready' : 'pending';
}

const graphicsMessages = {
  offline: 'Comprueba la conexión con el motor de gráficas.',
  stale: 'Faltan datos recientes del motor de gráficas.',
  storage: 'Revisa la persistencia y la recuperación en Recovery Center.',
  pending: 'Comprueba el estado del motor en Rendimiento OBS.',
  ready: 'Motor listo con persistencia y recuperación verificadas.',
};

// Indicador local de solo lectura. La autorización de salidas sigue a cargo de Guardian.
export function productionReadiness(
  profile: ProductionProfile,
  status: Pick<OBSStatus, 'connected' | 'connecting' | 'isSimulated'>,
  obs: ReturnType<typeof localObsState>,
  graphics: ReturnType<typeof localGraphicsState>,
) {
  const config = profile === 'DIRECT_OBS_YOUTUBE' ? DIRECT_OBS_YOUTUBE_PROFILE : EXTERNAL_PLATFORM_PROFILE;
  const cameraRequired = config.virtualCameraRequired;
  const connected = status.connected && !status.isSimulated;
  const verified = connected && obs !== 'pending';
  const cameraActive = verified && obs === 'active';
  const obsTitle = status.isSimulated ? 'OBS sin verificar'
    : connected ? 'Sincronización de OBS pendiente'
    : status.connecting ? 'Conectando con OBS Studio…' : 'OBS desconectado';
  const obsDetail = status.isSimulated ? 'Conecta una sesión real de OBS Studio.'
    : connected ? 'Espera datos actualizados de OBS Studio.'
    : status.connecting ? 'Esperando la conexión WebSocket.' : 'Conecta OBS WebSocket en Ajustes OBS.';
  const cameraDetail = !verified ? 'Espera a que OBS esté sincronizado.'
    : cameraActive ? 'Confirma la imagen en la plataforma externa.'
    : obs === 'inactive' ? 'Actívala para enviar video a la plataforma externa.'
    : 'Verifica el estado de la cámara virtual en OBS.';
  const checks = [
    { id: 'obs', title: 'OBS WebSocket sincronizado', passed: verified,
      detail: verified ? 'Conexión y escenas verificadas.' : obsDetail },
    { id: 'graphics', title: 'Motor de gráficas y persistencia', passed: graphics === 'ready',
      detail: graphicsMessages[graphics] },
    ...(cameraRequired ? [{ id: 'virtualcam', title: 'Cámara virtual activa', passed: cameraActive,
      detail: cameraDetail }] : []),
  ];
  const issue = checks.find(check => !check.passed);
  const title = !verified ? obsTitle
    : graphics !== 'ready' ? 'Revisa el motor de gráficas'
    : cameraRequired && !cameraActive ? (obs === 'inactive' ? 'Cámara virtual inactiva' : 'Cámara virtual sin verificar')
    : 'OBS y motor de gráficas listos';
  const detail = issue?.detail ?? (cameraRequired ? cameraDetail : 'Confirma la señal en YouTube al transmitir.');
  const cameraKnown = verified && (obs === 'active' || obs === 'inactive');
  return { checks, cameraRequired, cameraKnown, ready: !issue, title, detail };
}
