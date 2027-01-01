import React, { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { 
  NavigationSpace, 
  EpisodeData, 
  EditorialComponentConfig, 
  ComponentType, 
  CountdownState, 
  OBSStatus,
  OBSConnectionConfig,
  BroadcastStateSnapshot,
  CustomComponentRegistry
} from './types';
import { StorageService } from './services/storage';
import type {PublicationHistory} from './utils/publicationEngine';
import {
  EpisodeConflictError,
  PartialPersistenceError,
  SharedStation,
  type EpisodeSaveOptions,
  type EpisodeSaveResult,
} from './services/sharedStation';
import { LibraryService } from './services/libraryService';
import { obsService } from './services/obsWebSocket';
import { Header } from './components/common/Header';
import shellV10Css from './components/common/shellV10.css?inline';
import { ConnectionModal } from './components/common/ConnectionModal';
import { NotificationToast, ToastMessage } from './components/common/NotificationToast';
import {
  broadcastGuardian,
  PublishClearCoordinator,
  type GuardianContextSnapshot,
  type ProtectedTransitionContextSnapshot,
  type ProtectedTransitionExecutionResult,
  type ProtectedTransitionIntent,
} from './services/guardian/broadcastGuardian';
import type { EmergencyClearReport, ProductionProfile } from './services/guardian/guardianTypes';
import { telemetryEngine } from './services/telemetry/telemetryEngine';
import { SOURCE_ALIASES } from './constants/obsSources';
import { INITIAL_COMPONENTS } from './constants/initialData';

// 07.5 / 07.19 — Lazy-load heavy workspace spaces so cold startup parses ONLY the active route
const MissionControlSpace = lazy(() =>
  import('./components/spaces/MissionControlSpace').then((m) => ({ default: m.MissionControlSpace })),
);
const PreflightRundownSpace = lazy(() =>
  import('./components/spaces/PreflightRundownSpace').then((m) => ({ default: m.PreflightRundownSpace })),
);
const BroadcastControlSpace = lazy(() =>
  import('./components/spaces/BroadcastControlSpace').then((m) => ({ default: m.BroadcastControlSpace })),
);
const ContentStudioSpace = lazy(() =>
  import('./components/spaces/ContentStudioSpace').then((m) => ({ default: m.ContentStudioSpace })),
);
const AssetLibrarySpace = lazy(() =>
  import('./components/spaces/AssetLibrarySpace').then((m) => ({ default: m.AssetLibrarySpace })),
);
const BroadcastOverlayRenderer = lazy(() =>
  import('./components/overlays/BroadcastOverlayRenderer').then((m) => ({ default: m.BroadcastOverlayRenderer })),
);
import { matchingLiveSources } from './utils/liveSources';
import { intentMatches, type GraphicIntent } from './utils/liveCatalog';
import {addCustomGraphic,createCustomGraphic,createBlankGraphic,removeCustomGraphic,isCustomRegistry,CUSTOM_ID_PATTERN,matchesCustomOverlayUrl,customOverlayPath,defaultCustomSourceName} from './utils/componentRegistry';

export default function App() {
  // Check if loaded as an OBS Browser Source overlay: ?overlay=lower-third etc.
  const urlParams = new URLSearchParams(window.location.search);
  const overlayParam = urlParams.get('overlay') as ComponentType | null;
  const customOverlayId = urlParams.get('overlayId');

  if (customOverlayId) {
    return CUSTOM_ID_PATTERN.test(customOverlayId)
      ? <Suspense fallback={null}><BroadcastOverlayRenderer overlayType='banner' instanceId={customOverlayId} /></Suspense>
      : null;
  }
  if (overlayParam && Object.hasOwn(INITIAL_COMPONENTS, overlayParam)) {
    return <Suspense fallback={null}><BroadcastOverlayRenderer overlayType={overlayParam} /></Suspense>;
  }

  // Station Application State (08.1.B: lab scenarios compiled out of production builds unless VITE_OBS_LAB_SIMULATIONS==='true')
  const initialSpace: NavigationSpace =
    import.meta.env.VITE_OBS_LAB_SIMULATIONS === 'true'
    && urlParams.get('obsLabMode') === '1'
    && urlParams.get('guardianScenario')
      ? 'en-vivo'
      : 'inicio';
  const [activeSpace, setActiveSpace] = useState<NavigationSpace>(initialSpace);
  const [railCollapsed, setRailCollapsed] = useState<boolean>(() => {
    try { return JSON.parse(localStorage.getItem('om-v10-rail') || 'false') === true; } catch { return false; }
  });
  const [density, setDensity] = useState<'balanced' | 'compact'>(() => {
    try { return localStorage.getItem('om-v10-density') === 'compact' ? 'compact' : 'balanced'; } catch { return 'balanced'; }
  });
  const [viewportNarrow, setViewportNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth <= 900 : false,
  );
  useEffect(() => {
    const onResize = () => setViewportNarrow(window.innerWidth <= 900);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const railForced = activeSpace === 'content-studio' || viewportNarrow;
  const effectiveRailCollapsed = railCollapsed || railForced;
  const effectiveDensity = activeSpace === 'en-vivo' ? 'balanced' : density;
  const handleToggleRail = () => {
    if (railForced) return;
    setRailCollapsed((prev) => {
      const next = !prev;
      try { localStorage.setItem('om-v10-rail', JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const handleToggleDensity = () => {
    setDensity((prev) => {
      const next = prev === 'compact' ? 'balanced' : 'compact';
      try { localStorage.setItem('om-v10-density', next); } catch {}
      return next;
    });
  };
  const [studioFocusGraphic,setStudioFocusGraphic]=useState<string|null>(null);
  const [episode, setEpisode] = useState<EpisodeData>(() => StorageService.loadEpisode());
  const [components, setComponents] = useState<Record<ComponentType, EditorialComponentConfig>>(() =>
    StorageService.loadDraftComponents()
  );
  const [customComponents, setCustomComponents] = useState<CustomComponentRegistry>(() => StorageService.loadDraftCustomComponents());
  const [publishedComponents, setPublishedComponents] = useState<Record<ComponentType, EditorialComponentConfig>>(() => StorageService.loadComponents());
  const [publishedCustomComponents, setPublishedCustomComponents] = useState<CustomComponentRegistry>(() => StorageService.loadCustomComponents());
  const publishedRef = useRef(publishedComponents);
  const publishedCustomRef = useRef(publishedCustomComponents);
  const [publicationHistory, setPublicationHistory] = useState<PublicationHistory>({});
  const [publicationBusy, setPublicationBusy] = useState(false);
  const customRef = useRef(customComponents);
  const customRevision = useRef(0);
  const [countdown, setCountdown] = useState<CountdownState>(() => StorageService.loadCountdown());
  const [obsStatus, setObsStatus] = useState<OBSStatus>(() => obsService.getStatus());
  const [obsConfig, setObsConfig] = useState<OBSConnectionConfig>(() => obsService.getConfig());
  // 10A-R2: Session-scoped output profile lifted above all workspace spaces (never persisted to disk, never alters OBS profile).
  const [productionProfile, setProductionProfile] = useState<ProductionProfile>('DIRECT_OBS_YOUTUBE');
  const [lastEmergencyClearReport, setLastEmergencyClearReport] = useState<EmergencyClearReport | null>(null);
  const [emergencyClearBusy, setEmergencyClearBusy] = useState(false);
  const [pendingTransitionIntent, setPendingTransitionIntent] = useState<ProtectedTransitionIntent | null>(null);
  const [transitionOutcomeBanner, setTransitionOutcomeBanner] = useState<ProtectedTransitionExecutionResult | null>(null);
  const [auditRefreshKey, setAuditRefreshKey] = useState(0);
  const publishClearCoordinator = useRef(new PublishClearCoordinator());
  const [isProtectedMode, setIsProtectedMode] = useState(true);
  // 10A-R5: Always-fresh synchronous snapshot of App-level transition guard context (avoid stale closure across awaits).
  const latestTransitionGuardStateRef = useRef({
    isProtectedMode,
    productionProfile,
    activeSpace,
  });
  latestTransitionGuardStateRef.current = {
    isProtectedMode,
    productionProfile,
    activeSpace,
  };
  const [isConnectionModalOpen, setIsConnectionModalOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [livePending, setLivePending] = useState<string[]>([]);
  const pendingLive = useRef(new Set<string>());
  const [transitionPending, setTransitionPending] = useState(false);
  const [scenePending, setScenePending] = useState(false);
  const sceneBusy = useRef(false);
  const transitionBusy = useRef(false);
  const [liveFeedback, setLiveFeedback] = useState('');
  const [componentSaveStatus, setComponentSaveStatus] = useState<'saved'|'saving'|'error'>('saved');
  const componentRevision = useRef(0);
  const componentsRef = useRef(components);
  // Preserve order of episode saves when quickly rearranging rundown or editing notes.
  const episodeSaveQueue = useRef<Promise<unknown>>(Promise.resolve());
  const activeEpisodeRef = useRef<EpisodeData>(episode);
  activeEpisodeRef.current = episode;
  const episodeSaveSeq = useRef(0);
  const [episodeRecoveryBusy, setEpisodeRecoveryBusy] = useState(false);
  const [episodeSyncAlert, setEpisodeSyncAlert] = useState<{
    kind: 'error' | 'partial' | 'conflict' | 'diverged';
    title: string;
    message: string;
    pendingEpisode?: EpisodeData;
    pendingOptions?: EpisodeSaveOptions;
    serverEpisode?: EpisodeData;
  } | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushComponentChanges = async () => {
    const revision = componentRevision.current;
    setComponentSaveStatus('saving');
    try {
      await SharedStation.publish({ draftComponents: componentsRef.current });
      if (revision === componentRevision.current) setComponentSaveStatus('saved');
    } catch (err: any) {
      setComponentSaveStatus('error');
      showToast('error', 'No se pudo guardar el borrador', err.message);
    }
  };

  const scheduleComponentSave = (delayMs = 350) => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => { saveTimer.current = null; void flushComponentChanges(); }, delayMs);
  };

  // 09H: Control-station-wide telemetry collector lifecycle (STRICTLY outside overlay/Browser Source routes).
  // Maintains a single deduplicated background collector across all spaces without requiring visits to Rendimiento OBS,
  // and cleans up cleanly on unmount / React StrictMode remounts.
  useEffect(() => {
    const unsubscribeTelemetry = telemetryEngine.subscribe(() => {});
    return () => {
      unsubscribeTelemetry();
    };
  }, []);

  // Subscribe to OBS WebSocket status updates and keep Broadcast Guardian + Graphics Engine synchronized (09F)
  useEffect(() => {
    const pushVisibility = (
      payload: Parameters<typeof SharedStation.reportObsVisibility>[0],
      useKeepalive = false,
    ) => {
      const { clientSessionId, clientSessionStartedAt } = obsService.getClientSessionIdentity();
      const sequence = obsService.nextVisibilitySequence();
      const fullPayload = {
        ...payload,
        clientSessionId,
        clientSessionStartedAt,
        sequence,
      };
      void SharedStation.reportObsVisibility(fullPayload, { useKeepalive }).then((res) => {
        obsService.recordVisibilitySyncResult({
          ok: res.ok,
          httpStatus: res.httpStatus,
          code: res.code,
          error: res.error,
          superseded: res.superseded,
          visibilityState: fullPayload.visibilityState,
          obsConnected: fullPayload.obsConnected,
          clientSessionId,
          generation: fullPayload.connectionGeneration,
          sequence,
          reason: fullPayload.reason ?? 'unspecified',
          attempts: res.attempts,
          at: new Date().toISOString(),
        });
      });
    };

    const unsubscribe = obsService.subscribe((newStatus) => {
      setObsStatus(newStatus);
    });
    const unhookGuardian = obsService.registerGuardianHooks({
      onInvalidate: (reason) => {
        broadcastGuardian.invalidateAllConfirmations();
        const st = obsService.getStatus();
        // B01-GRD-001 / B01-RC2-001: Immediately invalidate engine visibility certainty on WS disconnect/resync
        // while keeping published graphics & Browser Sources completely untouched.
        pushVisibility({
          visibilityState: 'OBS_VISIBILITY_UNKNOWN',
          obsConnected: Boolean(st.connected && reason !== 'obs_socket_closed' && reason !== 'obs_manual_disconnect' && reason !== 'obs_new_connection_generation'),
          connectionGeneration: st.connectionGeneration ?? 0,
          reason,
          reconciled: false,
        });
      },
      onReconciled: (generation) => {
        broadcastGuardian.markStateReconciled();
        const st = obsService.getStatus();
        if (st.operationallyReady && st.connectionState === 'READY' && st.connectionGeneration === generation) {
          const verifiedSourceCount = st.scenes.reduce((sum, sc) => sum + sc.sources.length, 0);
          pushVisibility({
            visibilityState: 'OBS_VISIBILITY_CONFIRMED',
            obsConnected: true,
            connectionGeneration: generation,
            reason: 'obs_graph_reconciled',
            programScene: st.currentProgramScene ?? null,
            verifiedSourceCount,
            reconciled: true,
          });
        }
      },
      onEvidenceRenewed: (generation) => {
        const st = obsService.getStatus();
        if (st.operationallyReady && st.connectionState === 'READY' && st.connectionGeneration === generation) {
          const verifiedSourceCount = st.scenes.reduce((sum, sc) => sum + sc.sources.length, 0);
          pushVisibility({
            visibilityState: 'OBS_VISIBILITY_CONFIRMED',
            obsConnected: true,
            connectionGeneration: generation,
            reason: 'obs_evidence_renewed',
            programScene: st.currentProgramScene ?? null,
            verifiedSourceCount,
            reconciled: true,
          });
        }
      },
    });
    const handleBeforeUnload = () => {
      const st = obsService.getStatus();
      pushVisibility(
        {
          visibilityState: 'OBS_VISIBILITY_UNKNOWN',
          obsConnected: false,
          connectionGeneration: st.connectionGeneration ?? 0,
          reason: 'control_ui_closed',
          reconciled: false,
        },
        true,
      );
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload);
      unsubscribe();
      unhookGuardian();
    };
  }, []);

  // Sync station and OBS Browser Sources through the local bridge. On first run,
  // migrate existing user data from localStorage without deleting it.
  useEffect(() => {
    let active = true;
    void SharedStation.read().then(async shared => {
      if (!active) return;
      if (!shared) {
        await SharedStation.publish({
          episode: StorageService.loadEpisode(),
          components: StorageService.loadComponents(),
          customComponents: StorageService.loadCustomComponents(),
          draftComponents: StorageService.loadDraftComponents(),
          draftCustomComponents: StorageService.loadDraftCustomComponents(),
          countdown: StorageService.loadCountdown(),
        });
      } else {
        if (shared.episode) {
          activeEpisodeRef.current = shared.episode;
          setEpisode(shared.episode);
          localStorage.setItem('stdq_obs_master_episode_v3', JSON.stringify(shared.episode));
        }
        const syncStatus = SharedStation.getEpisodeSyncStatus();
        if (syncStatus?.diverged) {
          setEpisodeSyncAlert({
            kind: 'diverged',
            title: 'Catálogo de episodios pendiente de sincronización',
            message: syncStatus.pendingEpisodeId
              ? 'Existe una sincronización de episodio pendiente con Biblioteca. La estación conserva la versión activa; reconcilia el catálogo para alinearlos.'
              : 'La copia del episodio activo en Biblioteca difiere de la estación. La estación conserva la escaleta activa; puedes reconciliar el catálogo sin perder cambios.',
            serverEpisode: shared.episode,
          });
        }
        if (shared.components) {
          publishedRef.current = shared.components;
          setPublishedComponents(shared.components);
          StorageService.saveComponents(shared.components, false);
        }
        if (shared.customComponents && isCustomRegistry(shared.customComponents)) {
          publishedCustomRef.current = shared.customComponents;
          setPublishedCustomComponents(shared.customComponents);
          StorageService.saveCustomComponents(shared.customComponents, false);
        }
        if (shared.publicationHistory) setPublicationHistory(shared.publicationHistory);
        // Migration: the existing published records become the initial draft,
        // without changing what OBS Browser Sources receive.
        const incomingDraft = shared.draftComponents ?? shared.components;
        if (incomingDraft && componentRevision.current === 0) {
          const merged = { ...StorageService.loadDraftComponents(), ...incomingDraft };
          if (!merged['logo-bug']?.branding) merged['logo-bug'] = { ...merged['logo-bug'], branding: INITIAL_COMPONENTS['logo-bug'].branding };
          componentsRef.current = merged;
          setComponents(merged);
          StorageService.saveDraftComponents(merged);
        }
        const incomingCustomDraft = shared.draftCustomComponents ?? shared.customComponents;
        if (incomingCustomDraft && customRevision.current === 0 && isCustomRegistry(incomingCustomDraft)) {
          customRef.current = incomingCustomDraft;
          setCustomComponents(incomingCustomDraft);
          StorageService.saveDraftCustomComponents(incomingCustomDraft);
        }
        if (!shared.draftComponents || !shared.draftCustomComponents) {
          void SharedStation.publish({
            ...(!shared.draftComponents ? { draftComponents: componentRevision.current===0 ? (incomingDraft ?? componentsRef.current) : componentsRef.current } : {}),
            ...(!shared.draftCustomComponents ? { draftCustomComponents: customRevision.current===0 ? (incomingCustomDraft ?? customRef.current) : customRef.current } : {}),
          }).catch(err => showToast('warning', 'No se pudo migrar el borrador', err.message));
        }
        if (shared.countdown) { setCountdown(shared.countdown); localStorage.setItem('stdq_obs_master_countdown_v3', JSON.stringify(shared.countdown)); }
      }
    }).catch(err => showToast('warning', 'Sincronización local no disponible', err.message));
    return () => { active = false; };
  }, []);

  // Countdown by deadline rather than subtracting a second for each timer tick.
  useEffect(() => {
    if (!countdown.isRunning || countdown.isPaused || !countdown.deadlineMs) return;
    const id = window.setInterval(() => {
      setCountdown(prev => {
        if (!prev.isRunning || prev.isPaused || !prev.deadlineMs) return prev;
        const seconds = Math.max(0, Math.ceil((prev.deadlineMs - Date.now()) / 1000));
        if (seconds === prev.remainingSeconds) return prev;
        if (seconds === 0) {
          const finished = { ...prev, remainingSeconds: 0, isRunning: false, deadlineMs: undefined };
          StorageService.saveCountdown(finished);
          return finished;
        }
        return { ...prev, remainingSeconds: seconds };
      });
    }, 250);
    return () => window.clearInterval(id);
  }, [countdown.isRunning, countdown.isPaused, countdown.deadlineMs]);

  // Toast helper
  const showToast = (type: ToastMessage['type'], title: string, message?: string) => {
    const id = Date.now().toString() + Math.random().toString(36).substring(2, 5);
    setToasts((prev) => [...prev.filter(item => item.title !== title), { id, type, title, message }].slice(-3));
  };

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  // Handlers for components & OBS
  /** A graphic is ON AIR only after its real OBS source and bridge respond. */
  const handleToggleComponentVisibility = async (type: ComponentType | string, selectedSource?: string, intent?: GraphicIntent) => {
    if (pendingLive.current.has(type)) return;
    if (publishClearCoordinator.current.isClearInFlight()) {
      showToast('warning', 'Despeje de emergencia en curso', 'Espera a que finalice el despeje antes de cambiar visibilidad.');
      return;
    }
    const clearEpochAtStart = publishClearCoordinator.current.getClearEpoch();
    pendingLive.current.add(type);
    setLivePending([...pendingLive.current]);
    try {
      const isCustom = !!publishedCustomRef.current[type];
      const comp = isCustom ? publishedCustomRef.current[type] : publishedRef.current[type as ComponentType];
      if (!comp) throw new Error('Componente no disponible.');
      const status = obsService.getStatus();
      if (!status.connected) throw new Error('Conecta OBS antes de mostrar u ocultar gráficas.');
      const scene = status.scenes.find(item => item.name === status.currentProgramScene);
      if (!scene) throw new Error('No hay una escena Program confirmada en OBS.');
      const matches = matchingLiveSources(scene.sources, comp, comp.type, selectedSource);
      if (matches.length !== 1 || matches[0]?.type !== 'browser_source') throw new Error(matches.length === 0
        ? `No está vinculada la fuente «${comp.name}» en la escena «${scene.name}». Selecciona la fuente desde En Vivo.`
        : `No hay una única fuente de navegador válida para «${comp.name}». Vincula una Browser Source específica desde En Vivo.`);
      const source = matches[0];
      if(isCustom){
        const actualUrl=await obsService.browserSourceUrl(source.name);
        if(!matchesCustomOverlayUrl(actualUrl,comp.instanceId!))
          throw new Error(`La fuente «${source.name}» no usa la URL exclusiva de «${comp.name}». Copia su URL desde Content Studio o crea la fuente desde En Vivo.`);
      }
      if (publishClearCoordinator.current.getClearEpoch() !== clearEpochAtStart || publishClearCoordinator.current.isClearInFlight()) {
        throw new Error('Operación cancelada por despeje de emergencia en curso.');
      }
      if (intent && isCustom) {
        // Browser URL lookup yielded control. Reject a changed scene, binding or publication.
        const latest = obsService.getStatus();
        const program = latest.scenes.find(s => s.name === latest.currentProgramScene);
        const current = matchingLiveSources(program?.sources ?? [], comp, comp.type, selectedSource);
        if (!latest.connected || program?.name !== scene.name || current.length !== 1 ||
            current[0].id !== source.id || current[0].enabled !== source.enabled ||
            publishedCustomRef.current[type] !== comp) {
          throw new Error('El estado cambió durante la verificación. Revisa la gráfica antes de continuar.');
        }
      }
      const willBeVisible = !(comp.visibleInOBS && source.enabled);
      // A stale Retirar click must never show a graphic or operate on another scene.
      if (intent && !intentMatches(intent, scene.name, comp.visibleInOBS && source.enabled)) {
        throw new Error('Program o la visibilidad cambió. Revisa la gráfica antes de continuar.');
      }
      const updatedConfig = { ...comp, visibleInOBS: willBeVisible, updatedAt: new Date().toISOString() };
      const updated = isCustom
        ? addCustomGraphic(publishedCustomRef.current, updatedConfig)
        : { ...publishedRef.current, [type]: updatedConfig };
      if (willBeVisible) {
        // Enable OBS first, so we never announce a visible graphic without a source.
        await obsService.setSourceVisibility(scene.name, source.name, true);
        if (publishClearCoordinator.current.getClearEpoch() !== clearEpochAtStart || publishClearCoordinator.current.isClearInFlight()) {
          await obsService.setSourceVisibility(scene.name, source.name, false).catch(() => undefined);
          throw new Error('Activación revertida por despeje de emergencia en curso.');
        }
        try { await SharedStation.publish(isCustom ? { customComponents: updated as CustomComponentRegistry } : { components: updated as Record<ComponentType, EditorialComponentConfig> }); }
        catch (err) {
          if (!source.enabled) await obsService.setSourceVisibility(scene.name, source.name, false).catch(() => undefined);
          throw err;
        }
      } else {
        await SharedStation.publish(isCustom ? { customComponents: updated as CustomComponentRegistry } : { components: updated as Record<ComponentType, EditorialComponentConfig> });
      }
      if (publishClearCoordinator.current.getClearEpoch() !== clearEpochAtStart || publishClearCoordinator.current.isClearInFlight()) {
        return;
      }
      if (isCustom) {
        publishedCustomRef.current = updated as CustomComponentRegistry;
        
        setPublishedCustomComponents(publishedCustomRef.current);
        StorageService.saveCustomComponents(publishedCustomRef.current, false);
      } else {
        publishedRef.current = updated as Record<ComponentType, EditorialComponentConfig>;
        
        setPublishedComponents(publishedRef.current);
        StorageService.saveComponents(publishedRef.current, false);
      }
      if (!willBeVisible) {
        const exitMs = Math.min(2500, Math.max(50, Number(comp.animation?.exitDurationMs) || 350));
        await new Promise<void>(resolve => window.setTimeout(resolve, exitMs + 100));
        try { await obsService.setSourceVisibility(scene.name, source.name, false); }
        catch (err: any) {
          setLiveFeedback(`${comp.name}: oculto por HTML; OBS no pudo apagar la fuente.`);
          showToast('warning', 'Fuente OBS pendiente de ocultar', err.message);
          return;
        }
      }
      setLiveFeedback(`${comp.name}: ${willBeVisible ? 'visible' : 'oculto'} en ${scene.name}.`);
    } catch (err: any) {
      setLiveFeedback(`No se completó la operación: ${err.message}`);
      showToast('error', 'No se modificó la gráfica', err.message);
    } finally {
      pendingLive.current.delete(type);
      setLivePending([...pendingLive.current]);
    }
  };

  /** Replay the already-published animation; never edits its design or creates a revision. */
  const handleReplayGraphic = async (id:string,linkedName?:string) => {
    if(pendingLive.current.has(id))return;
    pendingLive.current.add(id);setLivePending([...pendingLive.current]);
    try{
      const custom=!!publishedCustomRef.current[id];
      const config=custom?publishedCustomRef.current[id]:publishedRef.current[id as ComponentType];
      const status=obsService.getStatus();
      const scene=status.scenes.find(s=>s.name===status.currentProgramScene);
      if(!config||!config.visibleInOBS||!status.connected||!scene)throw new Error('La gráfica no está confirmada en Program');
      const sources=matchingLiveSources(scene.sources,config,config.type,linkedName||config.obsSourceLinks?.[scene.name]);
      if(sources.length!==1||!sources[0].enabled)throw new Error('No hay una única fuente activa de esta gráfica');
      if(custom&&!matchesCustomOverlayUrl(await obsService.browserSourceUrl(sources[0].name),id))throw new Error('La URL OBS no pertenece a esta gráfica');
      const update={...config,animationReplay:(config.animationReplay??0)+1};
      if(custom){const next={...publishedCustomRef.current,[id]:update};await SharedStation.publish({customComponents:next});
        publishedCustomRef.current=next;setPublishedCustomComponents(next);StorageService.saveCustomComponents(next,false);
      }else{const next={...publishedRef.current,[id]:update};await SharedStation.publish({components:next});
        publishedRef.current=next;setPublishedComponents(next);StorageService.saveComponents(next,false);
      }
      setLiveFeedback(`${config.name}: animación repetida en Program.`);
    }catch(error){showToast('error','No se pudo repetir animación',error instanceof Error?error.message:undefined);}
    finally{pendingLive.current.delete(id);setLivePending([...pendingLive.current]);}
  };

  const buildProtectedTransitionCtx = (transitionName: string): ProtectedTransitionContextSnapshot => {
    const diag = obsService.getDiagnostics();
    const graph = obsService.getReconciledGraph();
    const sessionIdent = obsService.getClientSessionIdentity();
    const programSceneObj = graph.scenes.find((s) => s.name === graph.currentProgramScene);
    const previewSceneObj = graph.scenes.find((s) => s.name === graph.currentPreviewScene);
    return {
      connected: Boolean(obsService.getStatus().connected),
      authenticated: Boolean(diag.authenticated),
      synchronized: Boolean(diag.synchronized),
      graphComplete: Boolean(graph.graphComplete),
      stale: Boolean(graph.stale),
      stateFreshnessMs: diag.stateFreshnessMs,
      clientSessionId: sessionIdent.clientSessionId,
      obsConnectionGeneration: diag.connectionGeneration,
      obsGraphRevision: graph.revision,
      sceneCollectionName: graph.sceneCollectionName ?? null,
      sceneNames: graph.scenes.map((s) => s.name),
      programScene: graph.currentProgramScene || '',
      programSceneId: graph.sceneUuids?.[graph.currentProgramScene] ?? programSceneObj?.id ?? graph.currentProgramScene ?? '',
      previewScene: graph.currentPreviewScene || '',
      previewSceneId: graph.sceneUuids?.[graph.currentPreviewScene] ?? previewSceneObj?.id ?? graph.currentPreviewScene ?? '',
      transitionName,
      activeObsTransitionName: graph.currentTransitionName,
      transitionDurationMs: graph.currentTransitionDurationMs ?? null,
      availableTransitions: [...graph.availableTransitions],
      transitionInProgress: Boolean(graph.transitionInProgress),
      studioMode: graph.studioMode === true,
      isProtectedMode,
      productionProfile,
    };
  };

  // Cancel pending protected transition confirmation when leaving En Vivo or unmounting
  useEffect(() => {
    if (activeSpace !== 'en-vivo' && pendingTransitionIntent) {
      const res = broadcastGuardian.cancelProtectedTransitionIntent(
        'CANCELLED_VIEW_CHANGED',
        'Confirmación de transición protegida cancelada al cambiar de vista.',
      );
      setPendingTransitionIntent(null);
      if (res) {
        setTransitionOutcomeBanner(res);
        setLiveFeedback(res.message);
        setAuditRefreshKey((k) => k + 1);
      }
    }
  }, [activeSpace, pendingTransitionIntent]);

  // Revalidate pending protected transition intent on OBS state/profile/mode updates (NEVER invalidated by plain telemetry polling)
  useEffect(() => {
    if (!pendingTransitionIntent) return;
    const ctx = buildProtectedTransitionCtx(pendingTransitionIntent.transitionName);
    const check = broadcastGuardian.validateProtectedTransitionIntent(ctx);
    if (!check.valid) {
      setPendingTransitionIntent(null);
      if (check.result) {
        setTransitionOutcomeBanner(check.result);
        setLiveFeedback(check.result.message);
        showToast('warning', 'Confirmación de transición invalidada', check.result.message);
      }
      setAuditRefreshKey((k) => k + 1);
    }
  }, [obsStatus, productionProfile, isProtectedMode, pendingTransitionIntent]);

  // Enforce bounded 15 s TTL expiry while the confirmation dialog is open
  useEffect(() => {
    if (!pendingTransitionIntent) return;
    const timer = window.setInterval(() => {
      const ctx = buildProtectedTransitionCtx(pendingTransitionIntent.transitionName);
      const check = broadcastGuardian.validateProtectedTransitionIntent(ctx);
      if (!check.valid) {
        setPendingTransitionIntent(null);
        if (check.result) {
          setTransitionOutcomeBanner(check.result);
          setLiveFeedback(check.result.message);
          showToast('warning', 'Confirmación de transición caducada', check.result.message);
        }
        setAuditRefreshKey((k) => k + 1);
      }
    }, 250);
    return () => window.clearInterval(timer);
  }, [pendingTransitionIntent, productionProfile, isProtectedMode]);

  const handleChangeProductionProfile = (next: ProductionProfile) => {
    if (next === productionProfile) return;
    broadcastGuardian.setProductionProfile(next);
    const hadPendingTransition = Boolean(broadcastGuardian.getActiveProtectedTransitionIntent());
    broadcastGuardian.invalidateAllConfirmations('PROFILE_CHANGED');
    if (hadPendingTransition) {
      setPendingTransitionIntent(null);
      const latest = broadcastGuardian.getAuditTrail().find((e) => e.actionId === 'TRIGGER_TRANSITION');
      setTransitionOutcomeBanner({
        intentId: latest?.targetType || 'profile-invalidated',
        outcome: 'INVALIDATED',
        reasonCode: 'PROFILE_CHANGED',
        message: 'Confirmación de transición invalidada: cambió el perfil de salida de la sesión.',
        transitionSwitched: false,
        triggerSent: false,
        effectiveProgramScene: null,
      });
      setLiveFeedback('Confirmación de transición invalidada al cambiar de perfil de salida.');
      setAuditRefreshKey((k) => k + 1);
    }
    setProductionProfile(next);
  };

  /**
   * Unified Emergency Graphics Clear / Panic (10A-R2).
   * Single execution path for BOTH "Pánico: Despejar Gráficas" and Guardian "Despeje de Gráficas".
   * - Enforces anti-double-click mutex and avoids racing with active visibility/publication operations.
   * - Clears local HTML overlays (preserving published designs & drafts) even when OBS is disconnected.
   * - Delegates OBS source clearing exclusively to `broadcastGuardian.executeEmergencyGraphicsClear`
   *   with strict URL-parser identity verification, group traversal, post-clear readback, persistent report,
   *   and exactly ONE audit entry per operation.
   */
  const handleHideAllComponents = async (): Promise<EmergencyClearReport> => {
    return await publishClearCoordinator.current.runEmergencyClear(async (): Promise<EmergencyClearReport> => {
      const diag = obsService.getDiagnostics();
      const graph = obsService.getReconciledGraph();
      const tel = telemetryEngine.getSnapshot();
      const guardianCtx: GuardianContextSnapshot = {
        obsConnectionState: diag.connectionState,
        obsConnectionGeneration: diag.connectionGeneration,
        obsAuthenticated: diag.authenticated,
        obsSynchronized: diag.synchronized,
        obsGraph: graph,
        obsStateFreshnessMs: diag.stateFreshnessMs,
        streamActive: diag.authenticated && graph.streamActive !== null ? graph.streamActive : null,
        streamReconnecting: Boolean(tel.streamReconnecting),
        recordingActive: diag.authenticated && graph.recordingActive !== null ? graph.recordingActive : null,
        virtualCamActive: diag.authenticated && graph.virtualCamActive !== null ? graph.virtualCamActive : null,
        studioMode: graph.studioMode === true,
        sceneCollectionName: 'default',
        sceneCollectionKnown: diag.synchronized && graph.graphComplete,
        graphicsEngineStatus: tel.graphics.status,
        graphicsEngineFreshnessMs: tel.graphics.freshnessMs ?? null,
        graphicsEngineStale: Boolean(tel.graphics.stale),
        graphicsEngineStatusReason: tel.graphics.statusReason,
        graphicsEngineInstanceId: tel.graphics.instanceId,
        graphicsEngineDataDirHash: tel.graphics.dataDirHash ?? null,
        persistenceBlocked: tel.graphics.recoveryBlocked,
        persistenceStatus: tel.graphics.persistenceStatus,
        recoveryStatus: tel.graphics.recoveryAction,
        publishedMediaUrls: new Set<string>(),
        publishedGraphicStates: {},
        stationRevision: tel.graphics.publishedRevision ?? 0,
        audioSources: tel.audio.sources.map((src) => ({
          sourceName: src.sourceName,
          existsInObs: src.existsInObs,
          muted: src.muted,
          signalActive: src.signalActive,
        })),
        targetFps: tel.frames.targetFps ?? graph.videoSettings?.fps ?? null,
        activeFps: tel.frames.activeFps,
        hostAvailableMemoryGib: tel.host.memoryAvailableGib,
        hostCpuTempC: tel.host.cpuPackageTempC,
        activeAlertCount: tel.activeAlerts.length,
        criticalAlertCount: tel.activeAlerts.filter((a) => a.severity === 'CRITICAL').length,
      };

      setEmergencyClearBusy(true);
      try {
        const updatedCustom = Object.fromEntries(Object.entries(publishedCustomRef.current).map(([id, config]) => [id, {
          ...config, visibleInOBS: false, updatedAt: new Date().toISOString(),
        }])) as CustomComponentRegistry;
        const updated = Object.fromEntries(Object.entries(publishedRef.current).map(([type, config]) => [type, {
          ...config, visibleInOBS: false, updatedAt: new Date().toISOString(),
        }])) as Record<ComponentType, EditorialComponentConfig>;

        let htmlCleared = false;
        let htmlClearError: string | undefined;
        try {
          await SharedStation.publish({ components: updated, customComponents: updatedCustom });
          publishedCustomRef.current = updatedCustom;
          setPublishedCustomComponents(updatedCustom);
          StorageService.saveCustomComponents(updatedCustom, false);
          publishedRef.current = updated;
          setPublishedComponents(updated);
          StorageService.saveComponents(updated, false);
          htmlCleared = true;
        } catch (err: any) {
          htmlCleared = false;
          htmlClearError = err instanceof Error ? err.message : String(err || 'Error al guardar estado HTML oculto');
        }

        const managedAliases = new Set<string>();
        Object.entries(updated).forEach(([type, config]) => {
          [config.name, ...(SOURCE_ALIASES[type] || [])].forEach((n) => {
            if (typeof n === 'string' && n.trim()) managedAliases.add(n.trim());
          });
        });
        Object.values(updatedCustom).forEach((comp) => {
          if (comp.name?.trim()) managedAliases.add(comp.name.trim());
          Object.values(comp.obsSourceLinks || {}).forEach((n) => {
            if (typeof n === 'string' && n.trim()) managedAliases.add(n.trim());
          });
        });
        try {
          const linked = Object.values(JSON.parse(localStorage.getItem('stdq_live_source_links_v1') || '{}'));
          for (const v of linked) {
            if (typeof v === 'string' && v.trim()) managedAliases.add(v.trim());
          }
        } catch { /* Links are optional */ }

        const report = await broadcastGuardian.executeEmergencyGraphicsClear(
          obsService.createEmergencyClearAdapter({ verifyPostClear: true }),
          managedAliases,
          guardianCtx,
          {
            allowedOrigins: typeof window !== 'undefined' ? [window.location.origin] : [],
            htmlClearResult: { ok: htmlCleared, error: htmlClearError },
          },
        );

        setPendingTransitionIntent(null);
        setLastEmergencyClearReport(report);
        setAuditRefreshKey((k) => k + 1);

        if (report.status === 'ALL_CLEAR') {
          showToast(
            'success',
            'Despeje de emergencia — ALL_CLEAR',
            `${report.hiddenSources}/${report.attemptedManagedSources} fuentes OBS verificadas y ocultadas · ${report.excludedSources?.length ?? 0} ajenas preservadas · HTML desactivado.`,
          );
        } else if (report.status === 'OBS_DISCONNECTED') {
          showToast(
            'warning',
            htmlCleared ? 'Gráficas HTML desactivadas (OBS desconectado)' : 'Despeje incompleto (OBS desconectado)',
            htmlCleared
              ? 'OBS desconectado: no se pudo confirmar el apagado de fuentes en OBS.'
              : `OBS desconectado y error HTML: ${htmlClearError || 'desconocido'}.`,
          );
        } else {
          showToast(
            'warning',
            'Despeje PARCIAL — revisar informe Guardian',
            `${report.hiddenSources}/${report.attemptedManagedSources} fuentes OBS ocultadas · ${report.failures.length} incidencia(s).`,
          );
        }

        return report;
      } finally {
        setEmergencyClearBusy(false);
      }
    });
  };

  const persistCustomRegistry = (registry:CustomComponentRegistry) => {
    customRef.current = registry;
    customRevision.current += 1;
    setCustomComponents(registry);
    StorageService.saveDraftCustomComponents(registry);
    const revision=++componentRevision.current;
    setComponentSaveStatus('saving');
    void SharedStation.publish({draftCustomComponents:registry})
      .then(()=>{if(componentRevision.current===revision)setComponentSaveStatus('saved');})
      .catch(err=>{setComponentSaveStatus('error');showToast('error','Error de guardado de gráficas personalizadas',err.message);});
  };

  const handleCreateCustomSource = async (id:string,sceneName:string):Promise<string>=>{
    const graphic=publishedCustomRef.current[id];
    if(!graphic)throw new Error('Publica la gráfica antes de crear su fuente OBS.');
    const sourceName=defaultCustomSourceName(id);
    const url=`${window.location.origin}${customOverlayPath(id)}`;
    await obsService.createCustomBrowserSource(sceneName,sourceName,url);
    showToast('success','Fuente OBS creada',`«${sourceName}» añadida en «${sceneName}» y desactivada por seguridad.`);
    return sourceName;
  };

  const handleCreateCustomComponent = (template:ComponentType|'blank', name:string):string => {
    const graphic=template==='blank' ? createBlankGraphic(componentsRef.current.editorial,name) : createCustomGraphic(componentsRef.current[template],name);
    persistCustomRegistry(addCustomGraphic(customRef.current,graphic));
    showToast('success','Nueva gráfica creada',`Configura una fuente Browser Source con la URL propia de «${graphic.name}».`);
    return graphic.instanceId!;
  };
  const handleRemoveCustomComponent = (id:string):void => {
    const config=customRef.current[id];
    if (!config) return;
    if (publishedCustomRef.current[id]) throw new Error('Esta gráfica ya fue publicada. Debe retirarse de la emisión y archivarse en una futura operación de retiro segura.');
    persistCustomRegistry(removeCustomGraphic(customRef.current,id));
    showToast('success','Gráfica eliminada',`Revisa si la fuente OBS «${config.name}» sigue en alguna escena.`);
  };

  const handleUpdateComponent = (updatedConfig: EditorialComponentConfig) => {
    if (updatedConfig.instanceId) {
      if (!customRef.current[updatedConfig.instanceId]) throw new Error('Esta gráfica ya no existe en el registro');
      persistCustomRegistry(addCustomGraphic(customRef.current, updatedConfig));
      return;
    }
    // Always start from the latest React edit (not from an outdated localStorage read).
    const updated = { ...componentsRef.current, [updatedConfig.type]: updatedConfig };
    componentsRef.current = updated;
    componentRevision.current += 1;
    setComponents(updated);
    StorageService.saveDraftComponents(updated);
    setComponentSaveStatus('saving');
    scheduleComponentSave();
  };

  const handlePublishGraphic = async (id: string) => {
    if (publicationBusy) return;
    setPublicationBusy(true);
    setComponentSaveStatus('saving');
    try {
      await publishClearCoordinator.current.runPublish(async ({ assertNotSuperseded }) => {
        const liveConfig = id.startsWith('gfx-') ? publishedCustomRef.current[id] : publishedRef.current[id as ComponentType];
        if (liveConfig?.visibleInOBS) throw new Error('Esta gráfica figura al aire. Retírala antes de publicar.');
        // Fail closed if OBS shows the source in Program, even when the local flag is stale.
        const actualObs = obsService.getStatus();
        const program = actualObs.scenes.find(scene => scene.name === actualObs.currentProgramScene);
        if (actualObs.connected && program && liveConfig) {
          const active = program.sources.some(source => {
            if (!source.enabled) return false;
            if (id.startsWith('gfx-')) return matchingLiveSources([source],liveConfig,liveConfig.type).length>0 || Object.values(liveConfig.obsSourceLinks ?? {}).includes(source.name);
            return matchingLiveSources([source],liveConfig,liveConfig.type).length > 0;
          });
          if (active) throw new Error('OBS confirma que la fuente está visible en Program. Retírala antes de publicar.');
        }
        if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
        const patch = id.startsWith('gfx-')
          ? { draftCustomComponents: customRef.current }
          : { draftComponents: componentsRef.current };
        await SharedStation.publish(patch);
        // 10A-R3: Abort before committing publication if Emergency Clear was triggered while draft was saving!
        assertNotSuperseded();
        const result = await SharedStation.publishGraphic(id);
        if(!result.published) throw new Error('Servidor no confirmó el contenido publicado');
        assertNotSuperseded();
        if (id.startsWith('gfx-')) {
          const next = { ...publishedCustomRef.current, [id]: result.published };
          publishedCustomRef.current = next;
          setPublishedCustomComponents(next);
          StorageService.saveCustomComponents(next, false);
        } else {
          const next = { ...publishedRef.current, [id]: result.published };
          publishedRef.current = next;
          setPublishedComponents(next);
          StorageService.saveComponents(next, false);
        }
        setPublicationHistory(previous => {const next={...previous};if(result.history)next[id]=result.history;else delete next[id];return next;});
        setComponentSaveStatus('saved');
        showToast('success', 'Diseño publicado', `${id}: publicación completada sin crear revisiones.`);
      });
    } catch (err: any) {
      setComponentSaveStatus('error');
      showToast('error', 'No se publicó la gráfica', err.message);
      throw err;
    } finally { setPublicationBusy(false); }
  };

  /** Every history operation is explicit and independent from publishing. */
  const handleManageGraphicRevision = async (id:string,action:'save'|'restore-draft'|'rename'|'remove'|'pin',version?:number,label?:string) => {
    if(publicationBusy)throw new Error('Hay otra operación pendiente');
    setPublicationBusy(true);
    try {
      if(saveTimer.current){clearTimeout(saveTimer.current);saveTimer.current=null;}
      if(action==='save') await SharedStation.publish(id.startsWith('gfx-')?{draftCustomComponents:customRef.current}:{draftComponents:componentsRef.current});
      const result=await SharedStation.manageGraphicRevision(id,action,version,label);
      setPublicationHistory(previous=>{const next={...previous};if(result.history)next[id]=result.history;else delete next[id];return next;});
      if(action==='restore-draft'&&result.draft){
        const restored=result.draft;
        if(id.startsWith('gfx-')){
          const next={...customRef.current,[id]:restored};customRef.current=next;customRevision.current++;
          setCustomComponents(next);StorageService.saveDraftCustomComponents(next);
        }else{
          const next={...componentsRef.current,[id]:restored};componentsRef.current=next;componentRevision.current++;
          setComponents(next);StorageService.saveDraftComponents(next);
        }
      }
      setComponentSaveStatus('saved');
      showToast('success',action==='save'?'Versión guardada':action==='restore-draft'?'Recuperada al borrador':'Historial actualizado',
        action==='restore-draft'?'La versión publicada permanece intacta.':undefined);
    }catch(error){showToast('error','Operación del historial fallida',error instanceof Error?error.message:undefined);throw error;}
    finally{setPublicationBusy(false);}
  };

  /** Updates to OBS source associations are operational metadata, never design publication. */
  const handleUpdateCustomSourceLink = (config: EditorialComponentConfig) => {
    const id = config.instanceId;
    if (!id || !publishedCustomRef.current[id]) return;
    const next = { ...publishedCustomRef.current, [id]: {
      ...publishedCustomRef.current[id], obsSourceLinks: config.obsSourceLinks, updatedAt: new Date().toISOString(),
    }};
    publishedCustomRef.current = next;
    setPublishedCustomComponents(next);
    StorageService.saveCustomComponents(next, false);
    const draft = customRef.current[id];
    if (draft) {
      const nextDraft = { ...customRef.current, [id]: { ...draft, obsSourceLinks: config.obsSourceLinks } };
      customRef.current = nextDraft;
      setCustomComponents(nextDraft);
      StorageService.saveDraftCustomComponents(nextDraft);
    }
    void SharedStation.publish({ customComponents: next,
      ...(draft ? { draftCustomComponents: customRef.current } : {}),
    }).catch(err => showToast('error', 'No se guardó la vinculación OBS', err.message));
  };

  const handleUpdateEpisode = (updatedEpisode: EpisodeData, options?: EpisodeSaveOptions): Promise<EpisodeSaveResult> => {
    const seq = ++episodeSaveSeq.current;
    const run = episodeSaveQueue.current
      .catch(() => undefined)
      .then(async (): Promise<EpisodeSaveResult> => {
        const currentAuthoritative = activeEpisodeRef.current;
        const effectiveOptions: EpisodeSaveOptions = {
          ...options,
          baseEpisode: options?.baseEpisode ?? (currentAuthoritative.id === updatedEpisode.id ? currentAuthoritative : undefined),
        };
        const result = await StorageService.saveEpisode(updatedEpisode, effectiveOptions);
        activeEpisodeRef.current = result.episode;
        if (seq === episodeSaveSeq.current) {
          setEpisode(result.episode);
          setEpisodeSyncAlert(null);
        }
        return result;
      });
    episodeSaveQueue.current = run.catch(() => undefined);
    return run.catch((err: unknown) => {
      if (err instanceof PartialPersistenceError) {
        if (err.episode && seq === episodeSaveSeq.current) {
          activeEpisodeRef.current = err.episode;
          setEpisode(err.episode);
        }
        setEpisodeSyncAlert({
          kind: 'partial',
          title: 'Guardado parcial de episodio',
          message: err.message,
          serverEpisode: err.episode,
          pendingEpisode: updatedEpisode,
          pendingOptions: options,
        });
      } else if (err instanceof EpisodeConflictError) {
        setEpisodeSyncAlert({
          kind: 'conflict',
          title: 'Conflicto al guardar el episodio',
          message: err.message,
          serverEpisode: err.currentEpisode,
          pendingEpisode: updatedEpisode,
          pendingOptions: options,
        });
      } else {
        setEpisodeSyncAlert({
          kind: 'error',
          title: 'No se pudo guardar el episodio',
          message: err instanceof Error ? err.message : 'Error de persistencia en la estación.',
          pendingEpisode: updatedEpisode,
          pendingOptions: options,
        });
      }
      throw err;
    });
  };

  const handleActivateEpisode = (episodeId: string): Promise<EpisodeSaveResult> => {
    const seq = ++episodeSaveSeq.current;
    const run = episodeSaveQueue.current
      .catch(() => undefined)
      .then(async (): Promise<EpisodeSaveResult> => {
        const result = await StorageService.activateEpisode(episodeId);
        activeEpisodeRef.current = result.episode;
        if (seq === episodeSaveSeq.current) {
          setEpisode(result.episode);
          setEpisodeSyncAlert(null);
        }
        return result;
      });
    episodeSaveQueue.current = run.catch(() => undefined);
    return run.catch((err: unknown) => {
      if (err instanceof PartialPersistenceError) {
        if (err.episode && seq === episodeSaveSeq.current) {
          activeEpisodeRef.current = err.episode;
          setEpisode(err.episode);
        }
        setEpisodeSyncAlert({
          kind: 'partial',
          title: 'Sincronización de episodio pendiente',
          message: err.message,
          serverEpisode: err.episode,
        });
      } else if (err instanceof EpisodeConflictError) {
        setEpisodeSyncAlert({
          kind: 'conflict',
          title: 'Conflicto al activar el episodio',
          message: err.message,
          serverEpisode: err.currentEpisode,
        });
      } else {
        setEpisodeSyncAlert({
          kind: 'error',
          title: 'No se pudo activar el episodio',
          message: err instanceof Error ? err.message : 'Error al activar el episodio en la estación.',
        });
      }
      throw err;
    });
  };

  const handleRetryEpisodeSave = async () => {
    if (!episodeSyncAlert?.pendingEpisode || episodeRecoveryBusy) return;
    setEpisodeRecoveryBusy(true);
    try {
      await handleUpdateEpisode(episodeSyncAlert.pendingEpisode, episodeSyncAlert.pendingOptions);
      showToast('success', 'Episodio guardado correctamente');
    } catch (err: any) {
      showToast('error', 'No se pudo completar el reintento', err?.message || 'Error de persistencia.');
    } finally {
      setEpisodeRecoveryBusy(false);
    }
  };

  const handleReconcileEpisodeCatalog = async () => {
    if (episodeRecoveryBusy) return;
    setEpisodeRecoveryBusy(true);
    try {
      await LibraryService.reconcileEpisode();
      const fresh = await SharedStation.read().catch(() => null);
      if (fresh?.episode) {
        activeEpisodeRef.current = fresh.episode;
        setEpisode(fresh.episode);
        localStorage.setItem('stdq_obs_master_episode_v3', JSON.stringify(fresh.episode));
      }
      setEpisodeSyncAlert(null);
      showToast('success', 'Catálogo reconciliado con la estación');
    } catch (err: any) {
      showToast('error', 'No se pudo reconciliar el catálogo', err?.message || 'Comprueba el servidor local.');
    } finally {
      setEpisodeRecoveryBusy(false);
    }
  };

  const handleReloadEpisodeFromStation = async () => {
    if (episodeRecoveryBusy) return;
    setEpisodeRecoveryBusy(true);
    try {
      const fresh = await SharedStation.read();
      if (fresh?.episode) {
        activeEpisodeRef.current = fresh.episode;
        setEpisode(fresh.episode);
        localStorage.setItem('stdq_obs_master_episode_v3', JSON.stringify(fresh.episode));
      }
      setEpisodeSyncAlert(null);
      showToast('info', 'Episodio recargado desde la estación');
    } catch (err: any) {
      showToast('error', 'No se pudo recargar desde la estación', err?.message || 'Comprueba el servidor local.');
    } finally {
      setEpisodeRecoveryBusy(false);
    }
  };

  const handleRestoreSnapshot = async (snapshot: BroadcastStateSnapshot) => {
    await episodeSaveQueue.current;
    await StorageService.restoreSnapshot(snapshot);
    activeEpisodeRef.current = snapshot.episode;
    setEpisode(snapshot.episode);
    setEpisodeSyncAlert(null);
    if (snapshot.customComponents && isCustomRegistry(snapshot.customComponents)) {
      customRef.current=snapshot.customComponents;
      customRevision.current += 1;
      setCustomComponents(snapshot.customComponents);
    }
    componentsRef.current = snapshot.components;
    componentRevision.current += 1;
    setComponents(snapshot.components);
    showToast('info', 'Biblioteca recuperada como borrador', 'Usa Publicar en Content Studio para llevar las gráficas a OBS.');
    if (snapshot.countdown) {
      setCountdown(snapshot.countdown);
    }
  };

  // Every control must wait for the OBS acknowledgement before showing success.
  const handleSetProgramScene = async (sceneName: string) => {
    if (sceneBusy.current || transitionBusy.current) return false;
    if (isProtectedMode) {
      showToast('warning', 'Modo protegido activo', 'Desactívalo para cambiar directamente la escena al aire.');
      return false;
    }
    sceneBusy.current = true; setScenePending(true);
    try {
      await obsService.setProgramScene(sceneName);
      setLiveFeedback(`Program: escena «${sceneName}» confirmada por OBS.`);
      return true;
    } catch (err: any) {
      showToast('error', 'Program sin confirmar', err.message);
      setLiveFeedback(`Error al enviar escena: ${err.message}`);
      return false;
    } finally { sceneBusy.current = false; setScenePending(false); }
  };

  const handleSetPreviewScene = async (sceneName: string) => {
    if (sceneBusy.current || transitionBusy.current) return false;
    sceneBusy.current = true; setScenePending(true);
    try {
      await obsService.setPreviewScene(sceneName);
      setLiveFeedback(`Preview: «${sceneName}» preparado.`);
      return true;
    } catch (err: any) {
      showToast('error', 'Preview sin confirmar', err.message);
      setLiveFeedback(`Error de Preview: ${err.message}`);
      return false;
    } finally { sceneBusy.current = false; setScenePending(false); }
  };

  const handleExecuteTransition = async (transitionType: string = '') => {
    if (transitionBusy.current || sceneBusy.current) return;
    const name = transitionType || obsService.getStatus().currentTransitionName || '';
    if (!name) {
      showToast('error', 'No se realizó la transición', 'Selecciona una transición disponible en OBS.');
      setLiveFeedback('Transición no completada: selecciona una transición disponible en OBS.');
      return;
    }

    // Option B (10A-R4): When Modo Protegido + Modo Estudio are active, first attempt ONLY opens
    // explicit auditable confirmation bound to exact OBS session/generation/graph/Program/Preview/transition.
    // ZERO OBS writes (neither SetCurrentSceneTransition nor TriggerStudioModeTransition) before confirming!
    if (isProtectedMode) {
      const ctx = buildProtectedTransitionCtx(name);
      const prep = broadcastGuardian.prepareProtectedTransitionIntent(ctx);
      if (!prep.ok || !prep.intent) {
        setTransitionOutcomeBanner({
          intentId: 'prepare-rejected',
          outcome: 'REJECTED',
          reasonCode: prep.reasonCode,
          message: prep.message,
          transitionSwitched: false,
          triggerSent: false,
          effectiveProgramScene: null,
        });
        setLiveFeedback(prep.message);
        showToast('warning', 'Transición protegida no disponible', prep.message);
        setAuditRefreshKey((k) => k + 1);
        return;
      }
      setTransitionOutcomeBanner(null);
      setPendingTransitionIntent(prep.intent);
      setLiveFeedback(`Confirmación requerida: ¿Pasar “${prep.intent.previewScene}” a Program? (0 escrituras enviadas).`);
      return;
    }

    // Unprotected mode (isProtectedMode === false): preserve existing direct transition flow
    transitionBusy.current = true;
    setTransitionPending(true);
    try {
      await obsService.executeTransition(name);
      setLiveFeedback(`Transición «${name}» confirmada por OBS.`);
    } catch (err: any) {
      setLiveFeedback(`Transición no completada: ${err.message}`);
      showToast('error', 'No se realizó la transición', err.message);
    } finally { transitionBusy.current = false; setTransitionPending(false); }
  };

  const handleCancelProtectedTransition = (
    reasonCode = 'CANCELLED_BY_OPERATOR',
    message = 'Transición protegida cancelada por el operador (0 escrituras OBS).',
  ) => {
    const res = broadcastGuardian.cancelProtectedTransitionIntent(reasonCode, message);
    setPendingTransitionIntent(null);
    if (res) {
      setTransitionOutcomeBanner(res);
      setLiveFeedback(res.message);
      setAuditRefreshKey((k) => k + 1);
    }
  };

  const handleConfirmProtectedTransition = async (intentId: string) => {
    if (transitionBusy.current || sceneBusy.current) return;
    const active = broadcastGuardian.getActiveProtectedTransitionIntent();
    if (!active || active.intentId !== intentId) {
      setPendingTransitionIntent(null);
      return;
    }
    transitionBusy.current = true;
    setTransitionPending(true);
    setPendingTransitionIntent(null);
    try {
      const ctx = buildProtectedTransitionCtx(active.transitionName);
      const adapter = obsService.createProtectedTransitionAdapter();
      const result = await broadcastGuardian.confirmAndExecuteProtectedTransition(
        intentId,
        adapter,
        ctx,
        undefined,
        {
          getCurrentContext: () => {
            const latest = latestTransitionGuardStateRef.current;
            const liveCtx = buildProtectedTransitionCtx(active.transitionName);
            return {
              ...liveCtx,
              isProtectedMode: latest.isProtectedMode,
              productionProfile: latest.productionProfile,
              connected: latest.activeSpace === 'en-vivo' && liveCtx.connected,
            };
          },
        },
      );
      setTransitionOutcomeBanner(result);
      setLiveFeedback(result.message);
      setAuditRefreshKey((k) => k + 1);
      if (result.outcome === 'CONFIRMED') {
        showToast('success', 'Transición protegida confirmada', result.message);
      } else if (result.outcome === 'PARTIAL' || result.outcome === 'OUTCOME_UNKNOWN') {
        showToast('warning', 'Revisar estado de OBS tras transición', result.message);
      } else {
        showToast('warning', 'Transición protegida no ejecutada', result.message);
      }
    } finally {
      transitionBusy.current = false;
      setTransitionPending(false);
    }
  };

  const handleSelectedTransitionChanged = (nextTransition: string) => {
    if (!pendingTransitionIntent) return;
    if (nextTransition !== pendingTransitionIntent.transitionName) {
      const ctx = buildProtectedTransitionCtx(nextTransition);
      const check = broadcastGuardian.validateProtectedTransitionIntent(ctx);
      if (!check.valid) {
        setPendingTransitionIntent(null);
        if (check.result) {
          setTransitionOutcomeBanner(check.result);
          setLiveFeedback(check.result.message);
        }
        setAuditRefreshKey((k) => k + 1);
      }
    }
  };

  const handleToggleVirtualCam = async () => {
    if (isProtectedMode && obsStatus.virtualCamActive) {
      showToast('warning', 'Salida protegida', 'Desactiva el modo protegido para detener la cámara virtual.');
      return;
    }
    try {
      const active = await obsService.toggleVirtualCam();
      showToast('success', active ? 'Cámara virtual activada en OBS' : 'Cámara virtual detenida en OBS');
    } catch (err: any) { showToast('error', 'No se modificó la cámara virtual', err.message); }
  };

  const handleToggleStudioMode = async () => {
    if (isProtectedMode && obsStatus.studioMode) {
      showToast('warning', 'Modo protegido activo', 'Desactiva la protección antes de abandonar Modo Estudio.');
      return;
    }
    try {
      const enabled = await obsService.toggleStudioMode();
      showToast('success', enabled ? 'Modo Estudio activo' : 'Modo Estudio desactivado');
    } catch (err: any) { showToast('error', 'No se modificó Modo Estudio', err.message); }
  };

  const handleStartCountdown = (seconds: number) => {
    const updated: CountdownState = {
      ...countdown,
      durationSeconds: seconds,
      remainingSeconds: seconds,
      isRunning: true,
      isPaused: false,
      deadlineMs: Date.now() + seconds * 1000,
    };
    setCountdown(updated);
    StorageService.saveCountdown(updated);
    showToast('info', 'Cuenta Regresiva Iniciada', `${Math.round(seconds / 60)} minutos restantes.`);
  };

  const handlePauseCountdown = () => {
    const paused = countdown.isRunning && !countdown.isPaused;
    const remainingSeconds = paused && countdown.deadlineMs
      ? Math.max(0, Math.ceil((countdown.deadlineMs - Date.now()) / 1000))
      : countdown.remainingSeconds;
    const updated: CountdownState = {
      ...countdown,
      remainingSeconds,
      isRunning: !paused && remainingSeconds > 0,
      isPaused: paused,
      deadlineMs: paused ? undefined : Date.now() + remainingSeconds * 1000,
    };
    setCountdown(updated);
    StorageService.saveCountdown(updated);
  };

  const handleResetCountdown = () => {
    const updated: CountdownState = {
      ...countdown,
      remainingSeconds: countdown.durationSeconds,
      isRunning: false,
      isPaused: false,
      deadlineMs: undefined,
    };
    setCountdown(updated);
    StorageService.saveCountdown(updated);
    showToast('info', 'Cuenta Regresiva Restablecida');
  };

  return (
    <div
      className={`om05b-shell ${effectiveRailCollapsed ? 'compact-rail' : ''}`}
      data-space={activeSpace}
      data-density={effectiveDensity}
    >
      <style data-om05b-shell-v10="">{shellV10Css}</style>
      {/* Studio Pro V10 Shell Navigation (Left Rail + Top Band) */}
      <Header
        activeSpace={activeSpace}
        onNavigate={setActiveSpace}
        obsStatus={obsStatus}
        isProtectedMode={isProtectedMode}
        onToggleProtectedMode={() => setIsProtectedMode(!isProtectedMode)}
        onOpenConnectionModal={() => setIsConnectionModalOpen(true)}
        onToggleVirtualCam={handleToggleVirtualCam}
        episodeNumber={episode.number}
        episodeTitle={episode.title}
        collapsed={effectiveRailCollapsed}
        railForced={railForced}
        onCollapse={handleToggleRail}
        density={effectiveDensity}
        onToggleDensity={handleToggleDensity}
      />

      {/* Main Workspace Frame */}
      <div className="lab-workspace">
        {episodeSyncAlert && (activeSpace !== 'biblioteca' || episodeSyncAlert.kind === 'diverged') && (
          <div
            role="alert"
            className="mx-4 mt-3 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-100"
          >
            <div className="min-w-0 flex-1">
              <strong className="font-semibold text-amber-200">{episodeSyncAlert.title}: </strong>
              <span>{episodeSyncAlert.message}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {episodeSyncAlert.pendingEpisode && (
                <button
                  type="button"
                  disabled={episodeRecoveryBusy}
                  onClick={() => void handleRetryEpisodeSave()}
                  className="rounded-lg border border-amber-400/35 bg-amber-500/20 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/30 disabled:opacity-40"
                >
                  Reintentar
                </button>
              )}
              {(episodeSyncAlert.kind === 'partial' || episodeSyncAlert.kind === 'diverged') && (
                <button
                  type="button"
                  disabled={episodeRecoveryBusy}
                  onClick={() => void handleReconcileEpisodeCatalog()}
                  className="rounded-lg border border-white/15 bg-white/10 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-white/15 disabled:opacity-40"
                >
                  Reconciliar catálogo
                </button>
              )}
              <button
                type="button"
                disabled={episodeRecoveryBusy}
                onClick={() => void handleReloadEpisodeFromStation()}
                className="rounded-lg border border-white/15 bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-white/10 disabled:opacity-40"
              >
                Recargar desde estación
              </button>
              <button
                type="button"
                onClick={() => setEpisodeSyncAlert(null)}
                className="rounded-lg px-2 py-1 text-[11px] text-slate-300 hover:text-white"
              >
                Cerrar
              </button>
            </div>
          </div>
        )}
        <Suspense fallback={<div className="flex-1 flex items-center justify-center text-xs font-mono text-slate-400">Cargando espacio de producción…</div>}>
        {activeSpace === 'inicio' && (
          <MissionControlSpace
            episode={episode}
            obsStatus={obsStatus}
            obsConfig={obsConfig}
            customComponents={publishedCustomComponents}
            countdown={countdown}
            components={publishedComponents}
            productionProfile={productionProfile}
            onNavigate={setActiveSpace}
            onStartCountdown={handleStartCountdown}
            onPauseCountdown={handlePauseCountdown}
            onResetCountdown={handleResetCountdown}
            onToggleComponentVisibility={handleToggleComponentVisibility}
            onHideAllComponents={handleHideAllComponents}
            onSetProgramScene={handleSetProgramScene}
            onToggleVirtualCam={handleToggleVirtualCam}
            onUpdateObsConfig={(newCfg) => {
              setObsConfig((prev) => ({ ...prev, ...newCfg }));
              obsService.updateConfig(newCfg);
            }}
            onConnectObs={async (overrideConfig) => {
              if (overrideConfig) {
                setObsConfig((prev) => ({ ...prev, ...overrideConfig }));
              }
              return await obsService.connect(overrideConfig);
            }}
            onDisconnectObs={() => {
              obsService.disconnect();
              showToast('info', 'Desconectado de OBS Studio');
            }}
            onShowToast={showToast}
          />
        )}

        {activeSpace === 'preparacion' && (
          <PreflightRundownSpace
            episode={episode}
            components={components}
            customComponents={customComponents}
            obsStatus={obsStatus}
            productionProfile={productionProfile}
            onUpdateEpisode={handleUpdateEpisode}
            onUpdateComponent={handleUpdateComponent}
            onSetPreviewScene={handleSetPreviewScene}
            onSetProgramScene={handleSetProgramScene}
          />
        )}

        {activeSpace === 'en-vivo' && (
          <BroadcastControlSpace
            episode={episode}
            obsStatus={obsStatus}
            countdown={countdown}
            components={publishedComponents}
            customComponents={publishedCustomComponents}
            onCreateCustomSource={handleCreateCustomSource}
            onUpdateCustomSourceLink={handleUpdateCustomSourceLink}
            isProtectedMode={isProtectedMode}
            productionProfile={productionProfile}
            onChangeProductionProfile={handleChangeProductionProfile}
            emergencyClearReport={lastEmergencyClearReport}
            emergencyClearBusy={emergencyClearBusy}
            onDismissEmergencyClearReport={() => setLastEmergencyClearReport(null)}
            pendingTransitionIntent={pendingTransitionIntent}
            transitionOutcomeBanner={transitionOutcomeBanner}
            onConfirmProtectedTransition={handleConfirmProtectedTransition}
            onCancelProtectedTransition={handleCancelProtectedTransition}
            onDismissTransitionOutcomeBanner={() => setTransitionOutcomeBanner(null)}
            onSelectedTransitionChanged={handleSelectedTransitionChanged}
            auditRefreshKey={auditRefreshKey}
            pendingComponents={livePending}
            transitionPending={transitionPending}
            scenePending={scenePending}
            liveFeedback={liveFeedback}
            onSetPreviewScene={handleSetPreviewScene}
            onSetProgramScene={handleSetProgramScene}
            onExecuteTransition={handleExecuteTransition}
            onToggleComponentVisibility={handleToggleComponentVisibility}
            onReplayGraphic={handleReplayGraphic}
            onEditGraphic={id=>{setStudioFocusGraphic(id);setActiveSpace('content-studio');}}
            onHideAllComponents={handleHideAllComponents}
            onStartCountdown={handleStartCountdown}
            onPauseCountdown={handlePauseCountdown}
            onResetCountdown={handleResetCountdown}
            onToggleVirtualCam={handleToggleVirtualCam}
            onToggleStudioMode={handleToggleStudioMode}
          />
        )}

        {activeSpace === 'content-studio' && (
          <ContentStudioSpace
            countdown={countdown}
            components={components}
            customComponents={customComponents}
            onCreateCustom={handleCreateCustomComponent}
            onRemoveCustom={handleRemoveCustomComponent}
            onUpdateComponent={handleUpdateComponent}
            saveStatus={componentSaveStatus}
            onRetrySave={() => {
              const revision = componentRevision.current;
              setComponentSaveStatus('saving');
              void SharedStation.publish({draftComponents: componentsRef.current,draftCustomComponents:customRef.current})
                .then(() => { if (revision === componentRevision.current) setComponentSaveStatus('saved'); })
                .catch(err=>{setComponentSaveStatus('error');showToast('error','No se pudo guardar borrador',err.message);});
            }}
            publishedComponents={publishedComponents}
            publishedCustomComponents={publishedCustomComponents}
            publicationHistory={publicationHistory}
            publicationBusy={publicationBusy}
            onPublishGraphic={handlePublishGraphic}
            onManageRevision={handleManageGraphicRevision}
            focusGraphicId={studioFocusGraphic}
            onToggleVisibility={handleToggleComponentVisibility}
            onSendToOBS={handleToggleComponentVisibility}
          />
        )}

        {activeSpace === 'biblioteca' && (
          <AssetLibrarySpace
            episode={episode}
            components={components}
            customComponents={customComponents}
            countdown={countdown}
            onUpdateEpisode={handleUpdateEpisode}
            onActivateEpisode={handleActivateEpisode}
            onUpdateComponent={handleUpdateComponent}
            onRestoreSnapshot={handleRestoreSnapshot}
            onShowToast={showToast}
          />
        )}
        </Suspense>
      </div>

      {/* Connection & Setup Modal */}
      <ConnectionModal
        isOpen={isConnectionModalOpen}
        onClose={() => setIsConnectionModalOpen(false)}
        status={obsStatus}
        config={obsConfig}
        onConnect={async (newConfig) => {
          setObsConfig(newConfig);
          const connected = await obsService.connect(newConfig);
          showToast(connected ? 'success' : 'error', connected ? 'OBS autenticado correctamente' : 'OBS no confirmó la conexión');
        }}
      />

      {/* Floating System Toasts */}
      <NotificationToast toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
