import React, { useState } from 'react';
import {
  EpisodeData,
  OBSStatus,
  OBSConnectionConfig,
  CountdownState,
  NavigationSpace,
  EditorialComponentConfig,
  ComponentType,
  CustomComponentRegistry,
} from '../../types';
import type { ProductionProfile } from '../../services/guardian/guardianTypes';
import {
  AlertTriangle,
  Play,
  Pause,
  Clock,
  Radio,
  Sparkles,
  ShieldCheck,
  RotateCcw,
  EyeOff,
  Layers,
  Activity,
  Settings2,
  DatabaseBackup,
  MonitorPlay,
  ListChecks,
  CheckCircle2,
} from 'lucide-react';
import { formatTime } from '../../utils/animationEngine';
import { PerformanceTab } from './PerformanceTab';
import { RecoveryCenter } from './RecoveryCenter';
import { OBSSettingsTab } from './OBSSettingsTab';
import inicioPilotCss from './inicioPilot.css?inline';

interface MissionControlSpaceProps {
  episode: EpisodeData;
  obsStatus: OBSStatus;
  obsConfig: OBSConnectionConfig;
  countdown: CountdownState;
  components: Record<ComponentType, EditorialComponentConfig>;
  customComponents: CustomComponentRegistry;
  /** Dato de solo lectura para transparencia operativa; no altera la semántica RC.7 de isReady. */
  productionProfile?: ProductionProfile;
  onNavigate: (space: NavigationSpace) => void;
  onStartCountdown: (seconds: number) => void;
  onPauseCountdown: () => void;
  onResetCountdown: () => void;
  onToggleComponentVisibility: (type: ComponentType) => void;
  onHideAllComponents: () => void;
  onSetProgramScene: (sceneName: string) => void;
  onToggleVirtualCam: () => void;
  onUpdateObsConfig: (config: Partial<OBSConnectionConfig>) => void;
  onConnectObs: (config?: Partial<OBSConnectionConfig>) => Promise<boolean>;
  onDisconnectObs: () => void;
  onShowToast: (type: 'info' | 'success' | 'warning' | 'error', title: string, message?: string) => void;
}

