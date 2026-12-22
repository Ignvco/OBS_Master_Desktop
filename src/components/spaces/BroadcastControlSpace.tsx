import React, { useState, useEffect, useRef } from 'react';
import { matchingLiveSources, listBindableSources, liveBindingReport } from '../../utils/liveSources';
import { 
  EpisodeData, 
  OBSStatus, 
  CountdownState,
  ComponentType,
  EditorialComponentConfig,
  CustomComponentRegistry
} from '../../types';
import { Radio, Tv, Layers, Shield, ShieldAlert, EyeOff } from 'lucide-react';
import liveCss from './broadcastV10.css?inline';
import { BroadcastGuardianBar } from '../guardian/BroadcastGuardianBar';
import type { EmergencyClearReport, ProductionProfile } from '../../services/guardian/guardianTypes';
import type {
  ProtectedTransitionExecutionResult,
  ProtectedTransitionIntent,
} from '../../services/guardian/broadcastGuardian';
import { obsService } from '../../services/obsWebSocket';
import { formatObsVideoSettingsBadge } from '../../utils/obsVideoFormat';

interface BroadcastControlSpaceProps {
  episode: EpisodeData;
  obsStatus: OBSStatus;
  countdown: CountdownState;
  components: Record<ComponentType, EditorialComponentConfig>;
  customComponents: CustomComponentRegistry;
  onCreateCustomSource:(id:string,sceneName:string)=>Promise<string>;
  onUpdateCustomSourceLink:(config:EditorialComponentConfig)=>void;
  isProtectedMode: boolean;
  productionProfile: ProductionProfile;
  onChangeProductionProfile: (next: ProductionProfile) => void;
  emergencyClearReport: EmergencyClearReport | null;
  emergencyClearBusy: boolean;
  onDismissEmergencyClearReport: () => void;
  pendingTransitionIntent: ProtectedTransitionIntent | null;
  transitionOutcomeBanner: ProtectedTransitionExecutionResult | null;
  onConfirmProtectedTransition: (intentId: string) => Promise<void> | void;
  onCancelProtectedTransition: (reasonCode?: string, message?: string) => void;
  onDismissTransitionOutcomeBanner: () => void;
  onSelectedTransitionChanged?: (nextTransition: string) => void;
  auditRefreshKey?: number;
  pendingComponents: string[];
  transitionPending: boolean;
  scenePending: boolean;
  liveFeedback: string;
  onSetPreviewScene: (sceneName: string) => void;
  onSetProgramScene: (sceneName: string) => void;
  onExecuteTransition: (transitionType?: string) => void;
  onToggleComponentVisibility: (type: string, sourceName?: string) => void;
  onHideAllComponents: () => Promise<EmergencyClearReport>;
  onReplayGraphic:(id:string,sourceName?:string)=>void;
  onEditGraphic:(id:string)=>void;
  onStartCountdown: (seconds: number) => void;
  onPauseCountdown: () => void;
  onResetCountdown: () => void;
  onToggleVirtualCam: () => void;
  onToggleStudioMode: () => void;
}

