import libraryStyle from './libraryV10.css?inline';
import { assetPage, exploreAssets, type ResourceFilter, type ResourceStatus, type ResourceSort } from "../../utils/libraryExplorer";
import React, { useEffect, useRef, useState } from 'react';
import {
  Archive, ArrowDownToLine, Check, CheckCircle2, ChevronRight, CircleAlert,
  Clapperboard, Copy, Download, FileImage, FolderOpen,
  HardDrive, ImagePlus, LayoutGrid, List, LoaderCircle, Pencil,
  Plus, RefreshCw, RotateCcw, Save, Search, Settings2, ShieldCheck,
  Trash2, Upload, X,
} from 'lucide-react';
import type {
  BroadcastStateSnapshot, ComponentType, CountdownState, EditorialComponentConfig,
  EpisodeData, LibraryCatalog, LibrarySettings, MediaAsset, CustomComponentRegistry,
} from '../../types';
import { INITIAL_COMPONENTS } from '../../constants/initialData';
import { LibraryService } from '../../services/libraryService';
import {
  EpisodeConflictError,
  EpisodeNotFoundError,
  PartialPersistenceError,
  SharedStation,
  type EpisodeSaveOptions,
  type EpisodeSaveResult,
} from '../../services/sharedStation';
import { StorageService } from '../../services/storage';
import {
  diffEpisodeFields,
  emptyLibrary,
  isEpisode,
  isLibrary,
  makeEpisode,
  nextEpisodeNumber,
  restoreSizeError,
  upsertEpisode,
} from '../../utils/libraryCatalog';
import {isCustomRegistry} from '../../utils/componentRegistry';

interface Props {
  episode: EpisodeData;
  components: Record<ComponentType, EditorialComponentConfig>;
  customComponents:CustomComponentRegistry;
  countdown: CountdownState;
  onUpdateEpisode: (episode: EpisodeData, options?: EpisodeSaveOptions) => Promise<EpisodeSaveResult | void>;
  onActivateEpisode?: (episodeId: string) => Promise<EpisodeSaveResult | void>;
  onUpdateComponent: (component: EditorialComponentConfig) => void;
  onRestoreSnapshot: (snapshot: BroadcastStateSnapshot) => Promise<void>;
  onShowToast: (type: 'success'|'warning'|'error'|'info', title: string, message?: string) => void;
}

function LibraryDialog({label, close, children}: {label: string; close: () => void; children: React.ReactNode}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    const previous = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return <dialog className="lib-modal" ref={dialog} aria-label={label} onCancel={close}>{children}</dialog>;
}