export const MissionControlSpace: React.FC<MissionControlSpaceProps> = ({
  episode,
  obsStatus,
  obsConfig,
  countdown,
  components,
  customComponents,
  productionProfile = 'DIRECT_OBS_YOUTUBE',
  onNavigate,
  onStartCountdown,
  onPauseCountdown,
  onResetCountdown,
  onToggleComponentVisibility,
  onHideAllComponents,
  onToggleVirtualCam,
  onUpdateObsConfig,
  onConnectObs,
  onDisconnectObs,
  onShowToast,
}) => {
  const [subTab, setSubTab] = useState<'overview' | 'performance' | 'settings' | 'recovery'>(() => {
    if (
      import.meta.env.VITE_OBS_LAB_SIMULATIONS === 'true'
      && typeof window !== 'undefined'
      && new URLSearchParams(window.location.search).has('mcScenario')
    ) {
      return 'performance';
    }
    return 'overview';
  });

  // Semántica RC.7 preservada íntegramente (Encargo 02 R2, Decisión 4)
  const allComponents = [...Object.values(components), ...Object.values(customComponents)];
  const activeComponentsCount = allComponents.filter((c) => c.visibleInOBS).length;
  const totalComponentsCount = allComponents.length;
  const isReady = obsStatus.virtualCamActive && obsStatus.connected;

  const rundown = episode?.rundown ?? [];
  const completedBlocks = rundown.filter((b) => b.status === 'completed').length;
  const totalDurationSeconds = rundown.reduce((sum, b) => sum + (b.durationSeconds || 0), 0);
  const progressPercent = rundown.length > 0 ? Math.round((completedBlocks / rundown.length) * 100) : 0;
  const hostName = episode?.hosts?.[0]?.name || 'Samuel Zamorano';

  const quickItems: { id: ComponentType; label: string; preview: string }[] = [
    {
      id: 'lower-third',
      label: 'Lower Third',
      preview: components['lower-third']?.content?.name || 'Sin texto',
    },
    {
      id: 'banner',
      label: 'Banner de Frase',
      preview: components['banner']?.content?.phrase || 'Sin frase configurada',
    },
    {
      id: 'question',
      label: 'Pregunta Audiencia',
      preview: components['question']?.content?.question || 'Sin pregunta activa',
    },
    {
      id: 'ticker',
      label: 'Cintillo Ticker',
      preview: components['ticker']?.content?.items?.[0] || 'Sin ítems en cintillo',
    },
  ];

  const profileLabel =
    productionProfile === 'EXTERNAL_PLATFORM_WORKFLOW'
      ? 'Plataforma externa (Cámara Virtual)'
      : 'OBS directo → YouTube';

  return (
    <div className="flex-1 overflow-y-auto w-full bg-[#0d0e11]">
      {/* Selector de 4 subpestañas delimitado a .rc8-inicio-pilot */}
      <div className="rc8-inicio-pilot">
        <style data-rc8-inicio-pilot="">{inicioPilotCss}</style>
        <div className="rc8-inicio-inner" style={{ paddingBottom: subTab === 'overview' ? 0 : 12 }}>
          <div className="rc8-subnav-bar">
            <span className="rc8-section-eyebrow">Estudio de producción · Inicio</span>

            <div className="rc8-segment" role="group" aria-label="Apartados de Inicio">
              <button
                type="button"
                aria-pressed={subTab === 'overview'}
                onClick={() => setSubTab('overview')}
              >
                <Radio className="w-3.5 h-3.5" aria-hidden="true" />
                <span>General</span>
              </button>

              <button
                type="button"
                aria-pressed={subTab === 'performance'}
                onClick={() => setSubTab('performance')}
              >
                <Activity className="w-3.5 h-3.5 text-sky-400" aria-hidden="true" />
                <span>Rendimiento OBS</span>
                <span className="rc8-segment-badge">{obsStatus.cpuUsagePercent}%</span>
              </button>

              <button
                type="button"
                aria-pressed={subTab === 'settings'}
                onClick={() => setSubTab('settings')}
              >
                <Settings2 className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
                <span>Ajustes OBS</span>
                <span
                  className={`w-2 h-2 rounded-full ${obsStatus.connected ? 'bg-emerald-400' : 'bg-rose-500'}`}
                  aria-hidden="true"
                />
              </button>

              <button
                type="button"
                aria-pressed={subTab === 'recovery'}
                onClick={() => setSubTab('recovery')}
              >
                <DatabaseBackup className="w-3.5 h-3.5 text-[#FF6B00]" aria-hidden="true" />
                <span>Recovery Center</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Subpestañas secundarias fuera de .rc8-inicio-pilot para evitar cualquier alteración de estilos */}
      {subTab === 'performance' ? (
        <div className="p-8 space-y-6 max-w-7xl mx-auto w-full">
          <PerformanceTab obsStatus={obsStatus} onToggleVirtualCam={onToggleVirtualCam} />
        </div>
      ) : subTab === 'recovery' ? (
        <div className="p-8 space-y-6 max-w-7xl mx-auto w-full">
          <RecoveryCenter obsStatus={obsStatus} />
        </div>
      ) : subTab === 'settings' ? (
        <div className="p-8 space-y-6 max-w-7xl mx-auto w-full">
          <OBSSettingsTab
            obsStatus={obsStatus}
            obsConfig={obsConfig}
            onUpdateConfig={onUpdateObsConfig}
            onConnect={onConnectObs}
            onDisconnect={onDisconnectObs}
            onShowToast={onShowToast}
          />
        </div>
      ) : (
        /* Vista General rediseñada según dirección Bento V10 */
        <div className="rc8-inicio-pilot">
          <div className="rc8-inicio-inner" style={{ paddingTop: 14 }}>
            <div className="rc8-mission-header">
              <div>
                <h1>Control de producción</h1>
                <div className="rc8-mission-subtitle">
                  Resumen operativo del episodio, estado de estación y accesos inmediatos.
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  className="rc8-btn-danger"
                  onClick={onHideAllComponents}
                  title="Oculta gráficas activas · no detiene la emisión"
                >
                  <EyeOff className="w-4 h-4" aria-hidden="true" />
                  <span>Despejar gráficas</span>
                </button>
                <button
                  type="button"
                  className="rc8-btn-primary"
                  onClick={() => onNavigate('en-vivo')}
                >
                  <MonitorPlay className="w-4 h-4" aria-hidden="true" />
                  <span>Ir al Control En Vivo</span>
                </button>
              </div>
            </div>

            <div className="rc8-bento-grid">
              {/* Bloque 1: Episodio Activo */}
              <section className="rc8-card rc8-episode-card rc8-span-7" aria-label="Episodio activo">
                <div className="rc8-episode-top">
                  <span className="rc8-episode-pill">
                    Episodio #{episode?.number ?? '—'}
                  </span>
                  <span>{episode?.date || 'Sin fecha definida'}</span>
                </div>

                <div className="rc8-episode-brand" aria-hidden="true">
                  <img src="/assets/stdq-logo-oficial.png" alt="" />
                  <span>SI TE DIJERA QUE?</span>
                </div>

                <div className="rc8-episode-body">
                  <h2>{episode?.title || 'Sin episodio activo'}</h2>
                  <p>{episode?.subtitle || 'Configura los datos del episodio en Biblioteca o Preparación.'}</p>
                  <div className="rc8-episode-meta">
                    <span>Conductor: <strong className="text-white">{hostName}</strong></span>
                    <span>
                      <Clock className="w-3.5 h-3.5" aria-hidden="true" />
                      {formatTime(totalDurationSeconds)} planificados
                    </span>
                    <span>
                      <Layers className="w-3.5 h-3.5" aria-hidden="true" />
                      {rundown.length} bloques
                    </span>
                  </div>
                </div>

                <div className="rc8-episode-actions">
                  <button
                    type="button"
                    className="rc8-btn-primary"
                    onClick={() => onNavigate('preparacion')}
                  >
                    <ListChecks className="w-4 h-4" aria-hidden="true" />
                    <span>Preparar episodio</span>
                  </button>
                  <button
                    type="button"
                    className="rc8-btn-secondary"
                    onClick={() => onNavigate('biblioteca')}
                  >
                    <span>Episodios en Biblioteca</span>
                  </button>
                </div>
              </section>

              {/* Bloque 2: Estado de Producción */}
              <section className="rc8-card rc8-span-5" aria-label="Estado de producción">
                <div className="rc8-card-head">
                  <h2>Estado de producción</h2>
                  <span className="rc8-card-icon" aria-hidden="true">
                    <Radio className="w-4 h-4" />
                  </span>
                </div>

                <div className={`rc8-status-banner ${isReady ? 'is-ready' : 'is-warn'}`}>
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={`rc8-status-dot ${
                        isReady ? 'good' : obsStatus.connected ? 'warn' : 'bad'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-white">
                        {isReady
                          ? 'OBS conectado y Cámara Virtual activa'
                          : obsStatus.connected
                          ? 'OBS conectado · Revisión pre-vuelo pendiente'
                          : obsStatus.connecting
                          ? 'Conectando con OBS Studio…'
                          : 'OBS desconectado'}
                      </div>
                      <div className="text-[11px] text-[#aeb4c1] truncate">
                        {isReady
                          ? 'Confirmar emisión efectiva en el destino'
                          : obsStatus.connected
                          ? 'Cámara virtual inactiva (verificar según perfil)'
                          : 'Conecta OBS WebSocket en Ajustes OBS'}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="rc8-stat-rows">
                  <div className="rc8-stat-row">
                    <span>Perfil configurado (lectura)</span>
                    <b title={profileLabel}>{profileLabel}</b>
                  </div>
                  <div className="rc8-stat-row">
                    <span>Escena Program</span>
                    <b title={obsStatus.currentProgramScene || 'Sin conexión'}>
                      {obsStatus.connected
                        ? obsStatus.currentProgramScene || 'Sin escena'
                        : 'Sin conexión'}
                    </b>
                  </div>
                  <div className="rc8-stat-row">
                    <span>Gráficas marcadas activas</span>
                    <b title="Estado local RC.7; confirmar visibilidad real en Program dentro de En Vivo">
                      {activeComponentsCount} de {totalComponentsCount}
                    </b>
                  </div>
                  <div className="rc8-stat-row">
                    <span>Cámara virtual OBS</span>
                    <button
                      type="button"
                      className="rc8-switch-btn"
                      onClick={onToggleVirtualCam}
                      aria-pressed={obsStatus.virtualCamActive}
                      aria-label={
                        obsStatus.virtualCamActive
                          ? 'Desactivar cámara virtual OBS'
                          : 'Activar cámara virtual OBS'
                      }
                    >
                      <span>{obsStatus.virtualCamActive ? 'Activa' : 'Inactiva'}</span>
                      <span
                        className={`rc8-switch-track ${obsStatus.virtualCamActive ? 'on' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  className="rc8-btn-secondary w-full mt-auto"
                  onClick={() => setSubTab('settings')}
                >
                  <Settings2 className="w-4 h-4" aria-hidden="true" />
                  <span>Ajustes y conexión OBS</span>
                </button>
              </section>

              {/* Bloque 3: Preparación */}
              <section className="rc8-card rc8-span-4" aria-label="Progreso de preparación">
                <div className="rc8-card-head">
                  <h2>Preparación</h2>
                  <span className="rc8-card-icon" aria-hidden="true">
                    <ShieldCheck className="w-4 h-4" />
                  </span>
                </div>

                <div>
                  <div className="rc8-big-metric">
                    {completedBlocks}
                    <small> / {rundown.length}</small>
                  </div>
                  <div className="text-xs text-[#aeb4c1] mt-1">
                    Bloques completados ({progressPercent}%)
                  </div>
                </div>

                <div
                  className="rc8-progress-track"
                  role="progressbar"
                  aria-valuenow={progressPercent}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={`${completedBlocks} de ${rundown.length} bloques completados`}
                >
                  <span className="rc8-progress-fill" style={{ width: `${progressPercent}%` }} />
                </div>

                <div className="rc8-note-box">
                  {obsStatus.connected ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
                  ) : (
                    <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" aria-hidden="true" />
                  )}
                  <span>
                    {obsStatus.connected
                      ? 'Audio externo (Mac) independiente. Revisa escaleta y pre-vuelo antes de salir.'
                      : 'Sin enlace OBS activo. Completa la conexión antes de validar pre-vuelo.'}
                  </span>
                </div>

                <button
                  type="button"
                  className="rc8-btn-secondary w-full mt-auto"
                  onClick={() => onNavigate('preparacion')}
                >
                  <span>Revisar escaleta y pre-vuelo</span>
                </button>
              </section>

              {/* Bloque 4: Cuenta Regresiva */}
              <section className="rc8-card rc8-span-4" aria-label="Cuenta regresiva">
                <div className="rc8-card-head">
                  <h2>Cuenta regresiva</h2>
                  <span className="rc8-card-icon" aria-hidden="true">
                    <Clock className="w-4 h-4" />
                  </span>
                </div>

                <div>
                  <div className="rc8-clock-display">
                    {formatTime(countdown.remainingSeconds)}
                  </div>
                  <div className="text-xs text-[#aeb4c1] mt-1">
                    {countdown.isRunning
                      ? 'Temporizador activo (estado local)'
                      : 'En pausa · listo para iniciar'}
                  </div>
                </div>

                <div className="rc8-preset-bar" role="group" aria-label="Duraciones rápidas">
                  {[3, 5, 10].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => onStartCountdown(m * 60)}
                    >
                      {m} min
                    </button>
                  ))}
                </div>

                <div className="rc8-count-actions">
                  {countdown.isRunning ? (
                    <button
                      type="button"
                      className="rc8-btn-secondary flex-1"
                      onClick={onPauseCountdown}
                    >
                      <Pause className="w-4 h-4" aria-hidden="true" />
                      <span>Pausar</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="rc8-btn-primary flex-1"
                      onClick={() => onStartCountdown(countdown.remainingSeconds || 300)}
                    >
                      <Play className="w-4 h-4" aria-hidden="true" />
                      <span>Iniciar</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="rc8-btn-secondary"
                    onClick={onResetCountdown}
                    aria-label="Reiniciar cuenta regresiva"
                    title="Reiniciar cuenta regresiva"
                  >
                    <RotateCcw className="w-4 h-4" aria-hidden="true" />
                  </button>
                </div>
              </section>

              {/* Bloque 5: Content Studio */}
              <section className="rc8-card rc8-span-4" aria-label="Content Studio">
                <div className="rc8-card-head">
                  <h2>Content Studio</h2>
                  <span className="rc8-card-icon" aria-hidden="true">
                    <Sparkles className="w-4 h-4" />
                  </span>
                </div>

                <div className="rc8-creative-preview">
                  <div className="rc8-creative-kicker">STDQ · EDITORIAL</div>
                  <div className="rc8-creative-phrase">
                    {components?.banner?.content?.phrase || 'Sin frase editorial configurada'}
                  </div>
                  <div className="rc8-creative-line" />
                </div>

                <div className="flex items-center justify-between gap-2 text-xs text-[#aeb4c1] mt-auto">
                  <span>{totalComponentsCount} gráficas disponibles</span>
                  <button
                    type="button"
                    className="rc8-btn-secondary"
                    onClick={() => onNavigate('content-studio')}
                  >
                    <span>Abrir diseñador</span>
                  </button>
                </div>
              </section>

              {/* Bloque 6: Accesos Rápidos de Emisión */}
              <section className="rc8-card rc8-span-7" aria-label="Accesos rápidos de emisión">
                <div className="rc8-card-head">
                  <h2>Accesos rápidos</h2>
                  <span className="rc8-card-icon" aria-hidden="true">
                    <Layers className="w-4 h-4" />
                  </span>
                </div>

                <div className="rc8-quick-grid">
                  {quickItems.map((item) => {
                    const visible = Boolean(components[item.id]?.visibleInOBS);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="rc8-quick-tile"
                        aria-pressed={visible}
                        onClick={() => onToggleComponentVisibility(item.id)}
                      >
                        <div className="rc8-quick-tile-text">
                          <span className="rc8-quick-tile-title">{item.label}</span>
                          <span className="rc8-quick-tile-sub" title={item.preview}>
                            {item.preview}
                          </span>
                        </div>
                        <span className="rc8-quick-state">
                          {visible ? 'Activa' : 'Oculta'}
                        </span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  className="rc8-btn-secondary w-full mt-auto"
                  onClick={() => onNavigate('en-vivo')}
                >
                  <span>Todos los controles de emisión</span>
                </button>
              </section>

              {/* Bloque 7: Herramientas de Estación */}
              <section className="rc8-card rc8-span-5" aria-label="Herramientas de estación">
                <div className="rc8-card-head">
                  <h2>Herramientas de estación</h2>
                  <span className="rc8-card-icon" aria-hidden="true">
                    <Settings2 className="w-4 h-4" />
                  </span>
                </div>

                <div className="rc8-tools-list">
                  <button
                    type="button"
                    className="rc8-tool-btn"
                    onClick={() => setSubTab('performance')}
                  >
                    <Activity className="w-5 h-5 text-sky-400 shrink-0" aria-hidden="true" />
                    <span>
                      <b>Rendimiento OBS</b>
                      <small>Telemetría de CPU, frames y diagnóstico</small>
                    </span>
                  </button>

                  <button
                    type="button"
                    className="rc8-tool-btn"
                    onClick={() => setSubTab('recovery')}
                  >
                    <DatabaseBackup className="w-5 h-5 text-[#FF6B00] shrink-0" aria-hidden="true" />
                    <span>
                      <b>Recovery Center</b>
                      <small>Copias de seguridad y restauración</small>
                    </span>
                  </button>

                  <button
                    type="button"
                    className="rc8-tool-btn"
                    onClick={() => setSubTab('settings')}
                  >
                    <Settings2 className="w-5 h-5 text-amber-400 shrink-0" aria-hidden="true" />
                    <span>
                      <b>Ajustes OBS</b>
                      <small>WebSocket, credenciales y diagnóstico de enlace</small>
                    </span>
                  </button>
                </div>
              </section>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