export const BroadcastControlSpace: React.FC<BroadcastControlSpaceProps> = ({
  episode,
  obsStatus,
  components,
  customComponents,
  onCreateCustomSource,
  onUpdateCustomSourceLink,
  isProtectedMode,
  productionProfile,
  onChangeProductionProfile,
  emergencyClearReport,
  emergencyClearBusy,
  onDismissEmergencyClearReport,
  pendingTransitionIntent,
  transitionOutcomeBanner,
  onConfirmProtectedTransition,
  onCancelProtectedTransition,
  onDismissTransitionOutcomeBanner,
  onSelectedTransitionChanged,
  auditRefreshKey,
  pendingComponents,
  transitionPending,
  scenePending,
  liveFeedback,
  onSetPreviewScene,
  onSetProgramScene,
  onExecuteTransition,
  onToggleComponentVisibility,
  onHideAllComponents,
  onReplayGraphic,
  onEditGraphic,
  onToggleStudioMode,
}) => {
  // Links belong to a specific OBS scene; never map a graphic to the webcam by accident.
  const [links, setLinks] = useState<Record<string, string>>(() => {
    try { return JSON.parse(localStorage.getItem('stdq_live_source_links_v1') || '{}'); }
    catch { return {}; }
  });
  const [editLinks, setEditLinks] = useState(false);
  const [creatingSource,setCreatingSource]=useState<string|null>(null);
  const [selectedTransition, setSelectedTransition] = useState('');
  const [detailGraphic,setDetailGraphic]=useState<string|null>(null);
  const program = obsStatus.scenes.find(scene => scene.name === obsStatus.currentProgramScene);
  const programSources = program?.sources || [];
  const bindableSources = listBindableSources(programSources);
  const availableTransitions = obsStatus.availableTransitions || [];
  const report=liveBindingReport(programSources,[...Object.values(components),...Object.values(customComponents)],
    config=>config.instanceId?(config.obsSourceLinks?.[obsStatus.currentProgramScene]||''):(links[`${obsStatus.currentProgramScene}::${config.type}`]||''));
  const [showOnlyLinked,setShowOnlyLinked]=useState(false);

  const activeTransition = availableTransitions.includes(selectedTransition) ? selectedTransition
    : availableTransitions.includes(obsStatus.currentTransitionName || '') ? obsStatus.currentTransitionName!
    : availableTransitions[0] || '';

  const takeRef = useRef<HTMLButtonElement>(null);
  const cancelTransitionBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmTransitionBtnRef = useRef<HTMLButtonElement | null>(null);
  const [transitionCountdownSec, setTransitionCountdownSec] = useState<number>(15);

  // Move initial focus strictly to "Cancelar" whenever the protected transition confirmation dialog opens (10A-R4)
  useEffect(() => {
    if (!pendingTransitionIntent) return;
    const raf = window.requestAnimationFrame(() => {
      cancelTransitionBtnRef.current?.focus();
    });
    const trigger = takeRef.current;
    return () => {
      window.cancelAnimationFrame(raf);
      if (trigger?.isConnected) trigger.focus({preventScroll: true});
    };
  }, [pendingTransitionIntent?.intentId]);

  // Live TTL countdown inside confirmation dialog
  useEffect(() => {
    if (!pendingTransitionIntent) return;
    const updateCountdown = () => {
      const elapsed = Date.now() - pendingTransitionIntent.createdAtWallMs;
      const rem = Math.max(0, Math.ceil((pendingTransitionIntent.ttlMs - elapsed) / 1000));
      setTransitionCountdownSec(rem);
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 250);
    return () => window.clearInterval(timer);
  }, [pendingTransitionIntent]);

  // Escape cancels immediately; held keys (e.repeat) never confirm or trigger actions
  useEffect(() => {
    if (!pendingTransitionIntent) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat) {
        event.preventDefault();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCancelProtectedTransition(
          'CANCELLED_BY_ESCAPE',
          'Transición protegida cancelada mediante tecla Escape (0 escrituras OBS).',
        );
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [pendingTransitionIntent, onCancelProtectedTransition]);

  useEffect(() => {
    try { localStorage.setItem('stdq_live_source_links_v1', JSON.stringify(links)); } catch {}
  }, [links]);

  const linkKey = (type: string) => `${obsStatus.currentProgramScene}::${type}`;
  const linkedSource = (config:EditorialComponentConfig):string =>
    config.instanceId ? (config.obsSourceLinks?.[obsStatus.currentProgramScene] || '') : (links[linkKey(config.type)] || '');
  const changeLink = (type: string, value: string) => {
    const custom=customComponents[type];
    if(custom){
      const next={...(custom.obsSourceLinks||{})};
      if(value)next[obsStatus.currentProgramScene]=value;
      else delete next[obsStatus.currentProgramScene];
      onUpdateCustomSourceLink({...custom,obsSourceLinks:next,updatedAt:new Date().toISOString()});
    }
    setLinks(previous => {
      const updated = { ...previous };
      if (value) updated[linkKey(type)] = value;
      else delete updated[linkKey(type)];
      return updated;
    });
  };

  const componentLabels: { type: ComponentType; label: string; icon: string }[] = [
    { type: 'lower-third', label: 'Lower Third', icon: '👤' },
    { type: 'banner', label: 'Banner Frase', icon: '💬' },
    { type: 'question', label: 'Pregunta', icon: '❓' },
    { type: 'chapter', label: 'Capítulo', icon: '🏷️' },
    { type: 'section', label: 'Sección', icon: '📌' },
    { type: 'quote', label: 'Cita', icon: '📜' },
    { type: 'scripture', label: 'Versículo', icon: '📖' },
    { type: 'social-pill', label: 'Social Pill', icon: '💊' },
    { type: 'social', label: 'Redes Box', icon: '📱' },
    { type: 'logo-bug', label: 'Mosca Logo', icon: '✨' },
    { type: 'ticker', label: 'Ticker Info', icon: '🔴' },
    { type: 'editorial', label: 'Editorial', icon: '📰' },
    { type: 'waiting', label: 'Pantalla Espera', icon: '⏳' },
    { type: 'break', label: 'Pantalla Pausa', icon: '☕' },
    { type: 'outro', label: 'Pantalla Cierre', icon: '🎬' },
  ];

  const handleSceneSelect = (sceneName: string) => {
    if (obsStatus.studioMode) {
      onSetPreviewScene(sceneName);
    } else {
      onSetProgramScene(sceneName);
    }
  };


  const diagnostics = obsService.getDiagnostics();
  const videoBadge = formatObsVideoSettingsBadge(obsStatus, diagnostics);
  const graph = obsStatus.connected && diagnostics.authenticated && diagnostics.synchronized
    ? obsService.getReconciledGraph() : null;
  const stream = graph?.streamActive;
  const camera = graph?.virtualCamActive;
  const { connected, studioMode, currentProgramScene, currentPreviewScene } = obsStatus;
  const sceneBusy = transitionPending || scenePending;
  const signal = !connected ? 'Sin conexión' : obsStatus.isSimulated ? 'Simulación' : 'Conectado';
  const direct = connected && !studioMode;
  const linkedGraphics = [...Object.values(components), ...Object.values(customComponents)];
  const visibleGraphics = connected && program ? linkedGraphics.filter(config => {
    const matches = matchingLiveSources(programSources, config, config.type, linkedSource(config));
    return config.visibleInOBS && matches.length === 1 && matches[0].enabled && matches[0].type === 'browser_source';
  }) : [];

  return (
    <div className="om07-live">
      <style data-om07-live="">{liveCss}</style>
      <header className="om07-head">
        <div>
          <h1>En vivo</h1>
          <p>Episodio {episode.number} · {episode.title}</p>
        </div>
        <div className="om07-tools">
          <button type="button" disabled={!connected || sceneBusy} aria-pressed={studioMode}
            onClick={onToggleStudioMode}>
            Modo Estudio {studioMode ? 'ON' : 'OFF'}<span aria-hidden="true" className="om07-switch" />
          </button>
          <button type="button" className="om07-clear" disabled={emergencyClearBusy || pendingComponents.length > 0}
            onClick={() => void onHideAllComponents()}
            title="Ocultar las gráficas verificadas de OBS MASTER. El despeje HTML local funciona sin conexión.">
            <EyeOff size={16} aria-hidden="true" />{emergencyClearBusy ? 'Despejando…' : 'Despejar gráficas'}
          </button>
        </div>
      </header>

      <div className="om07-metrics">
        <div><span><Tv />Conexión OBS</span>
          <strong className={connected && !obsStatus.isSimulated ? 'om07-good' : 'om07-warn'}>{signal}</strong>
          {connected && <small>{obsStatus.latencyMs} ms</small>}
        </div>
        <div><span><Radio />Emisión</span>
          <strong className={stream ? 'om07-red' : ''}>
            {stream == null ? 'Sin verificar' : stream ? 'Activa' : 'Detenida'}
          </strong>
          <small>{productionProfile === 'DIRECT_OBS_YOUTUBE' ? 'OBS → YouTube' : 'Flujo externo'}</small>
        </div>
        <div><span><Shield />Seguridad</span>
          <strong className={isProtectedMode ? 'om07-good' : 'om07-warn'}>{isProtectedMode ? 'Protección activa' : 'Sin protección'}</strong>
        </div>
        <div><span><Layers />Gráficas vinculadas</span>
          <strong>{connected && program ? report.verified : '—'}</strong>
          <small>{connected && program ? `de ${linkedGraphics.length} publicadas` : 'Sin verificar'}</small>
        </div>
      </div>

      {/* Broadcast Guardian Operator Safety Console (Fase 06 / 10A-R2 unified profile & clear report) */}
      <BroadcastGuardianBar
        obsStatus={obsStatus}
        productionProfile={productionProfile}
        onChangeProductionProfile={onChangeProductionProfile}
        emergencyClearReport={emergencyClearReport}
        emergencyClearBusy={emergencyClearBusy}
        onDismissEmergencyClearReport={onDismissEmergencyClearReport}
        linkedBrowserSourcesCount={report.verified}
        pendingComponentsCount={pendingComponents.length}
        onEmergencyGraphicsClear={onHideAllComponents}
        auditRefreshKey={auditRefreshKey}
      />

      {/* Protected Transition Outcome / Invalidation Banner (10A-R4) */}
      {transitionOutcomeBanner && (
        <div
          role="status"
          data-testid="protected-transition-outcome-banner"
          data-transition-outcome={transitionOutcomeBanner.outcome}
          data-transition-reason={transitionOutcomeBanner.reasonCode}
          className={`rounded-xl border px-4 py-3 text-xs flex items-start justify-between gap-3 ${
            transitionOutcomeBanner.outcome === 'CONFIRMED'
              ? 'bg-emerald-950/50 border-emerald-500/40 text-emerald-100'
              : transitionOutcomeBanner.outcome === 'CANCELLED'
                ? 'bg-slate-900/80 border-slate-500/40 text-slate-200'
                : 'bg-amber-950/55 border-amber-500/50 text-amber-100'
          }`}
        >
          <div className="space-y-1">
            <div className="font-extrabold uppercase tracking-wider flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 shrink-0" />
              <span>TRANSICIÓN PROTEGIDA — {transitionOutcomeBanner.outcome}</span>
              <span className="font-mono text-[10px] opacity-80">({transitionOutcomeBanner.reasonCode})</span>
            </div>
            <p className="leading-relaxed">{transitionOutcomeBanner.message}</p>
            <div className="font-mono text-[11px] opacity-85">
              Transición cambiada: {transitionOutcomeBanner.transitionSwitched ? 'SÍ' : 'NO'} · Trigger enviado: {transitionOutcomeBanner.triggerSent ? 'SÍ' : 'NO'} · Program efectivo: {transitionOutcomeBanner.effectiveProgramScene ?? 'Sin confirmar'}
            </div>
          </div>
          <button
            type="button"
            onClick={onDismissTransitionOutcomeBanner}
            className="text-xs px-2 py-1 rounded border border-white/15 hover:bg-white/10 shrink-0"
            aria-label="Cerrar aviso de transición protegida"
          >
            ×
          </button>
        </div>
      )}

      <div className="om07-grid">
        <div className="om07-controls">
          <section className="om07-panel" aria-label="Realización">
            <div className="om07-bus om07-program">
              <span>Program · Actual</span>
              <strong>{connected ? currentProgramScene || 'Sin escena' : 'Sin verificar'}</strong>
            </div>
            <div className="om07-bus om07-preview">
              <span>Preview · Siguiente</span>
              <strong>{!connected ? 'Sin verificar' : !studioMode ? 'Modo Estudio desactivado' : currentPreviewScene || 'Sin escena'}</strong>
            </div>
            <div className="om07-take">
              <select aria-label="Transición instalada en OBS" value={activeTransition}
                disabled={!connected || !availableTransitions.length || transitionPending}
                onChange={event => {
                  setSelectedTransition(event.target.value);
                  onSelectedTransitionChanged?.(event.target.value);
                }}>
                {!availableTransitions.length && <option value="">Sin transiciones</option>}
                {availableTransitions.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
              <button ref={takeRef} type="button" disabled={!connected || !studioMode || sceneBusy || !activeTransition || pendingComponents.length > 0}
                onKeyDown={e => { if (e.repeat) { e.preventDefault(); e.stopPropagation(); } }}
                onClick={() => onExecuteTransition(activeTransition)}>
                {transitionPending ? 'En curso…' : 'Enviar a Program'}
              </button>
            </div>
            <p className={direct ? 'om07-warn' : ''} id="om07-guide">
              {!connected ? 'Conecta OBS para operar escenas.' : direct
                ? isProtectedMode ? 'Cambio directo bloqueado por la protección.' : 'Cambio directo · Un clic cambia Program sin confirmación.'
                : !availableTransitions.length ? 'OBS no informó transiciones disponibles.'
                : isProtectedMode ? 'Confirma antes de pasar a Program.' : 'Enviar a Program ejecuta la transición de inmediato.'}
            </p>
          </section>
          <section className="om07-panel om07-scenes" aria-label="Escenas OBS">
            <h2>Selector de escenas OBS <span>{connected ? obsStatus.scenes.length : '—'}</span></h2>
            <p className={direct ? 'om07-warn' : ''}>
              {!connected ? 'Sin conexión' : studioMode ? 'Selecciona la próxima escena en Preview.'
                : isProtectedMode ? 'Program protegido' : 'Directo a Program · Sin confirmación'}
            </p>
            {connected && obsStatus.scenes.map((scene,index) => {
              const current = scene.name === currentProgramScene;
              const next = studioMode && scene.name === currentPreviewScene;
              return (
                <button key={scene.id} type="button" disabled={sceneBusy}
                  aria-pressed={current || next} aria-describedby="om07-guide"
                  data-bus={current ? 'program' : next ? 'preview' : undefined}
                  onClick={() => handleSceneSelect(scene.name)}>
                  <span>{String(index+1).padStart(2,'0')}</span>
                  <strong>{scene.name}</strong>
                  {(current || next) && <small>{current && next ? 'Ambas' : current ? 'Actual' : 'Sigue'}</small>}
                </button>
              );
            })}
          </section>
          <div className="om07-meta">
            <span data-obs-video-verified={String(videoBadge.verified)} data-obs-video-reason={videoBadge.reason}
              title={videoBadge.detail} className={videoBadge.verified ? '' : 'om07-warn'}>{videoBadge.label}</span>
            <span>Cámara virtual · {camera == null ? 'Sin verificar' : camera ? 'Activa' : 'Inactiva'}</span>
            <span>Verifica la señal en el monitor de OBS.</span>
          </div>
        </div>
        <section className="om07-panel om07-catalog" aria-label="Gráficas del programa">
          <div className="om07-catalog-head">
            <h2>Gráficas del programa</h2>
            <button type="button" onClick={() => setEditLinks(!editLinks)} aria-expanded={editLinks}>
              {editLinks ? 'Cerrar vínculos' : 'Vincular fuentes OBS'}
            </button>
          </div>
          <div className="om07-tally" role="status">
            <strong>En Program</strong>
            {!connected || !program ? 'Visibilidad desconocida' : pendingComponents.length
              ? `Actualizando · ${pendingComponents.length} en curso`
              : visibleGraphics.map(g => g.name).join(' · ') || 'Sin gráficas visibles'}
          </div>
          {connected && program && <div className="live-connection-summary" role="status" aria-live="polite">
            <span><strong>{report.verified}</strong> detectadas</span>
            <span><strong>{report.live}</strong> fuentes visibles</span>
            <span className={report.missing?'text-amber-300':''}><strong>{report.missing}</strong> sin vincular</span>
            {report.ambiguous>0&&<span className="text-rose-300"><strong>{report.ambiguous}</strong> ambiguas</span>}
            <label><input type="checkbox" checked={showOnlyLinked} onChange={e=>setShowOnlyLinked(e.target.checked)}/> Solo detectadas</label>
          </div>}
          <div className="om07-tiles">
            {[...componentLabels, ...Object.values(customComponents).map(config=>({type:config.instanceId!,label:config.name,icon:'✦'}))].map((c) => {
              const config = customComponents[c.type] || components[c.type as ComponentType];
              if (!config) return null;
              if(connected && program && showOnlyLinked && matchingLiveSources(programSources,config,config.type,linkedSource(config)).length!==1)return null;
              const linked = linkedSource(config);
              // Custom graphics MUST be explicitly linked to the browser source with their own URL.
              const matches = matchingLiveSources(programSources, config, config.type, linked);
              const source = matches.length === 1 && matches[0].type === 'browser_source' ? matches[0] : null;
              const pending = pendingComponents.includes(c.type);
              const unavailable = !obsStatus.connected || !program || !source;
              const isLive = obsStatus.connected && !!config.visibleInOBS && !!source?.enabled;
              const status = !obsStatus.connected ? 'OBS DESCONECTADO'
                : !program ? 'SIN ESCENA PROGRAM'
                : !source ? matches.length > 1 ? 'VÍNCULO AMBIGUO' : 'FUENTE NO VINCULADA'
                : pending ? 'APLICANDO…'
                : isLive ? 'VISIBLE EN PROGRAM'
                : config.visibleInOBS && !source.enabled ? 'FUENTE OBS DESACTIVADA'
                : 'OCULTO';
              return (
                <div key={c.type} className="min-w-0">
                  <button
                    type="button"
                    disabled={unavailable || pending || transitionPending || scenePending}
                    onClick={() => onToggleComponentVisibility(c.type, linked || source?.name)}
                    title={source ? `${source.name} · ${obsStatus.currentProgramScene}` : 'Vincula esta gráfica con una fuente de navegador de la escena Program'}
                    className={`w-full flex flex-col justify-between min-h-[100px] p-3 rounded-xl border text-left transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
                      isLive ? 'bg-rose-500/15 border-rose-500/50 text-white shadow-lg shadow-rose-500/15'
                      : 'bg-white/[0.02] border-white/5 hover:border-white/15 text-slate-300'
                    }`}
                  >
                    <span className="flex justify-between items-center w-full"><span className="text-base" aria-hidden="true">{c.icon}</span>
                    <span className={`w-2.5 h-2.5 rounded-full ${isLive ? 'bg-rose-500' : unavailable ? 'bg-amber-400' : 'bg-slate-700'}`} /></span>
                    <span className="text-xs font-bold text-white leading-tight mt-2">{c.label}</span>
                    <span className="text-[10px] text-slate-400 mt-1">{status}</span>
                  </button>
                  <div className="live-graphic-actions">
                    <button type="button" onClick={()=>onEditGraphic(c.type)} title="Abrir esta gráfica en Content Studio">Editar</button>
                    <button type="button" onClick={()=>setDetailGraphic(old=>old===c.type?null:c.type)} aria-expanded={detailGraphic===c.type}>Detalles</button>
                    <button type="button" disabled={!isLive||pending} title="Reproducir la animación publicada sin cambiar su diseño" onClick={()=>onReplayGraphic(c.type,linked||source?.name)}>↻ Motion</button>
                  </div>
                  {detailGraphic===c.type && <div className="live-graphic-details">
                    <div><span>Animación</span><strong>{config.animation.preset}</strong></div>
                    <div><span>Entrada / Salida</span><strong>{config.animation.entryDurationMs} / {config.animation.exitDurationMs} ms</strong></div>
                    <div><span>Capas libres</span><strong>{config.layers?.length??0}</strong></div>
                    <div><span>Fuente OBS</span><strong className="break-all">{source?.name||'Sin vínculo válido'}</strong></div>
                  </div>}
                  {config.instanceId && !linked && !source && obsStatus.connected && program && <button type="button" disabled={!!creatingSource} className="text-[10px] w-full mt-1 py-2 border border-orange-400/30 rounded-lg text-orange-200 bg-orange-400/10 hover:bg-orange-400/20 disabled:opacity-40"
                    onClick={async()=>{
                      if(!window.confirm(`¿Crear una fuente Browser Source para «${config.name}» en la escena «${program.name}»? La fuente quedará DESACTIVADA.`))return;
                      setCreatingSource(config.instanceId!);
                      try{const source=await onCreateCustomSource(config.instanceId!,program.name);changeLink(config.instanceId!,source);}
                      catch(err){window.alert(err instanceof Error?err.message:'No se pudo crear la fuente.');}
                      finally{setCreatingSource(null);}
                    }}>{creatingSource===config.instanceId?'Creando fuente…':'Crear fuente OBS'}</button>}
                  {editLinks && <select
                    aria-label={`Fuente OBS para ${c.label}`}
                    className="w-full mt-1 bg-slate-900 border border-white/20 rounded-lg text-[11px] p-2 text-white"
                    value={linked || ''}
                    onChange={event => changeLink(c.type, event.target.value)}
                    disabled={!program || pending}
                  >
                    <option value="">Detección automática por URL OBS</option>
                    {linked && !bindableSources.some(item => item.name === linked) && <option value={linked} disabled>Vínculo perdido: {linked}</option>}
                    {bindableSources.map(item => <option key={item.id} value={item.name}>{item.name}</option>)}
                  </select>}
                </div>
              );
            })}
          </div>
          {editLinks && <p className="text-xs text-amber-200">Si una gráfica aparece como «Fuente no vinculada», agrégala como fuente de navegador a la escena de OBS o selecciona su nombre exacto. Los vínculos se guardan localmente por escena.</p>}
        </section>
      </div>
      <div className="om07-feedback" role="status" aria-live="polite">{liveFeedback}</div>

      {/* Explicit Auditable Protected Transition Confirmation Dialog (Option B — Fase 10A-R4) */}
      {pendingTransitionIntent && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
          data-testid="protected-transition-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              onCancelProtectedTransition(
                'CANCELLED_BY_BACKDROP',
                'Transición protegida cancelada al cerrar el diálogo (0 escrituras OBS).',
              );
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            onKeyDown={event => {
              if (event.key !== 'Tab') return;
              const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)');
              const first = buttons[0], last = buttons[buttons.length - 1];
              if (event.target === (event.shiftKey ? first : last)) {
                event.preventDefault();
                (event.shiftKey ? last : first)?.focus();
              }
            }}
            aria-labelledby="protected-transition-dialog-title"
            data-testid="protected-transition-dialog"
            data-intent-id={pendingTransitionIntent.intentId}
            className="w-full max-w-lg rounded-2xl border-2 border-amber-500/60 bg-[#0D1017] text-slate-100 shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 bg-amber-950/50 border-b border-amber-500/30 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Shield className="w-5 h-5 text-amber-400 shrink-0" />
                <div>
                  <div className="text-[10px] font-mono uppercase tracking-widest text-amber-300 font-bold">
                    Modo Protegido · Confirmación Única Auditable
                  </div>
                  <h2 id="protected-transition-dialog-title" className="text-base font-extrabold text-white mt-0.5">
                    ¿Pasar “{pendingTransitionIntent.previewScene}” a Program?
                  </h2>
                </div>
              </div>
              <button
                type="button"
                aria-label="Cerrar confirmación de transición"
                onClick={() => onCancelProtectedTransition(
                  'CANCELLED_BY_CLOSE',
                  'Transición protegida cancelada al cerrar el diálogo (0 escrituras OBS).',
                )}
                className="px-2.5 py-1 rounded-lg border border-white/15 text-slate-300 hover:bg-white/10 text-sm font-bold"
              >
                ×
              </button>
            </div>

            <div className="om07-confirm-body p-5 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-xl border border-rose-500/30 bg-rose-950/25 p-3">
                  <div className="text-[10px] font-mono uppercase text-rose-300">Program actual</div>
                  <div className="text-sm font-bold text-white mt-1 break-words" data-testid="ptx-program-scene">
                    {pendingTransitionIntent.programScene}
                  </div>
                </div>
                <div className="rounded-xl border border-emerald-500/40 bg-emerald-950/25 p-3">
                  <div className="text-[10px] font-mono uppercase text-emerald-300">Preview destino</div>
                  <div className="text-sm font-bold text-white mt-1 break-words" data-testid="ptx-preview-scene">
                    {pendingTransitionIntent.previewScene}
                  </div>
                </div>
              </div>

              <div className="rounded-xl border border-white/10 bg-black/40 p-3 grid grid-cols-2 gap-2.5 font-mono text-[11px]">
                <div>
                  <span className="text-slate-400 block">Transición seleccionada</span>
                  <strong className="text-white" data-testid="ptx-transition-name">{pendingTransitionIntent.transitionName}</strong>
                </div>
                <div>
                  <span className="text-slate-400 block">Duración</span>
                  <strong className="text-white" data-testid="ptx-transition-duration">
                    {pendingTransitionIntent.transitionDurationMs !== null
                      ? `${pendingTransitionIntent.transitionDurationMs} ms`
                      : 'No informada por OBS'}
                  </strong>
                </div>
                <div>
                  <span className="text-slate-400 block">Perfil / Sesión OBS</span>
                  <strong className="text-slate-200">{pendingTransitionIntent.productionProfile} · GEN #{pendingTransitionIntent.obsConnectionGeneration}</strong>
                </div>
                <div>
                  <span className="text-slate-400 block">Vigencia restante</span>
                  <strong className="text-amber-300" data-testid="ptx-countdown">{transitionCountdownSec} s</strong>
                </div>
              </div>

              <p className="text-[11px] text-slate-400 leading-relaxed">
                Confirmación de un solo uso (no se recuerda el consentimiento). <strong>Modo Protegido permanecerá activo</strong> después de la transición. Los cambios realizados directamente en OBS Studio son externos a esta protección.
              </p>

              <div className="om07-confirm-actions flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-white/10">
                <button
                  type="button"
                  disabled={emergencyClearBusy}
                  onClick={() => void onHideAllComponents()}
                  className="px-3 py-2 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/35 text-rose-200 font-bold text-xs transition-all disabled:opacity-40"
                  title="Cancela esta confirmación y ejecuta inmediatamente el Despeje de Emergencia"
                >
                  Despeje de Emergencia
                </button>
                <div className="flex items-center gap-2.5">
                  <button
                    ref={cancelTransitionBtnRef}
                    type="button"
                    autoFocus
                    onClick={() => onCancelProtectedTransition(
                      'CANCELLED_BY_OPERATOR',
                      'Transición protegida cancelada por el operador (0 escrituras OBS).',
                    )}
                    className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 border border-white/20 text-white font-bold text-xs focus:outline-none focus:ring-2 focus:ring-amber-400"
                  >
                    Cancelar
                  </button>
                  <button
                    ref={confirmTransitionBtnRef}
                    type="button"
                    disabled={transitionPending}
                    onKeyDown={(e) => {
                      if (e.repeat) {
                        e.preventDefault();
                        e.stopPropagation();
                      }
                    }}
                    onClick={() => void onConfirmProtectedTransition(pendingTransitionIntent.intentId)}
                    className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-extrabold text-xs shadow-lg shadow-amber-600/30 disabled:opacity-40 focus:outline-none focus:ring-2 focus:ring-white"
                  >
                    {transitionPending ? 'Verificando OBS…' : 'Confirmar transición'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