function Segmented<T extends string>({label,value,options,onChange,disabled=false}:{disabled?:boolean;label:string;value:T;options:readonly {value:T;label:string;count?:number;icon?:React.ReactNode}[];onChange:(v:T)=>void}){
 return <div className="v4-segment" role="group" aria-label={label}>{options.map(opt=><button type="button" key={opt.value} disabled={disabled} aria-pressed={opt.value===value} onClick={()=>onChange(opt.value)}>{opt.icon}<span>{opt.label}</span>{opt.count!==undefined&&<small>{opt.count}</small>}</button>)}</div>
}
function LabMetricCard({label,icon,children,detail,emphasis=false,compact=false,tone='neutral'}:{
 label:string;icon:React.ReactNode;children:React.ReactNode;detail?:React.ReactNode;emphasis?:boolean;compact?:boolean;tone?:"neutral"|"warning";
}){
 return <div className={'lab-metric-card '+(compact?'is-compact ':'')+(emphasis?'is-emphasis':'')} data-tone={tone}>
  <div className="lab-metric-head"><span>{label}</span><span className="lab-metric-icon" aria-hidden="true">{icon}</span></div>
  <div className="lab-metric-body"><div className="lab-metric-value">{children}</div>{detail!=null&&<div className="lab-metric-detail">{detail}</div>}</div>
 </div>

}
const panel = 'lib-panel rounded-2xl border border-white/10 bg-white/[0.035]';
const field = 'lib-field w-full min-w-0 rounded-xl border border-white/10 bg-black/25 px-3 py-2.5 text-sm text-white outline-none focus:border-[#347CF5]/70';
const subtleButton = 'lib-subtleButton inline-flex items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/[0.055] px-3 py-2 text-xs font-semibold text-slate-200 transition-colors hover:bg-white/[0.11] disabled:opacity-40';
const primaryButton = 'lib-primaryButton inline-flex items-center justify-center gap-2 rounded-xl bg-[#347CF5] px-4 py-2 text-xs font-bold text-white transition-colors hover:bg-[#448CFF] disabled:opacity-40';
const textButton = 'lib-textButton inline-flex items-center gap-1.5 text-xs font-semibold text-slate-300 hover:text-white';
const formatSize = (bytes?: number) => bytes === undefined ? '—' : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`;
const dateLabel = (date: string) => { const n = new Date(date); return Number.isNaN(n.valueOf()) ? date : n.toLocaleDateString('es-CL'); };

function checkBackup(snapshot: BroadcastStateSnapshot) {
  const { components, episode, customComponents, countdown, library } = snapshot;
  const record = (v: unknown) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!record(components) || Object.keys(components).some(key => !Object.hasOwn(INITIAL_COMPONENTS, key))) {
    throw new Error('El respaldo contiene plantillas desconocidas.');
  }
  for (const id of Object.keys(INITIAL_COMPONENTS) as ComponentType[]) {
    const g = components?.[id];
    if (!g || g.id !== id || g.type !== id || !record(g.content) || !record(g.geometry) ||
        !record(g.font) || !record(g.animation) || typeof g.visibleInOBS !== 'boolean') {
      throw new Error('Plantilla incompleta o inválida: ' + id);
    }
  }
  if (!Number.isFinite(countdown?.remainingSeconds) || typeof countdown?.isRunning !== 'boolean') {
    throw new Error('El temporizador del respaldo no es válido.');
  }
  const error = restoreSizeError({ episode, draftComponents: components, draftCustomComponents: customComponents, countdown }, library);
  if (error) throw new Error(error);
}

function downloadJSON(name: string, obj: unknown) {
  const blob = new Blob([JSON.stringify(obj)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = name; document.body.append(link); link.click(); link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export const AssetLibrarySpace: React.FC<Props> = ({
  episode, components, customComponents, countdown, onUpdateEpisode, onActivateEpisode, onUpdateComponent, onRestoreSnapshot, onShowToast,
}) => {
  const [library, setLibrary] = useState<LibraryCatalog>(emptyLibrary);
  const [tab, setTab] = useState<'episodes'|'assets'|'backups'>('episodes');
  const [isLoading, setIsLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [search, updateSearch] = useState('');
  const [requestedPage, setPage] = useState(1);
  function setSearch(value: string) {
    updateSearch(value);
    setPage(1);
  }
  const [typeFilter, setTypeFilter] = useState<ResourceFilter>('all');
  const [resourceStatus,setResourceStatus]=useState<ResourceStatus>('all');
  const [resourceSort,setResourceSort]=useState<ResourceSort>('recent');
  const [selectedAssetId,setSelectedAssetId]=useState<string>('');
  const linkedIds=episode.assetIds||[];
  const linked = new Set(linkedIds);

  const [selectedId, setSelectedId] = useState<string>('');
  const [draft, setDraft] = useState<EpisodeData | null>(null);
  const draftBaseRef = useRef<EpisodeData | null>(null);
  const draftDirtyRef = useRef(false);
  const lastSelectedIdRef = useRef<string>('');
  const [episodeError, setEpisodeError] = useState<{
    kind: 'error' | 'partial' | 'conflict';
    message: string;
    serverEpisode?: EpisodeData;
    retry?: { action: 'save' } | { action: 'activate'; id: string };
  } | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newSubtitle, setNewSubtitle] = useState('');
  const [assetEditor, setAssetEditor] = useState<MediaAsset | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [backups, setBackups] = useState(() => StorageService.getBackups());
  const fileRef = useRef<HTMLInputElement>(null);
  const importRef = useRef<HTMLInputElement>(null);
  const isMounted = useRef(true);

  const resetDraftFrom = (source: EpisodeData) => {
    draftBaseRef.current = structuredClone(source);
    draftDirtyRef.current = false;
    setDraft(structuredClone(source));
  };

  const editDraft = (next: EpisodeData) => {
    draftDirtyRef.current = true;
    setDraft(next);
  };

  useEffect(() => {
    isMounted.current = true;
    void (async () => {
      try {
        let result = await LibraryService.read();
        // Migration from the one-episode app: do not overwrite any previously saved episode.
        if (!result.episodes.some(e => e.id === episode.id)) result = await LibraryService.saveEpisode(episode);
        if (!isMounted.current) return;
        setLibrary(result); setTab(result.settings.startTab); setSelectedId(episode.id);
      } catch (err: any) {
        onShowToast('error', 'Biblioteca no disponible', `${err.message}. Inicia Windows mediante Vite para usar el catálogo local.`);
      } finally { if (isMounted.current) setIsLoading(false); }
    })();
    return () => { isMounted.current = false; };
  }, []);

  // Active episode always reads its authoritative state from `episode` (station.json),
  // never from a potentially stale library.episodes entry; dirty unsaved drafts are preserved.
  useEffect(() => {
    if (!selectedId) return;
    const source = selectedId === episode.id
      ? episode
      : library.episodes.find(e => e.id === selectedId);
    if (!source) return;
    const selectionChanged = lastSelectedIdRef.current !== selectedId;
    if (selectionChanged) {
      lastSelectedIdRef.current = selectedId;
      setEpisodeError(null);
      resetDraftFrom(source);
    } else if (!draftDirtyRef.current) {
      resetDraftFrom(source);
    }
  }, [selectedId, episode, library.episodes]);

  async function act<T>(action: () => Promise<T>, success: string, apply?: (result: T) => void): Promise<T | undefined> {
    if (busy) return;
    setBusy(true);
    try {
      const value = await action();
      if (isMounted.current) { apply?.(value); onShowToast('success', success); }
      return value;
    } catch (err: any) {
      onShowToast('error', 'Operación no completada', err.message || 'Comprueba el servidor local.');
    } finally { if (isMounted.current) setBusy(false); }
  }

  function confirmDestructive(message: string): boolean {
    return !library.settings.confirmDeletion || window.confirm(message);
  }

  function selectTab(next: typeof tab) { setTab(next); setSearch(''); }

  async function createEpisode(clone = false) {
    if (busy) return;
    const origin = clone ? (draft || episode) : episode;
    const title = clone ? `${origin.title} — copia` : newTitle.trim();
    if (!title) { onShowToast('warning', 'Introduce un título para el episodio'); return; }
    const next = makeEpisode(origin, nextEpisodeNumber(library.episodes, episode.number), title, clone);
    if (!clone) next.subtitle = newSubtitle.trim();
    const syncedLibrary: LibraryCatalog = { ...library, episodes: upsertEpisode(library.episodes, episode) };
    if (library.settings.backupBeforeSwitch) {
      try {
        StorageService.createBackup(episode, components, countdown, syncedLibrary, customComponents);
      } catch (err: any) {
        onShowToast('warning', 'No se pudo respaldar el episodio anterior', err.message);
      }
    }
    setBusy(true);
    setEpisodeError(null);
    try {
      const res = await onUpdateEpisode(next);
      if (!isMounted.current) return;
      const savedEpisode = res?.episode ?? next;
      if (res?.library) {
        setLibrary(res.library);
      } else {
        setLibrary(prev => ({ ...prev, episodes: upsertEpisode(prev.episodes, savedEpisode) }));
      }
      lastSelectedIdRef.current = savedEpisode.id;
      setSelectedId(savedEpisode.id);
      resetDraftFrom(savedEpisode);
      setNewTitle('');
      setNewSubtitle('');
      setBackups(StorageService.getBackups());
      onShowToast('success', clone ? 'Episodio duplicado' : 'Episodio creado');
    } catch (err: any) {
      if (!isMounted.current) return;
      onShowToast('error', 'Operación no completada', err?.message || 'No se pudo crear el episodio.');
    } finally {
      if (isMounted.current) setBusy(false);
    }
  }

  async function activateEpisode(record: EpisodeData) {
    if (busy || record.id === episode.id) return;
    const syncedLibrary: LibraryCatalog = { ...library, episodes: upsertEpisode(library.episodes, episode) };
    // Current episode is saved by App whenever preparation or its details change.
    if (library.settings.backupBeforeSwitch) {
      try { StorageService.createBackup(episode, components, countdown, syncedLibrary, customComponents); setBackups(StorageService.getBackups()); }
      catch (err: any) { onShowToast('error', 'No se pudo crear el respaldo de seguridad', err.message); return; }
    }
    setBusy(true);
    setEpisodeError(null);
    try {
      const res = onActivateEpisode
        ? await onActivateEpisode(record.id)
        : await StorageService.activateEpisode(record.id);
      if (!isMounted.current) return;
      const activeEp = res?.episode ?? record;
      if (res?.library) {
        setLibrary(res.library);
      } else {
        setLibrary(prev => ({ ...prev, episodes: upsertEpisode(prev.episodes, activeEp) }));
      }
      lastSelectedIdRef.current = activeEp.id;
      setSelectedId(activeEp.id);
      resetDraftFrom(activeEp);
      onShowToast('success', `Episodio activo: ${activeEp.title}`, 'Su escaleta y textos editoriales están cargados.');
    } catch (err: any) {
      if (!isMounted.current) return;
      const message = err?.message || 'No se pudo activar el episodio.';
      if (err instanceof EpisodeNotFoundError) {
        const refreshed = await LibraryService.read().catch(() => null);
        if (!isMounted.current) return;
        // Never offer to save a deleted activation target, even if refreshing failed.
        setLibrary(prev => refreshed ?? { ...prev, episodes: prev.episodes.filter(e => e.id !== record.id) });
        lastSelectedIdRef.current = episode.id;
        setSelectedId(episode.id);
        resetDraftFrom(episode);
        setEpisodeError({ kind: 'error', message });
        onShowToast('error', 'No se pudo activar el episodio', message);
      } else if (err instanceof PartialPersistenceError) {
        setEpisodeError({ kind: 'partial', message, serverEpisode: err.episode });
        onShowToast('error', 'No se pudo activar el episodio', message);
      } else if (err instanceof EpisodeConflictError) {
        setEpisodeError({ kind: 'conflict', message, serverEpisode: err.currentEpisode });
        onShowToast('error', 'Conflicto al activar el episodio', message);
      } else {
        setEpisodeError({ kind: 'error', message, retry: { action: 'activate', id: record.id } });
        onShowToast('error', 'No se pudo activar el episodio', message);
      }
    } finally {
      if (isMounted.current) setBusy(false);
    }
  }

  async function saveDraft() {
    if (!draft || busy) return;
    if (!draft.title.trim()) { onShowToast('warning', 'El título no puede estar vacío'); return; }
    const updated: EpisodeData = { ...draft, title: draft.title.trim() };
    const base = draftBaseRef.current ?? (updated.id === episode.id ? episode : library.episodes.find(e => e.id === updated.id));
    const changedFields = base ? diffEpisodeFields(base, updated) : undefined;
    setBusy(true);
    setEpisodeError(null);
    try {
      if (updated.id === episode.id) {
        const res = await onUpdateEpisode(updated, { baseEpisode: base, changedFields });
        if (!isMounted.current) return;
        const savedEpisode = res?.episode ?? updated;
        if (res?.library) {
          setLibrary(res.library);
        } else {
          setLibrary(prev => ({ ...prev, episodes: upsertEpisode(prev.episodes, savedEpisode) }));
        }
        resetDraftFrom(savedEpisode);
        onShowToast('success', 'Datos del episodio guardados');
      } else {
        const nextLib = await LibraryService.saveEpisode(updated, { baseEpisode: base, changedFields });
        if (!isMounted.current) return;
        setLibrary(nextLib);
        const saved = nextLib.episodes.find(e => e.id === updated.id) ?? updated;
        resetDraftFrom(saved);
        onShowToast('success', 'Datos del episodio guardados');
      }
    } catch (err: any) {
      if (!isMounted.current) return;
      const message = err?.message || 'Comprueba el servidor local.';
      if (err instanceof PartialPersistenceError) {
        setEpisodeError({ kind: 'partial', message, serverEpisode: err.episode });
        onShowToast('error', 'No se pudo guardar completamente', message);
      } else if (err instanceof EpisodeConflictError) {
        setEpisodeError({ kind: 'conflict', message, serverEpisode: err.currentEpisode, retry: { action: 'save' } });
        onShowToast('error', 'Conflicto al guardar el episodio', message);
      } else {
        setEpisodeError({ kind: 'error', message, retry: { action: 'save' } });
        onShowToast('error', 'Operación no completada', message);
      }
    } finally {
      if (isMounted.current) setBusy(false);
    }
  }

  async function reconcileCatalogFromStation() {
    if (busy) return;
    setBusy(true);
    try {
      const nextLib = await LibraryService.reconcileEpisode();
      if (!isMounted.current) return;
      setLibrary(nextLib);
      setEpisodeError(null);
      if (selectedId === episode.id) {
        const fresh = await SharedStation.read().catch(() => null);
        if (fresh?.episode && isMounted.current) resetDraftFrom(fresh.episode);
      }
      onShowToast('success', 'Catálogo reconciliado con la estación');
    } catch (err: any) {
      if (!isMounted.current) return;
      onShowToast('error', 'No se pudo reconciliar el catálogo', err?.message || 'Comprueba el servidor local.');
    } finally {
      if (isMounted.current) setBusy(false);
    }
  }

  async function reloadSelectedEpisode() {
    if (busy) return;
    setBusy(true);
    try {
      const [freshStation, freshLib] = await Promise.all([
        SharedStation.read().catch(() => null),
        LibraryService.read(),
      ]);
      if (!isMounted.current) return;
      setLibrary(freshLib);
      const latest = selectedId === episode.id
        ? (freshStation?.episode ?? episode)
        : (freshLib.episodes.find(e => e.id === selectedId) ?? draft);
      if (latest) resetDraftFrom(latest);
      setEpisodeError(null);
      onShowToast('info', 'Versión actual recargada');
    } catch (err: any) {
      if (!isMounted.current) return;
      onShowToast('error', 'No se pudo recargar el episodio', err?.message || 'Comprueba el servidor local.');
    } finally {
      if (isMounted.current) setBusy(false);
    }
  }

  async function removeEpisode(record: EpisodeData) {
    if (record.id === episode.id) { onShowToast('warning', 'No puedes eliminar el episodio activo', 'Activa otro primero.'); return; }
    if (!confirmDestructive(`¿Eliminar definitivamente el episodio «${record.title}» del catálogo?`)) return;
    const result = await act(() => LibraryService.deleteEpisode(record.id), 'Episodio eliminado', setLibrary);
    if (result) setSelectedId(episode.id);
  }

  async function updateSettings(settings: LibrarySettings) {
    await act(() => LibraryService.saveSettings(settings), 'Preferencias guardadas', setLibrary);
  }

  async function uploadFiles(files: FileList | null) {
    if (!files || !files.length) return;
    setBusy(true);
    let completed = 0;
    try {
      for (const file of Array.from(files)) {
        if (file.size > 150 * 1024 * 1024) throw new Error(`${file.name}: máximo 150 MB por archivo`);
        const result = await LibraryService.upload(file);
        setLibrary(result.library);
        setSearch('');
        setResourceSort('recent');
        setTypeFilter('all');
        setResourceStatus('all');
        setSelectedAssetId(result.asset.id);
        completed++;
      }
      onShowToast('success', `${completed} recurso(s) incorporados`, 'Guardados en .stdq-runtime/media.');
    } catch (err: any) { onShowToast('error', 'Error al importar recurso', `${err.message}. Se guardaron ${completed} archivos.`); }
    finally { if (isMounted.current) { setBusy(false); if (fileRef.current) fileRef.current.value = ''; } }
  }

  async function saveAssetEditor() {
    if (!assetEditor) return;
    if (!assetEditor.name.trim()) return onShowToast('warning', 'El recurso necesita un nombre');
    const updated = { ...assetEditor, name: assetEditor.name.trim() };
    const result = await act(() => LibraryService.saveAsset(updated), 'Recurso actualizado', setLibrary);
    if (result) setAssetEditor(null);
  }

  async function removeAsset(asset: MediaAsset) {
    if (components['logo-bug'].branding?.assetUrl === asset.url || Object.values(customComponents).some(g=>g.branding?.assetUrl===asset.url || g.glyph?.assetUrl===asset.url || g.layers?.some(l=>l.assetUrl===asset.url))) {
      onShowToast('warning', 'Este recurso es el logo del programa', 'Cambia primero la mosca para no dejar una imagen faltante en OBS.');
      return;
    }
    if (!confirmDestructive(`¿Eliminar «${asset.name}» de Biblioteca? Los archivos importados también se eliminarán del disco.`)) return;
    await act(() => LibraryService.deleteAsset(asset.id), 'Recurso eliminado', setLibrary);
  }

  async function toggleEpisodeAsset(asset: MediaAsset) {
    const ids = episode.assetIds || [];
    const updated = { ...episode, assetIds: ids.includes(asset.id) ? ids.filter(id => id !== asset.id) : [...ids, asset.id] };
    await act(
      () => onUpdateEpisode(updated, { baseEpisode: episode, changedFields: ['assetIds'] }),
      'Asignaciones del capítulo actualizadas',
      res => {
        if (res?.library) setLibrary(res.library);
        else setLibrary(prev => ({ ...prev, episodes: upsertEpisode(prev.episodes, res?.episode ?? updated) }));
      },
    );
  }

  function useAsLogo(asset: MediaAsset) {
    if (asset.type !== 'image' || asset.isMissing) return;
    const cfg = components['logo-bug'];
    onUpdateComponent({ ...cfg, branding: { ...(cfg.branding || { visible:true, width:120, x:18, y:5, rotation:0, opacity:1 }), assetUrl: asset.url }, updatedAt: new Date().toISOString() });
    onShowToast('info', 'Imagen aplicada al borrador de la mosca', 'Publica desde Content Studio para actualizar OBS.');
  }

  function exportStation() {
    const syncedLibrary: LibraryCatalog = { ...library, episodes: upsertEpisode(library.episodes, episode) };
    const snapshot = { version: 3, timestamp: new Date().toISOString(), episode, components, customComponents, countdown, library: syncedLibrary };
    try { checkBackup(snapshot); }
    catch (err: any) { onShowToast('error', 'No se pudo exportar', err.message); return; }
    downloadJSON(`STDQ_estacion_biblioteca_${snapshot.timestamp.slice(0,10)}.json`, snapshot);
    onShowToast('info', 'Descarga de respaldo iniciada', 'Incluye catálogo y diseños; no incluye los archivos multimedia físicos.');
  }

  async function importFile(file?: File) {
    if (!file) return;
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('JSON demasiado grande (máx. 10 MiB).');
      const parsed = JSON.parse(await file.text());
      if (!isEpisode(parsed.episode) || !parsed.components || typeof parsed.components !== 'object' || !parsed.countdown || typeof parsed.countdown.remainingSeconds !== 'number') throw new Error('El archivo no es un respaldo de estación válido.');
      if (parsed.library !== undefined && !isLibrary(parsed.library)) throw new Error('El catálogo incluido no es válido.');
      if (parsed.customComponents !== undefined && !isCustomRegistry(parsed.customComponents)) throw new Error('El registro de gráficas personalizadas no es válido.');
      checkBackup(parsed);
      if (!window.confirm('¿Restaurar la estación y reemplazar la configuración actual? Se creará primero un respaldo local.')) return;
      const snapshot: BroadcastStateSnapshot = { timestamp: parsed.timestamp || new Date().toISOString(), episode: parsed.episode,
        components: parsed.components, customComponents:parsed.customComponents, countdown: parsed.countdown, library: parsed.library };
      await applyBackup(snapshot);
    } catch (err: any) { onShowToast('error', 'No se pudo importar', err.message); }
    finally { if (importRef.current) importRef.current.value = ''; }
  }

  async function restoreBackup(snapshot: BroadcastStateSnapshot) {
    if (!window.confirm(`¿Restaurar la estación guardada el ${new Date(snapshot.timestamp).toLocaleString('es-CL')}?`)) return;
    await applyBackup(snapshot);
  }

  const restoring = useRef(false);
  async function applyBackup(snapshot: BroadcastStateSnapshot) {
    if (busy || restoring.current) return;
    restoring.current = true;
    try {
      await act(async () => {
        checkBackup(snapshot);
        const syncedLibrary: LibraryCatalog = { ...library, episodes: upsertEpisode(library.episodes, episode) };
        StorageService.createBackup(episode, components, countdown, syncedLibrary, customComponents);
        setBackups(StorageService.getBackups());
        await onRestoreSnapshot(snapshot);
        const restored = await LibraryService.read();
        if (!restored.episodes.some(item => item.id === snapshot.episode.id)) {
          throw new Error('El catálogo no confirmó el episodio restaurado.');
        }
        return restored;
      }, 'Estación restaurada', restored => {
        setLibrary(restored);
        lastSelectedIdRef.current = snapshot.episode.id;
        setSelectedId(snapshot.episode.id);
        resetDraftFrom(snapshot.episode);
      });
    } finally { restoring.current = false; }
  }

  function createBackup() {
    const syncedLibrary: LibraryCatalog = { ...library, episodes: upsertEpisode(library.episodes, episode) };
    try { StorageService.createBackup(episode, components, countdown, syncedLibrary, customComponents); setBackups(StorageService.getBackups()); onShowToast('success', 'Punto de restauración creado', 'El catálogo y los ajustes quedaron guardados en este navegador.'); }
    catch (err: any) { onShowToast('error', 'No se pudo crear el respaldo', err.message); }
  }

  const authoritativeEpisodes = upsertEpisode(library.episodes, episode);
  const filteredEpisodes = authoritativeEpisodes.filter(e => `${e.title} ${e.subtitle} ${e.number} ${(e.tags || []).join(' ')}`.toLowerCase().includes(search.toLowerCase()));
  const filteredAssets=exploreAssets(library.assets,search,typeFilter,resourceStatus,resourceSort,linkedIds);
  const { page, pages, items } = assetPage(filteredAssets, requestedPage);
  const selectedAsset=items.find(a=>a.id===selectedAssetId)??items[0];
  function navigatePage(next: number) {
    setPage(next);
    setSelectedAssetId('');
  }
  const resourceTypes: {value:ResourceFilter;label:string}[]=[{value:'all',label:'Todos'},{value:'image',label:'Imágenes'},{value:'video',label:'Videos'},{value:'audio',label:'Audio'},{value:'svg',label:'Vectores'}];
  const typeLabel:Record<MediaAsset['type'],string>={image:'Imagen',video:'Video',audio:'Audio',svg:'Vector'};
  const previewAsset=(asset:MediaAsset,detail=false)=>asset.isMissing?<div className="v9-resource-placeholder"><CircleAlert size={detail?28:22}/><span>Archivo no encontrado</span></div>:(asset.type==='image'||asset.type==='svg')?<img src={detail?asset.url:(asset.url)} alt={asset.name} className="h-full w-full object-contain"/>:asset.type==='video'?(detail?<video src={asset.url} controls preload="metadata" className="h-full w-full object-contain"/>:<div className="v9-resource-placeholder"><Clapperboard size={32}/><span>Video</span></div>):detail?<div className="v9-resource-placeholder"><FileImage size={28}/><audio src={asset.url} controls preload="none" className="w-full max-w-[260px]"/></div>:<div className="v9-resource-placeholder"><FileImage size={28}/><span>Audio</span></div>;

  const missingAssets = library.assets.filter(a => a.isMissing).length;

  return (
    <div className="om09d flex-1 min-w-0 overflow-y-auto">
      <style>{libraryStyle}</style>
      <div className="lib-body">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-extrabold tracking-tight text-white lg:text-3xl">Biblioteca</h1>
            <p className="mt-1 text-xs text-slate-400">Episodios, medios y respaldos del estudio.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button className={subtleButton} onClick={async () => { setIsLoading(true); try { setLibrary(await LibraryService.read()); onShowToast('info', 'Biblioteca actualizada'); } catch (e:any) { onShowToast('error','No se pudo actualizar',e.message); } finally { setIsLoading(false); } }}><RefreshCw size={14}/> Actualizar</button>
            <button className={subtleButton} onClick={() => setShowSettings(true)}><Settings2 size={14}/> Preferencias</button>
          </div>
        </div>

        {tab!=='assets'&&<div className="v7-metric-grid">
          <LabMetricCard emphasis label="Episodios archivados" icon={<Clapperboard size={18}/>}>{library.episodes.length}</LabMetricCard>
          <LabMetricCard label="Recursos multimedia" icon={<HardDrive size={18}/>}>{library.assets.length}</LabMetricCard>
          <LabMetricCard label="Recursos no encontrados" icon={<CircleAlert size={18}/>} tone={missingAssets?'warning':'neutral'}>{missingAssets}</LabMetricCard>
          <LabMetricCard label="Puntos de restauración" icon={<ShieldCheck size={18}/>}>{backups.length}</LabMetricCard>
        </div>}

        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-3">
          <Segmented label="Apartados de biblioteca" value={tab} options={[{value:'episodes',label:'Episodios'},{value:'assets',label:'Recursos'},{value:'backups',label:'Respaldos'}]} onChange={key=>void selectTab(key)}/>
          {tab !== 'backups' && <div className="flex w-full items-center gap-2 rounded-xl border border-white/10 bg-white/[0.035] px-3 sm:w-72"><Search size={14} className="text-slate-400"/><input aria-label="Buscar en Biblioteca" placeholder="Buscar por nombre, etiqueta o número…" className="w-full bg-transparent py-2.5 text-xs text-white outline-none placeholder:text-slate-500" value={search} onChange={e => setSearch(e.target.value)}/>{search && <button onClick={()=>setSearch('')} title="Limpiar búsqueda"><X size={13}/></button>}</div>}
        </div>

        {isLoading && <div className={`${panel} flex items-center gap-3 p-6 text-sm text-slate-300`}><LoaderCircle className="animate-spin" size={17}/> Cargando biblioteca local…</div>}

        {!isLoading && tab === 'episodes' && <div className="lib-episodes grid grid-cols-1 items-start gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(330px,0.85fr)]">
          <section className={`${panel} overflow-hidden`}>
            <div className="flex items-center justify-between gap-2 border-b border-white/10 p-4"><div><h2 className="text-sm font-bold text-white">Catálogo de episodios</h2><p className="mt-0.5 text-[11px] text-slate-400">Selecciona un episodio para editar o activarlo.</p></div><span className="text-[10px] text-slate-500">{filteredEpisodes.length} resultados</span></div>
            <div className="max-h-[620px] divide-y divide-white/5 overflow-y-auto">
              {filteredEpisodes.length === 0 && <div className="p-10 text-center text-xs text-slate-400">Aún no hay capítulos que coincidan con tu búsqueda.</div>}
              {filteredEpisodes.map(ep => <button key={ep.id} aria-pressed={selectedId===ep.id} onClick={() => setSelectedId(ep.id)} className={`flex w-full items-center gap-3 p-4 text-left transition-colors hover:bg-white/[0.055] ${selectedId === ep.id ? 'bg-[#347CF5]/[0.08]' : ''}`}>
                <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl font-black ${ep.id === episode.id ? 'bg-[#347CF5] text-white' : 'bg-white/10 text-slate-300'}`}>{ep.number}</div>
                <div className="min-w-0 flex-1"><div className="truncate text-sm font-bold text-white">{ep.title}</div><div className="truncate text-[11px] text-slate-400">{ep.subtitle || 'Sin subtítulo'} · T{ep.season} · {dateLabel(ep.date)}</div></div>
                {ep.id === episode.id && <span className="rounded-md bg-emerald-500/10 px-2 py-1 text-[10px] font-bold text-emerald-400">ACTIVO</span>}
                <ChevronRight size={15} className="text-slate-500"/>
              </button>)}
            </div>
          </section>
          <div className="space-y-5">
            <section className={`${panel} space-y-4 p-5`}>
              <div><h2 className="text-sm font-bold text-white">Nuevo episodio</h2><p className="text-[11px] text-slate-400">Crea un capítulo reutilizando la estructura de la escaleta.</p></div>
              <input aria-label="Título del nuevo episodio" className={field} placeholder="Título del nuevo capítulo" value={newTitle} onChange={e=>setNewTitle(e.target.value)}/>
              <input aria-label="Subtítulo del nuevo episodio" className={field} placeholder="Subtítulo (opcional)" value={newSubtitle} onChange={e=>setNewSubtitle(e.target.value)}/>
              <button disabled={!newTitle.trim() || busy} className={`${primaryButton} w-full`} onClick={() => void createEpisode(false)}><Plus size={15}/> Crear y activar episodio #{nextEpisodeNumber(library.episodes, episode.number)}</button>
            </section>
            {draft && <section className={`${panel} space-y-4 p-5`}>
              <div className="flex flex-wrap items-center justify-between gap-2"><div><h2 className="text-sm font-bold text-white">Detalles del episodio</h2><p className="text-[11px] text-slate-400">#{draft.number} · {draft.id === episode.id ? 'En estación' : 'Archivado'}</p></div><button className={subtleButton} onClick={()=>downloadJSON(`STDQ_episodio_${draft.number}.json`,draft)}><Download size={13}/> Exportar</button></div>
              {episodeError && (
                <div role="alert" className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-100">
                  <div className="flex items-start gap-2">
                    <CircleAlert size={15} className="mt-0.5 shrink-0 text-amber-300" />
                    <div className="min-w-0 flex-1">
                      <p className="font-semibold text-amber-200">
                        {episodeError.kind === 'partial'
                          ? 'Guardado parcial: estación confirmada, catálogo pendiente'
                          : episodeError.kind === 'conflict'
                            ? 'Conflicto de edición detectado'
                            : 'No se pudo guardar el episodio'}
                      </p>
                      <p className="mt-0.5 text-[11px] text-amber-100/90">{episodeError.message}</p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {episodeError.retry?.action === 'save' && (
                      <button type="button" className={subtleButton} disabled={busy} onClick={() => void saveDraft()}>Reintentar</button>
                    )}
                    {episodeError.retry?.action === 'activate' && episodeError.retry.id === draft.id && (
                      <button type="button" className={subtleButton} disabled={busy} onClick={() => void activateEpisode(draft)}>Reintentar</button>
                    )}
                    {episodeError.kind === 'partial' && (
                      <button type="button" className={subtleButton} disabled={busy} onClick={() => void reconcileCatalogFromStation()}>Reconciliar catálogo</button>
                    )}
                    <button type="button" className={subtleButton} disabled={busy} onClick={() => void reloadSelectedEpisode()}>Recargar versión actual</button>
                  </div>
                </div>
              )}
              <label className="block space-y-1 text-[11px] text-slate-400">Título<input className={field} value={draft.title} onChange={e=>editDraft({...draft,title:e.target.value})}/></label>
              <label className="block space-y-1 text-[11px] text-slate-400">Subtítulo<input className={field} value={draft.subtitle} onChange={e=>editDraft({...draft,subtitle:e.target.value})}/></label>
              <div className="grid grid-cols-2 gap-3"><label className="block space-y-1 text-[11px] text-slate-400">Temporada<input className={field} type="number" min="1" value={draft.season} onChange={e=>editDraft({...draft,season:Math.max(1,Number(e.target.value)||1)})}/></label><label className="block space-y-1 text-[11px] text-slate-400">Fecha<input className={field} type="date" value={/^\d{4}-\d{2}-\d{2}$/.test(draft.date)?draft.date:''} onChange={e=>editDraft({...draft,date:e.target.value})}/></label></div>
              <label className="block space-y-1 text-[11px] text-slate-400">Descripción<textarea className={field} rows={3} value={draft.description} onChange={e=>editDraft({...draft,description:e.target.value})}/></label>
              <label className="block space-y-1 text-[11px] text-slate-400">Etiquetas (separadas por coma)<input className={field} value={(draft.tags||[]).join(', ')} onChange={e=>editDraft({...draft,tags:e.target.value.split(',').map(t=>t.trim()).filter(Boolean)})}/></label>
              <div className="space-y-2 border-t border-white/10 pt-3"><div className="flex items-center justify-between"><span className="text-xs font-semibold text-white">Conductores e invitados</span><button className={subtleButton} onClick={()=>editDraft({...draft,hosts:[...draft.hosts,{id:crypto.randomUUID(),name:'',role:'Conductor'}]})}><Plus size={12}/> Agregar</button></div>{draft.hosts.map(host=><div key={host.id} className="grid grid-cols-[1fr_1fr_auto] gap-2"><input className={field} aria-label="Nombre del conductor" placeholder="Nombre" value={host.name} onChange={e=>editDraft({...draft,hosts:draft.hosts.map(h=>h.id===host.id?{...h,name:e.target.value}:h)})}/><input className={field} aria-label="Rol del conductor" placeholder="Rol" value={host.role} onChange={e=>editDraft({...draft,hosts:draft.hosts.map(h=>h.id===host.id?{...h,role:e.target.value}:h)})}/><button aria-label="Eliminar conductor" className="px-2 text-red-400 hover:text-red-300" onClick={()=>editDraft({...draft,hosts:draft.hosts.filter(h=>h.id!==host.id)})}><Trash2 size={15}/></button></div>)}</div>
              <div className="grid grid-cols-2 gap-2"><button className={primaryButton} disabled={busy || !draft.title.trim()} onClick={()=>void saveDraft()}><Save size={14}/> Guardar cambios</button><button className={subtleButton} disabled={busy || draft.id === episode.id} onClick={()=>void activateEpisode(library.episodes.find(e => e.id === draft.id) || draft)}><Check size={14}/> Activar episodio</button></div>
              <div className="flex flex-wrap justify-between gap-2 border-t border-white/10 pt-3"><button className={textButton} onClick={()=>void createEpisode(true)}><Copy size={14}/> Duplicar episodio seleccionado</button><button disabled={draft.id === episode.id || busy} onClick={()=>void removeEpisode(draft)} className="flex items-center gap-1 text-xs font-semibold text-red-400 disabled:opacity-30"><Trash2 size={13}/> Eliminar</button></div>
              <p className="text-[10px] text-slate-500">La escaleta y contenidos del episodio activo se editan desde Preparación. Cambiar el episodio no cambia automáticamente las escenas de OBS.</p>
            </section>}
          </div>
        </div>}

        {!isLoading && tab === 'assets' && <div className="v9-library-explorer">
          <section className={`${panel} v9-explorer-head`}>
            <div className="v9-explorer-title"><div><h2>Medios de producción</h2><p>{library.assets.length} {library.assets.length===1?'recurso':'recursos'} en Biblioteca</p></div><button className={primaryButton} disabled={busy} onClick={()=>fileRef.current?.click()}><Upload size={15}/> Importar recursos</button>
              <input ref={fileRef} className="hidden" multiple type="file" accept="image/png,image/jpeg,image/webp,video/mp4,video/webm,audio/mpeg,audio/wav,audio/x-wav" onChange={e=>void uploadFiles(e.target.files)}/>
            </div>
            <div className="v9-explorer-filters">
              <Segmented label="Tipo de recurso" value={typeFilter} options={resourceTypes.filter(t=>t.value!=='svg'||library.assets.some(a=>a.type==='svg')).map(t=>({...t,count:library.assets.filter(a=>t.value==='all'||a.type===t.value).length}))} onChange={type=>{setTypeFilter(type);setPage(1)}}/>
              <div className="v9-explorer-selects"><select aria-label="Estado del recurso" className={field} value={resourceStatus} onChange={e=>{setResourceStatus(e.target.value as ResourceStatus);setPage(1)}}><option value="all">Todos los estados</option><option value="linked">En episodio activo</option><option value="missing">Sin archivo</option></select>
                <select aria-label="Ordenar recursos" className={field} value={resourceSort} onChange={e=>{setResourceSort(e.target.value as ResourceSort);setPage(1)}}><option value="recent">Más recientes</option><option value="name">Nombre A–Z</option><option value="size">Mayor tamaño</option></select>
                <Segmented disabled={busy} label="Vista de recursos" value={library.settings.assetView} options={[{value:'grid',label:'Tarjetas',icon:<LayoutGrid size={14}/>},{value:'list',label:'Lista',icon:<List size={14}/>}]} onChange={view=>void updateSettings({...library.settings,assetView:view})}/>
              </div>
            </div>
          </section>
          {missingAssets > 0 && <div className="flex gap-2 rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-xs text-amber-300"><CircleAlert size={16}/> {missingAssets} recurso(s) sin archivo físico. Vuelve a cargar los medios correspondientes.</div>}
          <div className="v9-explorer-results"><span role="status">{filteredAssets.length} de {library.assets.length} {library.assets.length===1?'recurso':'recursos'} · Vinculados al episodio: {library.assets.filter(a=>linked.has(a.id)).length}</span>{(search||typeFilter!=='all'||resourceStatus!=='all')&&<button className={subtleButton} onClick={()=>{setSearch('');setTypeFilter('all');setResourceStatus('all')}}><X size={13}/> Limpiar filtros</button>}</div>
          {pages > 1 && <nav aria-label="Páginas de recursos" className="lib-pages">
            <button className={subtleButton} disabled={page===1} onClick={()=>navigatePage(page-1)}>Anterior</button>
            <select className={field} aria-label="Página de recursos" value={page} onChange={e=>navigatePage(Number(e.target.value))}>
              {Array.from({length:pages},(_,i)=><option key={i} value={i+1}>Página {i+1} de {pages}</option>)}
            </select>
            <button className={subtleButton} disabled={page===pages} onClick={()=>navigatePage(page+1)}>Siguiente</button>
          </nav>}
          {filteredAssets.length===0?<div className={`${panel} v9-assets-empty`}><FolderOpen size={30}/><h3>{library.assets.length?'No hay coincidencias':'Aún no hay recursos'}</h3><p>{library.assets.length?'Prueba otros filtros o cambia la búsqueda.':'Importa imágenes, videos o audio para comenzar.'}</p><button className={library.assets.length?subtleButton:primaryButton} onClick={()=>library.assets.length?(setSearch(''),setTypeFilter('all'),setResourceStatus('all')):fileRef.current?.click()}>{library.assets.length?'Restablecer filtros':'Importar recursos'}</button></div>:
          <div className="v9-explorer-body">
            <div className={library.settings.assetView==='grid'?'v9-asset-grid':'v9-asset-list'} role="group" aria-label="Recursos disponibles">
              {items.map(asset=><button key={asset.id} type="button" aria-pressed={selectedAsset?.id===asset.id} onClick={()=>setSelectedAssetId(asset.id)} className="v9-asset-card" aria-label={asset.name} title={asset.name}>
                <div className="v9-asset-thumb">{previewAsset(asset)}<span className="v9-asset-type">{typeLabel[asset.type]}</span>{linkedIds.includes(asset.id)&&<span className="v9-asset-linked" title="Vinculado al episodio"><Check size={13}/></span>}</div>
                <div className="v9-asset-info"><strong title={asset.name}>{asset.name}</strong><small>{formatSize(asset.sizeBytes)} · {dateLabel(asset.uploadedAt)}</small><div className="v9-asset-tags">{asset.isMissing&&<span className="v9-missing-tag">Sin archivo</span>}{(asset.tags||[]).slice(0,3).map(t=><span key={t}>{t}</span>)}</div></div>
                {library.settings.assetView==='list'&&<ChevronRight size={16}/>}
              </button>)}
            </div>
            {selectedAsset&&<aside className={`${panel} v9-asset-inspector`} aria-label="Detalles del recurso" key={selectedAsset.id}>
              <div className="v9-asset-inspector-title"><span>Vista previa</span><span className={selectedAsset.isMissing?'v9-missing-tag':'v9-available-tag'}>{selectedAsset.isMissing?'Sin archivo':'Disponible'}</span></div>
              <div className="v9-detail-preview">{previewAsset(selectedAsset,true)}</div>
              <div><h2>{selectedAsset.name}</h2><p className="v9-asset-meta">{typeLabel[selectedAsset.type]} · {formatSize(selectedAsset.sizeBytes)}</p></div>
              <dl className="v9-asset-facts"><div><dt>Importado</dt><dd>{dateLabel(selectedAsset.uploadedAt)}</dd></div><div><dt>Episodio activo</dt><dd>{linkedIds.includes(selectedAsset.id)?'Vinculado':'Sin vínculo'}</dd></div>{selectedAsset.durationSeconds!==undefined&&<div><dt>Duración</dt><dd>{selectedAsset.durationSeconds} s</dd></div>}</dl>
              <div className="v9-asset-tags">{(selectedAsset.tags||[]).map(t=><span key={t}>{t}</span>)}{!selectedAsset.tags?.length&&<small>Sin etiquetas</small>}</div>
              {selectedAsset.notes&&<p className="text-xs text-slate-300">{selectedAsset.notes}</p>}
              <button className={primaryButton} disabled={busy || (selectedAsset.isMissing && !linkedIds.includes(selectedAsset.id))} aria-pressed={linkedIds.includes(selectedAsset.id)} onClick={()=>void toggleEpisodeAsset(selectedAsset)}>{linkedIds.includes(selectedAsset.id)?<CheckCircle2 size={15}/>:<Plus size={15}/>} {linkedIds.includes(selectedAsset.id)?'Desvincular del episodio':'Vincular al episodio'}</button>
              <div className="v9-detail-actions"><button className={subtleButton} onClick={()=>setAssetEditor({...selectedAsset})}><Pencil size={14}/> Editar</button><button className={subtleButton} disabled={selectedAsset.isMissing} onClick={()=>{if (!navigator.clipboard) return onShowToast('warning','Portapapeles no disponible');void navigator.clipboard.writeText(new URL(selectedAsset.url,window.location.origin).href).then(()=>onShowToast('success','Enlace copiado')).catch(()=>onShowToast('warning','No se pudo copiar el enlace'))}}><Copy size={14}/> Copiar URL</button>
                {!selectedAsset.isMissing&&<a className={subtleButton} href={selectedAsset.url} download={selectedAsset.name}><Download size={14}/> Descargar</a>}
                {selectedAsset.type==='image'&&<button className={subtleButton} disabled={selectedAsset.isMissing} onClick={()=>useAsLogo(selectedAsset)}><ImagePlus size={14}/> Usar como logo</button>}
              </div>
              <button type="button" className="v9-delete-resource" disabled={busy} onClick={()=>void removeAsset(selectedAsset)}><Trash2 size={14}/> Eliminar recurso</button>
            </aside>}
          </div>}
          <p className="v9-library-note">Máximo 150 MB por archivo. Importar o vincular no inicia la transmisión. Los archivos de OBS Media Source se configuran por separado.</p>
        </div>}

        {!isLoading && tab === 'backups' && <div className="space-y-5">
          <section className={`${panel} flex flex-wrap items-center justify-between gap-4 p-5`}><div><h2 className="text-sm font-bold text-white">Respaldo y recuperación</h2><p className="mt-1 text-xs text-slate-400">Los puntos locales guardan el estado actual. El JSON incluye catálogo y configuración, pero no los videos e imágenes físicos.</p></div><div className="flex flex-wrap gap-2"><button className={primaryButton} onClick={createBackup}><Plus size={14}/> Crear respaldo</button><button className={subtleButton} onClick={exportStation}><ArrowDownToLine size={14}/> Exportar estación</button><button className={subtleButton} onClick={()=>importRef.current?.click()}><Upload size={14}/> Importar JSON</button><input ref={importRef} type="file" accept="application/json,.json" className="hidden" onChange={e=>void importFile(e.target.files?.[0])}/></div></section>
          <section className={`${panel} overflow-hidden`}><div className="border-b border-white/10 p-4 text-xs font-bold text-white">Puntos de restauración ({backups.length})</div>{backups.length===0 && <p className="p-10 text-center text-xs text-slate-400">Todavía no hay respaldos en este navegador.</p>}{backups.map((b, index) => <div key={`${b.timestamp}-${index}`} className="flex flex-wrap items-center gap-3 border-b border-white/5 p-4"><div className="rounded-xl bg-white/5 p-2 text-slate-300"><Archive size={17}/></div><div className="min-w-0 flex-1"><p className="truncate text-xs font-semibold text-white">#{b.episode.number} {b.episode.title}</p><p className="text-[11px] text-slate-400">{new Date(b.timestamp).toLocaleString('es-CL')} · {b.library?'Con catálogo':'Solo estación'}</p></div><button className={subtleButton} onClick={()=>downloadJSON(`STDQ_snapshot_${index+1}.json`, b)}><Download size={12}/></button><button className={subtleButton} onClick={()=>void restoreBackup(b)}><RotateCcw size={12}/> Restaurar</button><button className="rounded-lg p-2 text-red-400 hover:bg-red-500/10" onClick={()=>{if(!confirmDestructive('¿Eliminar este punto de restauración?'))return;StorageService.deleteBackup(b.timestamp);setBackups(StorageService.getBackups());}}><Trash2 size={13}/></button></div>)}</section>
        </div>}
      </div>

      {assetEditor && <LibraryDialog label="Editar recurso" close={()=>setAssetEditor(null)}><div className={`${panel} w-full max-w-lg space-y-4 bg-[#16171C] p-6`}><div className="flex justify-between"><h2 className="text-base font-bold text-white">Editar recurso</h2><button aria-label="Cerrar editor" onClick={()=>setAssetEditor(null)}><X size={18}/></button></div><label className="block space-y-1 text-xs text-slate-400">Nombre<input className={field} value={assetEditor.name} onChange={e=>setAssetEditor({...assetEditor,name:e.target.value})}/></label><label className="block space-y-1 text-xs text-slate-400">Etiquetas<input className={field} value={(assetEditor.tags||[]).join(', ')} onChange={e=>setAssetEditor({...assetEditor,tags:e.target.value.split(',').map(t=>t.trim()).filter(Boolean)})}/></label><label className="block space-y-1 text-xs text-slate-400">Notas<textarea className={field} rows={3} value={assetEditor.notes||''} onChange={e=>setAssetEditor({...assetEditor,notes:e.target.value})}/></label><p className="break-all font-mono text-[10px] text-slate-500">{assetEditor.url}</p><div className="flex justify-end gap-2"><button className={subtleButton} onClick={()=>setAssetEditor(null)}>Cancelar</button><button className={primaryButton} disabled={busy} onClick={()=>void saveAssetEditor()}><Save size={13}/> Guardar</button></div></div></LibraryDialog>}

      {showSettings && <LibraryDialog label="Preferencias de Biblioteca" close={()=>setShowSettings(false)}><div className={`${panel} w-full max-w-lg space-y-5 bg-[#16171C] p-6`}><div className="flex items-center justify-between"><h2 className="text-base font-bold text-white">Preferencias de Biblioteca</h2><button aria-label="Cerrar preferencias" onClick={()=>setShowSettings(false)}><X size={18}/></button></div><label className="block space-y-2 text-xs text-slate-400">Pestaña inicial<select disabled={busy} value={library.settings.startTab} className={field} onChange={e=>void updateSettings({...library.settings,startTab:e.target.value as LibrarySettings['startTab']})}><option value="episodes">Episodios</option><option value="assets">Recursos</option><option value="backups">Respaldos</option></select></label><label className="block space-y-2 text-xs text-slate-400">Vista de recursos<select disabled={busy} value={library.settings.assetView} className={field} onChange={e=>void updateSettings({...library.settings,assetView:e.target.value as LibrarySettings['assetView']})}><option value="grid">Cuadrícula</option><option value="list">Lista</option></select></label><label className="flex items-center gap-3 text-xs text-slate-300"><input type="checkbox" disabled={busy} checked={library.settings.confirmDeletion} onChange={e=>void updateSettings({...library.settings,confirmDeletion:e.target.checked})}/> Confirmar antes de eliminar recursos y episodios</label><label className="flex items-center gap-3 text-xs text-slate-300"><input type="checkbox" disabled={busy} checked={library.settings.backupBeforeSwitch} onChange={e=>void updateSettings({...library.settings,backupBeforeSwitch:e.target.checked})}/> Crear respaldo antes de activar otro episodio</label><div className="rounded-xl border border-amber-500/20 bg-amber-500/5 p-3 text-[11px] text-amber-200">Los respaldos del navegador pueden perderse al borrar los datos del sitio. Exporta el JSON y conserva por separado la carpeta .stdq-runtime/media.</div><button className={`${primaryButton} w-full`} onClick={()=>setShowSettings(false)}>Cerrar preferencias</button></div></LibraryDialog>}
    </div>
  );
};
