import React from 'react';
import { NavigationSpace, OBSStatus } from '../../types';
import {
  Video,
  Shield,
  ShieldAlert,
  LayoutDashboard,
  MonitorPlay,
  ListChecks,
  FolderOpen,
  Sparkles,
  ChevronDown,
  PanelLeftClose,
  PanelLeftOpen,
  Rows3,
  LayoutList,
} from 'lucide-react';

interface HeaderProps {
  activeSpace: NavigationSpace;
  onNavigate: (space: NavigationSpace) => void;
  obsStatus: OBSStatus;
  isProtectedMode: boolean;
  onToggleProtectedMode: () => void;
  onOpenConnectionModal: () => void;
  onToggleVirtualCam: () => void;
  episodeNumber: number;
  episodeTitle?: string;
  collapsed?: boolean;
  railForced?: boolean;
  onCollapse?: () => void;
  density?: 'balanced' | 'compact';
  onToggleDensity?: () => void;
}

const spaces = [
  { id: 'inicio', label: 'Inicio', desc: 'Centro de operaciones', Icon: LayoutDashboard },
  { id: 'preparacion', label: 'Preparación', desc: 'Escaleta y pre-vuelo', Icon: ListChecks },
  { id: 'en-vivo', label: 'En vivo', desc: 'Escenas y gráficas', Icon: MonitorPlay },
  { id: 'content-studio', label: 'Content Studio', desc: 'Diseño y edición', Icon: Sparkles },
  { id: 'biblioteca', label: 'Biblioteca', desc: 'Episodios y recursos', Icon: FolderOpen },
] as const;

export const Header: React.FC<HeaderProps> = ({
  activeSpace,
  onNavigate,
  obsStatus,
  isProtectedMode,
  onToggleProtectedMode,
  onOpenConnectionModal,
  onToggleVirtualCam,
  episodeNumber,
  episodeTitle,
  collapsed = false,
  railForced = false,
  onCollapse = () => {},
  density = 'balanced',
  onToggleDensity,
}) => {
  const activeSpaceLabel = spaces.find((s) => s.id === activeSpace)?.label ?? 'Inicio';
  const obsStateClass = obsStatus.connected
    ? 'connected'
    : obsStatus.connecting
    ? 'connecting'
    : 'disconnected';
  const obsStateText = obsStatus.connected
    ? `OBS conectado (${obsStatus.latencyMs}ms)`
    : obsStatus.connecting
    ? 'Conectando OBS…'
    : 'OBS desconectado';

  return (
    <>
      <aside className={`work-rail ${collapsed ? 'rail-compact' : ''}`} aria-label="Navegación principal">
        <button
          type="button"
          className="work-brand"
          onClick={() => onNavigate('inicio')}
          aria-label="OBS MASTER, inicio"
          title="OBS MASTER V5.0 · 4.2.0-rc.8"
        >
          <span className="work-mark">
            <img src="/assets/stdq-logo-oficial.png" alt="" />
          </span>
          <span className="work-brand-label">
            <strong>OBS MASTER</strong>
            <small>Broadcast Studio</small>
          </span>
        </button>

        <nav className="work-nav" aria-label="Espacios de trabajo">
          {spaces.map(({ id, label, desc, Icon }) => {
            const isActive = activeSpace === id;
            return (
              <button
                key={id}
                type="button"
                title={`${label} · ${desc}`}
                aria-label={label}
                aria-current={isActive ? 'page' : undefined}
                className={isActive ? 'active' : ''}
                onClick={() => onNavigate(id)}
              >
                <Icon size={19} strokeWidth={1.8} aria-hidden="true" />
                <span>{label}</span>
                {isActive && <i aria-hidden="true" />}
              </button>
            );
          })}
        </nav>

        <div className="work-rail-bottom">
          <span className="v4-rail-separator" aria-hidden="true" />
          <button
            type="button"
            className="work-rail-episode"
            onClick={() => onNavigate('biblioteca')}
            title="Abrir episodio en Biblioteca"
          >
            <span className="work-episode-icon">{episodeNumber}</span>
            <span>
              <strong>Episodio {episodeNumber}</strong>
              <small>{episodeTitle || 'Sin título'}</small>
            </span>
          </button>
          <button
            type="button"
            className="work-collapse"
            disabled={railForced}
            onClick={() => { if (!railForced) onCollapse(); }}
            aria-label={
              railForced
                ? 'Navegación contraída automáticamente en este espacio o ancho'
                : collapsed
                ? 'Expandir navegación'
                : 'Contraer navegación'
            }
            title={
              railForced
                ? 'Navegación contraída automáticamente para maximizar el área de trabajo'
                : collapsed
                ? 'Expandir navegación'
                : 'Contraer navegación'
            }
          >
            {collapsed ? (
              <PanelLeftOpen size={18} aria-hidden="true" />
            ) : (
              <PanelLeftClose size={18} aria-hidden="true" />
            )}
            <span>Contraer menú</span>
          </button>
        </div>
      </aside>

      <header className="work-top">
        <div className="work-breadcrumb">
          <span>STDQ Studio</span>
          <span className="work-separator" aria-hidden="true">/</span>
          <strong>{activeSpaceLabel}</strong>
        </div>

        <div className="work-top-actions">
          {onToggleDensity && (activeSpace === 'inicio' || activeSpace === 'preparacion' || activeSpace === 'biblioteca') && (
            <button
              type="button"
              className="v9-density-control"
              aria-label="Modo compacto"
              aria-pressed={density === 'compact'}
              title={
                density === 'compact'
                  ? 'Volver a densidad equilibrada'
                  : 'Usar densidad compacta'
              }
              onClick={onToggleDensity}
            >
              {density === 'compact' ? (
                <LayoutList size={15} aria-hidden="true" />
              ) : (
                <Rows3 size={15} aria-hidden="true" />
              )}
              <span>{density === 'compact' ? 'Compacta' : 'Equilibrada'}</span>
            </button>
          )}

          <button
            type="button"
            className={`lab-connection ${obsStateClass}`}
            onClick={onOpenConnectionModal}
            title="Configuración de conexión OBS Studio (WebSocket v5)"
          >
            <i aria-hidden="true" />
            <span>{obsStateText}</span>
            <ChevronDown size={13} aria-hidden="true" />
          </button>

          <button
            type="button"
            title={
              obsStatus.virtualCamActive
                ? 'Cámara virtual activa en OBS; comprobar recepción en destino'
                : 'Activar cámara virtual de OBS'
            }
            aria-label={
              obsStatus.virtualCamActive
                ? 'Desactivar cámara virtual OBS'
                : 'Activar cámara virtual OBS'
            }
            aria-pressed={obsStatus.virtualCamActive}
            className={`lab-icon-control ${obsStatus.virtualCamActive ? 'is-active' : ''}`}
            onClick={onToggleVirtualCam}
          >
            <Video size={17} aria-hidden="true" />
          </button>

          <button
            type="button"
            title={isProtectedMode ? 'Modo protegido activo' : 'Activar modo protegido'}
            aria-label={isProtectedMode ? 'Desactivar modo protegido' : 'Activar modo protegido'}
            aria-pressed={isProtectedMode}
            className={`work-protection ${isProtectedMode ? 'enabled' : ''}`}
            onClick={onToggleProtectedMode}
          >
            {isProtectedMode ? (
              <Shield size={16} aria-hidden="true" />
            ) : (
              <ShieldAlert size={16} aria-hidden="true" />
            )}
            <span>{isProtectedMode ? 'Protegido' : 'Sin protección'}</span>
          </button>
        </div>
      </header>
    </>
  );
};
