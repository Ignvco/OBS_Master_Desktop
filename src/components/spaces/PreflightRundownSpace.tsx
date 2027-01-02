import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, CheckCircle2, ClipboardCheck, Clock, Copy, Edit3,
  Layers, Plus, Save, ShieldAlert, Timer, Trash2, X
} from 'lucide-react';
import type { ComponentType, EditorialComponentConfig, CustomComponentRegistry, EpisodeData, OBSStatus, RundownBlock } from '../../types';
import type { EpisodeSaveOptions, EpisodeSaveResult } from '../../services/sharedStation';
import { formatTime } from '../../utils/animationEngine';
import {
  getRelevantManualChecks, getStartTime, isTime, MANUAL_CHECKS, markBlockStatus, missingGraphics,
  moveBlock, retimeRundown, updateRundown, validateRundown
} from '../../utils/preparation';
import { useProductionReadiness } from '../../hooks/useProductionReadiness';
import type { ProductionProfile } from '../../services/guardian/guardianTypes';
import preparacionV10Css from './preparacionV10.css?inline';

interface Props {
  episode: EpisodeData;
  components: Record<ComponentType, EditorialComponentConfig>;
  customComponents:CustomComponentRegistry;
  obsStatus: OBSStatus;
  productionProfile: ProductionProfile;
  onUpdateEpisode: (updated: EpisodeData, options?: EpisodeSaveOptions) => Promise<EpisodeSaveResult | void> | void;
  onUpdateComponent: (config: EditorialComponentConfig) => void;
  onSetPreviewScene: (sceneName: string) => Promise<boolean>;
  onSetProgramScene: (sceneName: string) => Promise<boolean>;
}

type Section = 'questions'|'phrases'|'tickerNews';
type EditorialDraft = Pick<EpisodeData, 'questions'|'phrases'|'tickerNews'|'scriptures'|'quotes'>;
const cloneEditorial = (episode:EpisodeData):EditorialDraft => ({
  questions:[...episode.questions], phrases:[...episode.phrases], tickerNews:[...episode.tickerNews],
  scriptures:episode.scriptures.map(s=>({...s})), quotes:episode.quotes.map(q=>({...q})),
});
const CARD = 'rounded-2xl border border-white/10 bg-white/[0.035] p-4';
const FIELD = 'w-full rounded-xl border border-white/10 bg-black/35 px-3 py-2 text-sm text-white outline-none focus:border-[#FF6B00]';
const BTN = 'rounded-lg border border-white/10 bg-white/[0.06] px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-white/[0.12] disabled:opacity-35 disabled:cursor-not-allowed';
const ORANGE = 'rounded-lg bg-[#FF6B00] px-3 py-2 text-xs font-bold text-white hover:bg-[#ff812a] disabled:opacity-35 disabled:cursor-not-allowed';
const TYPES:ComponentType[] = ['banner','lower-third','chapter','section','question','quote','scripture','social','social-pill','logo-bug','ticker','editorial','waiting','break','outro'];
const newId = () => `block-${crypto.randomUUID()}`;

export const PreflightRundownSpace:React.FC<Props> = ({
  episode, components, customComponents, obsStatus, productionProfile, onUpdateEpisode, onUpdateComponent, onSetPreviewScene, onSetProgramScene,
}) => {
  const [tab,setTab]=useState<'rundown'|'diagnostics'|'prompts'>('rundown');
  const [expandedActions,setExpandedActions]=useState<string|null>(null);
  const [editing,setEditing]=useState<RundownBlock|null>(null);
  const [blockError,setBlockError]=useState('');
  const openBlockEditor=(block:RundownBlock)=>{
    setBlockError('');
    setEditing(block);
  };
  const [editEditorial,setEditEditorial]=useState(false);
  const [draft,setDraft]=useState<EditorialDraft>(()=>cloneEditorial(episode));
  const [pending,setPending]=useState(false);
  const [feedback,setFeedback]=useState('Preparación es una guía operativa: ninguna gráfica se activará automáticamente.');
  const busy=useRef(false);
  useEffect(()=> { setDraft(cloneEditorial(episode)); setEditEditorial(false); },[episode.id]);

  const start = getStartTime(episode);
  const ordered = retimeRundown(episode.rundown, start);
  const totalDuration=episode.rundown.reduce((a,b)=>a+(Number.isFinite(b.durationSeconds)?b.durationSeconds:0),0);
  const liveConnected=obsStatus.connected&&!obsStatus.isSimulated;
  const sceneNames=obsStatus.scenes.map(s=>s.name);
  const errors=validateRundown(ordered,sceneNames,liveConnected);
  const unknownGraphics=missingGraphics(ordered,components);
  const missingCustom=ordered.flatMap(block=>(block.customGraphicIds||[]).filter(id=>!customComponents[id]));
  const allSources=obsStatus.scenes.flatMap(s=>s.sources);
  const cameraSources=allSources.filter(s=>/emeet|cam(era)?[_ -]|captura de v[ií]deo/i.test(s.name)||/dshow_input|video_capture/i.test(s.type));
  const introSources=allSources.filter(s=>/intro|apertura/i.test(s.name)||/ffmpeg_source|vlc_source/i.test(s.type));
  const requiresIntro=ordered.some(b=>b.introVideoAttached);
  const preflight = useProductionReadiness(productionProfile, obsStatus);
  const isExternalWorkflow = preflight.cameraRequired;
  const manualChecks=episode.preparation?.manualChecks || {};
  const automaticChecks=[
    ...preflight.checks,
    {id:'rundown',title:'Escaleta compatible con escenas reales',passed:liveConnected&&errors.length===0&&unknownGraphics.length===0&&missingCustom.length===0,detail:!liveConnected?'Conectar OBS para validar escenas':errors.length?errors[0]:unknownGraphics.length?`Gráficas no configuradas: ${unknownGraphics.join(', ')}`:missingCustom.length?`Gráficas personalizadas ausentes: ${missingCustom.join(', ')}`:`${ordered.length} bloques con escenas válidas`},
  ];
  const manualRelevant=getRelevantManualChecks(productionProfile, requiresIntro);
  const ready=automaticChecks.every(c=>c.passed)&&manualRelevant.every(c=>Boolean(manualChecks[c.id]));

  const saveRundown = async (next: EpisodeData, base: EpisodeData): Promise<boolean> => {
    try {
      await onUpdateEpisode(next, { baseEpisode: base, changedFields: ['rundown', 'preparation'] });
      return true;
    } catch (err: any) {
      setFeedback(`No se pudo guardar la escaleta: ${err?.message || 'error de persistencia'}.`);
      return false;
    }
  };
  const saveBlocks = (blocks: RundownBlock[], time = start) =>
    saveRundown(updateRundown(episode, blocks, time), episode);

  // Queue each click immediately, before a later activation. The rendered episode
  // is still the old one while App waits for acknowledgement of the preceding move.
  const lastMove = useRef<{ source: EpisodeData; next: EpisodeData } | null>(null);
  const moveById = async (id: string, direction: -1 | 1) => {
    const base = lastMove.current?.source === episode ? lastMove.current.next : episode;
    const blocks = moveBlock(base.rundown, id, direction);
    if (blocks === base.rundown) return;
    const next = updateRundown(base, blocks);
    lastMove.current = { source: episode, next };
    const saved = await saveRundown(next, base);
    if (!saved && lastMove.current?.next === next) lastMove.current = null;
  };
  const addBlock=()=>{
    const value:RundownBlock={id:newId(),order:ordered.length+1,timePlanned:'00:00:00',title:'Nuevo segmento',presenter:'',durationSeconds:300,obsSceneTarget:'',graphicComponents:[],notes:'',status:'pending'};
    openBlockEditor(value);
  };
  const saveBlock=async(event:React.FormEvent)=>{
    event.preventDefault(); if(!editing)return;
    const nextTitle=editing.title.trim();
    if(!nextTitle||!Number.isFinite(editing.durationSeconds)||editing.durationSeconds<=0||editing.durationSeconds>14400){setBlockError('Revisa título y duración (1 a 14.400 segundos).');return;}
    if(!editing.obsSceneTarget.trim()){setBlockError('Selecciona la escena de OBS; no se aceptan escenas vacías.');return;}
    const exists=episode.rundown.some(b=>b.id===editing.id);
    const saved = await saveBlocks(exists?episode.rundown.map(b=>b.id===editing.id?{...editing,title:nextTitle}:b):[...episode.rundown,{...editing,title:nextTitle}]);
    if (!saved) {
      setBlockError('No se pudo guardar el bloque en la estación. Revisa la alerta superior y reintenta.');
      return;
    }
    setEditing(null); setFeedback(`Bloque «${nextTitle}» guardado. Horarios recalculados.`);
  };
  const changeStatus=(id:string,status:RundownBlock['status'])=>{ void saveBlocks(markBlockStatus(episode.rundown,id,status)); };
  // A scene reply may arrive after editorial edits or after leaving Preparación.
  const committedEpisode=useRef<EpisodeData|null>(null);
  useLayoutEffect(()=>{
    committedEpisode.current=episode;
    return ()=>{committedEpisode.current=null;};
  },[episode]);

  const applySceneStatus=(requested:RundownBlock,status:'preview'|'on-air')=>{
    const current=committedEpisode.current;
    if(!current || current.id!==episode.id)return false;
    const target=current.rundown.find(b=>b.id===requested.id);
    if(!target || target.obsSceneTarget!==requested.obsSceneTarget || target.status!==requested.status){
      setFeedback('OBS confirmó la escena, pero el bloque cambió. Revisa la escaleta.');
      return false;
    }
    void Promise.resolve(onUpdateEpisode(
      updateRundown(current,markBlockStatus(current.rundown,target.id,status)),
      { baseEpisode: current, changedFields: ['rundown', 'preparation'] },
    )).catch((err: any) => {
      setFeedback(`OBS confirmó la escena, pero no se guardó el estado del bloque: ${err?.message || 'error de persistencia'}.`);
    });
    return true;
  };
  const goPreview=async(block:RundownBlock)=>{
    if(busy.current)return;
    if(!liveConnected||!obsStatus.studioMode||!sceneNames.includes(block.obsSceneTarget)){setFeedback('No se puede preparar Preview: conecta OBS, habilita Modo Estudio y verifica la escena.');return;}
    busy.current=true;setPending(true);
    try {if(await onSetPreviewScene(block.obsSceneTarget)){
      if(!applySceneStatus(block,'preview'))return;
      setFeedback(`Escena «${block.obsSceneTarget}» preparada en Preview. Ninguna gráfica se ha activado.`);
    } else setFeedback('OBS no confirmó el cambio de Preview.');}
    finally {busy.current=false;setPending(false);}
  };
  const goProgram=async(block:RundownBlock)=>{
    if(busy.current||!liveConnected||!sceneNames.includes(block.obsSceneTarget))return;
    if(!window.confirm(`¿Enviar «${block.obsSceneTarget}» a PROGRAM?\nEsto cambiará la señal real de OBS. Las gráficas previstas NO se activarán automáticamente.`))return;
    busy.current=true;setPending(true);
    try{if(await onSetProgramScene(block.obsSceneTarget)){
      if(!applySceneStatus(block,'on-air'))return;
      setFeedback(`Escena «${block.obsSceneTarget}» confirmada por OBS. Bloque ${block.order} marcado al aire.`);
    }else setFeedback('OBS no confirmó el cambio o Modo Protegido impidió la operación.');}
    finally{busy.current=false;setPending(false);}
  };
  const applyEditorial=(type:ComponentType,content:Record<string,unknown>,label:string)=>{
    const graphic=components[type]; if(!graphic)return;
    if(graphic.visibleInOBS&&!window.confirm(`«${graphic.name}» está visible en OBS. Cambiar el contenido puede afectar la emisión. ¿Actualizarlo?`))return;
    onUpdateComponent({...graphic,content:{...graphic.content,...content},updatedAt:new Date().toISOString()});
    setFeedback(`${label} copiado al componente «${graphic.name}». No se alteró su visibilidad.`);
  };
  const updateSimple=(key:Section,index:number,value:string)=>setDraft(d=>({...d,[key]:d[key].map((v,i)=>i===index?value:v)}));
  const editArray=(key:Section,action:'add'|'remove',index=0)=>setDraft(d=>({...d,[key]:action==='add'?[...d[key],'']:d[key].filter((_,i)=>i!==index)}));
  const commitEditorial=async()=>{
    try {
      await onUpdateEpisode(
        {...episode,questions:draft.questions.filter(x=>x.trim()),phrases:draft.phrases.filter(x=>x.trim()),tickerNews:draft.tickerNews.filter(x=>x.trim()),scriptures:draft.scriptures.filter(x=>x.reference.trim()||x.text.trim()),quotes:draft.quotes.filter(x=>x.quote.trim())},
        { baseEpisode: episode, changedFields: ['questions', 'phrases', 'tickerNews', 'scriptures', 'quotes'] },
      );
      setEditEditorial(false);setFeedback('Guía editorial guardada en el episodio activo y Biblioteca. Las gráficas solo cambian mediante «Enviar a gráfica».');
    } catch (err: any) {
      setFeedback(`No se pudo guardar la guía editorial: ${err?.message || 'error de persistencia'}.`);
    }
  };
  const updateManual=(id:typeof MANUAL_CHECKS[number]['id'],checked:boolean)=>{
    void Promise.resolve(onUpdateEpisode(
      {...episode,preparation:{...episode.preparation,startTime:start,manualChecks:{...manualChecks,[id]:checked}}},
      { baseEpisode: episode, changedFields: ['preparation'] },
    )).catch((err: any) => {
      setFeedback(`No se pudo guardar la verificación manual: ${err?.message || 'error de persistencia'}.`);
    });
  };

  return <div className="om06b-preparacion flex-1 overflow-y-auto w-full text-slate-100">
    <style data-om06b-preparacion-v10="">{preparacionV10Css}</style>
    <div className="om06b-inner">
      <header className="om06b-header">
        <div className="space-y-1">
          <h1>Preparación</h1>
          <p className="text-xs text-[#aeb4c1]">Episodio #{episode.number} · {episode.title}. Planificar no es emitir.</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <span className="rounded-full border border-white/15 bg-black/30 px-3 py-1.5 text-[11px] font-mono text-slate-300">
            PERFIL: {isExternalWorkflow ? 'Flujo Externo' : 'Directo OBS → YouTube'}
          </span>
          <span className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${ready?'text-emerald-300 border-emerald-500/30 bg-emerald-500/10':'text-amber-300 border-amber-500/30 bg-amber-500/10'}`}>{ready?'Preproducción verificada':'Verificaciones pendientes'}</span>
          <div className="om06b-segment" role="group" aria-label="Apartados de preparación">
            {([['rundown','Escaleta'],['diagnostics','Pre-vuelo'],['prompts','Guía editorial']] as const).map(([id,title])=><button key={id} type="button" aria-pressed={tab===id} onClick={()=>setTab(id)}>{title}</button>)}
          </div>
        </div>
      </header>
      <div role="status" className="rounded-xl border border-white/10 bg-[#14161b] px-3.5 py-2.5 text-xs text-slate-300">{feedback}</div>

      {tab==='rundown'&&<div className="space-y-4">
        <div className="om06b-metric-grid">
          <div className="om06b-metric-card">
            <div className="om06b-metric-head"><span>Comienzo planificado</span><span className="om06b-metric-icon" aria-hidden="true"><Clock size={16}/></span></div>
            <div><input aria-label="Hora de comienzo" type="time" step="60" className="om06b-time-input" value={start} onChange={e=>{if(isTime(e.target.value))saveBlocks(episode.rundown,e.target.value)}}/><div className="om06b-metric-detail mt-1">Ajusta todas las horas de la escaleta</div></div>
          </div>
          <div className="om06b-metric-card is-emphasis">
            <div className="om06b-metric-head"><span>Duración prevista</span><span className="om06b-metric-icon" aria-hidden="true"><Timer size={16}/></span></div>
            <div><div className="om06b-metric-value">{formatTime(totalDuration)}</div><div className="om06b-metric-detail">Planificación, no cronómetro en vivo</div></div>
          </div>
          <div className="om06b-metric-card">
            <div className="om06b-metric-head"><span>Bloques</span><span className="om06b-metric-icon" aria-hidden="true"><Layers size={16}/></span></div>
            <div><div className="om06b-metric-value">{ordered.length}</div><div className="om06b-metric-detail">{ordered.filter(b=>b.status==='completed').length} completados · reordenables</div></div>
          </div>
          <div className="om06b-metric-card">
            <div className="om06b-metric-head"><span>Escenas / integridad</span><span className="om06b-metric-icon" aria-hidden="true"><ClipboardCheck size={16}/></span></div>
            <div><div className={`om06b-metric-value om06b-metric-text ${errors.length||!liveConnected?'text-amber-300':'text-emerald-300'}`}>{errors.length?`${errors.length} avisos`:!liveConnected?'Sin validar':'Sin errores'}</div><div className="om06b-metric-detail">{liveConnected?'Comprobadas contra OBS':'Conecta OBS real para validar'}</div></div>
          </div>
        </div>
        {errors.length>0&&<div className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-4 py-3 text-xs text-amber-200"><strong>Revisar escaleta:</strong> {errors.slice(0,3).join(' · ')}{errors.length>3?'…':''}</div>}
        <div className="flex flex-wrap gap-3 text-xs rounded-xl border border-white/10 bg-[#14161b] px-4 py-2.5">
          <span className="text-slate-400">OBS Program: <strong className="text-rose-300">{liveConnected?(obsStatus.currentProgramScene||'Sin escena'):'No conectado'}</strong></span>
          <span className="text-slate-400">OBS Preview: <strong className="text-emerald-300">{liveConnected?(obsStatus.currentPreviewScene||'Sin escena'):'No conectado'}</strong></span>
          <span className="text-slate-500">Coincidencia de escena no significa que un bloque se esté ejecutando.</span>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><h2 className="text-base font-semibold">Orden del programa</h2><p className="text-xs text-[#aeb4c1]">Las escenas se vinculan con OBS. Las gráficas son referencias de producción; no se activan solas.</p></div>
          <div className="flex gap-2"><button type="button" className="om06b-btn-secondary" onClick={()=>{if(window.confirm('¿Reiniciar solamente el progreso de los bloques? No modifica escenas ni diseños.'))saveBlocks(episode.rundown.map(b=>({...b,status:'pending' as const})));}}>Reiniciar progreso</button><button type="button" className="om06b-btn-primary" onClick={addBlock}><Plus className="w-3.5 h-3.5"/>Añadir bloque</button></div>
        </div>
        <div className="space-y-2.5">{ordered.map((block,index)=>{
          const validScene=liveConnected&&sceneNames.includes(block.obsSceneTarget);
          const isExpanded=expandedActions===block.id;
          return <div key={block.id} className="om06b-row">
            <div className="om06b-row-main">
              <div className="om06b-row-time">{block.timePlanned.slice(0,5)}<small>{formatTime(block.durationSeconds)}</small></div>
              <div className="om06b-row-title">
                <strong>{block.title}</strong>
                <small>{block.presenter||'Sin conductor asignado'} · {index+1}/{ordered.length}</small>
                <div className="mt-0.5"><span className={`text-[10px] font-bold rounded-full px-2.5 py-0.5 ${block.status==='on-air'?'bg-rose-500/15 text-rose-300':block.status==='completed'?'bg-emerald-500/15 text-emerald-300':block.status==='preview'?'bg-sky-500/15 text-sky-300':'bg-white/10 text-slate-400'}`}>{block.status==='on-air'?'Bloque marcado en emisión':block.status==='completed'?'Completado':block.status==='preview'?'Preview preparado':'Pendiente'}</span></div>
              </div>
              <div className="om06b-row-scene">
                <strong title={block.obsSceneTarget||'Sin escena asignada'}>{block.obsSceneTarget||'Sin escena asignada'}</strong>
                <small className={`text-[11px] ${validScene?'text-emerald-300':'text-amber-300'}`}>{liveConnected?(validScene?'Escena encontrada':'Escena no encontrada'):'Sin verificar'}</small>
                {liveConnected&&obsStatus.currentProgramScene===block.obsSceneTarget&&<small className="text-[11px] text-rose-300">Coincide con Program</small>}
              </div>
              <div className="om06b-row-actions">
                <button type="button" disabled={pending} className="om06b-btn-secondary" onClick={()=>openBlockEditor(block)}><Edit3 className="w-3.5 h-3.5"/>Editar</button>
                <button type="button" className="om06b-btn-secondary" aria-expanded={isExpanded} onClick={()=>setExpandedActions(x=>x===block.id?null:block.id)}>{isExpanded?'Menos':'Detalles'}</button>
                <button type="button" className="om06b-btn-secondary" aria-pressed={block.status==='completed'} onClick={()=>changeStatus(block.id,block.status==='completed'?'pending':'completed')}>{block.status==='completed'?'Reabrir':'Completar'}</button>
              </div>
            </div>
            {isExpanded&&<div className="om06b-extras">
              <div>
                <div className="flex flex-wrap gap-1.5">{(block.graphicComponents||[]).map(type=><span key={type} className="text-[10px] px-2 py-1 rounded-md border border-white/10 bg-white/[.05] text-slate-300">{components[type]?.name||type}</span>)}{(block.customGraphicIds||[]).map(id=><span key={id} className={`text-[10px] px-2 py-1 rounded-md border ${customComponents[id]?'border-orange-500/25 text-orange-200':'border-rose-500/30 text-rose-300'}`}>{customComponents[id]?.name||`Falta gráfica: ${id}`}</span>)}{block.introVideoAttached&&<span className="text-[10px] px-2 py-1 rounded-md border border-purple-500/25 text-purple-300">Intro prevista · verificar reproducción</span>}</div>
                {block.notes&&<p className="mt-2 text-xs text-slate-400 whitespace-pre-wrap">{block.notes}</p>}
              </div>
              <div className="om06b-extras-bar">
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Acciones editoriales del bloque">
                  <button type="button" disabled={pending||index===0} title="Subir bloque" aria-label="Subir bloque" className="om06b-btn-secondary" onClick={()=>void moveById(block.id,-1)}><ArrowUp className="w-3.5 h-3.5"/></button>
                  <button type="button" disabled={pending||index===ordered.length-1} title="Bajar bloque" aria-label="Bajar bloque" className="om06b-btn-secondary" onClick={()=>void moveById(block.id,1)}><ArrowDown className="w-3.5 h-3.5"/></button>
                  <button type="button" disabled={pending} className="om06b-btn-secondary" title="Duplicar" aria-label="Duplicar bloque" onClick={()=>saveBlocks([...episode.rundown.slice(0,index+1),{...block,id:newId(),status:'pending'},...episode.rundown.slice(index+1)])}><Copy className="w-3.5 h-3.5"/></button>
                  <button type="button" disabled={pending} className="om06b-btn-secondary" title="Eliminar" aria-label="Eliminar bloque" onClick={()=>{if(window.confirm(`¿Eliminar «${block.title}» de la escaleta?`)){setExpandedActions(x=>x===block.id?null:x);saveBlocks(episode.rundown.filter(b=>b.id!==block.id));}}}><Trash2 className="w-3.5 h-3.5 text-rose-300"/></button>
                </div>
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Acciones de emisión del bloque">
                  <button type="button" disabled={pending||!validScene||!obsStatus.studioMode} title="Requiere conexión OBS y Modo Estudio" className="om06b-btn-secondary" onClick={()=>void goPreview(block)}>Preview</button>
                  <button type="button" disabled={pending||!validScene} title="Acción real: requiere confirmación y Modo Protegido desactivado" className="rounded-full border border-rose-500/35 bg-rose-500/15 px-3.5 py-1.5 text-xs font-semibold text-rose-200 hover:bg-rose-500/25 disabled:opacity-35 disabled:cursor-not-allowed" onClick={()=>void goProgram(block)}>Enviar a Program</button>
                </div>
              </div>
            </div>}
          </div>;
        })}</div>
      </div>}

      {tab==='diagnostics'&&<div className="space-y-4">
        <div className="om06c-panel space-y-2">
          <div className="flex items-center gap-2"><ClipboardCheck className="w-5 h-5 text-[#9ac1ff]" aria-hidden="true"/><h2 className="text-base font-semibold">Verificaciones antes de salir al aire</h2></div>
          <p className="text-xs text-[#aeb4c1]">{isExternalWorkflow?'Los datos de OBS son automáticos. Cámara con imagen, reproducción, audio y plataforma externa (StreamYard) requieren confirmación humana. No se simulan comprobaciones.':'OBS directo → YouTube. La cámara virtual es opcional. Revisa la imagen, el audio y la intro si corresponde. Al transmitir, confirma la señal en YouTube.'}</p>
        </div>
        <div className="grid md:grid-cols-2 gap-3">
          {automaticChecks.map(c=><div key={c.id} className="om06c-panel flex gap-3 items-start">
            {c.passed?<CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true"/>:<AlertTriangle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" aria-hidden="true"/>}
            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-white">{c.title}</span>
                <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${c.passed?'bg-emerald-500/15 text-emerald-300':'bg-amber-500/15 text-amber-300'}`}>{c.passed?'Verificado':'Pendiente'}</span>
              </div>
              <p className="text-xs text-[#aeb4c1] mt-1">{c.detail}</p>
            </div>
          </div>)}
        </div>
        <div className="om06c-panel">
          <div className="flex items-center gap-2 mb-3"><ShieldAlert className="w-4 h-4 text-amber-300" aria-hidden="true"/><h3 className="font-semibold text-sm">Verificación manual por episodio (confirmación humana)</h3></div>
          <div className="grid md:grid-cols-2 gap-3">
            {manualRelevant.map(c=><label key={c.id} className="om06c-check-item">
              <input type="checkbox" checked={!!manualChecks[c.id]} onChange={e=>updateManual(c.id,e.target.checked)} className="mt-1 accent-[#245fce]"/>
              <span><span className="block text-sm font-semibold text-white">{c.title}</span><span className="block text-xs text-[#aeb4c1] mt-1">{c.detail}</span></span>
            </label>)}
          </div>
          <p className="mt-3 text-xs text-slate-400">Estos controles se guardan con el episodio y vuelven a quedar sin marcar al crear un capítulo nuevo.</p>
        </div>
        <div className="om06c-panel">
          <h3 className="font-semibold text-sm mb-2">Detecciones de OBS (no certificaciones)</h3>
          <p className="text-xs text-[#aeb4c1]">Fuentes de cámara encontradas: <strong className="text-white">{cameraSources.length?cameraSources.map(s=>s.name).join(', '):'ninguna'}</strong></p>
          <p className="text-xs text-[#aeb4c1] mt-1.5">Fuentes multimedia/intro encontradas: <strong className="text-white">{introSources.length?introSources.map(s=>s.name).join(', '):'ninguna'}</strong></p>
          <p className="text-xs text-slate-400 mt-2">La mera presencia de una fuente no garantiza imagen, reproducción ni audio. Valídalos mirando y escuchando la señal.</p>
        </div>
      </div>}

      {tab==='prompts'&&<div className="space-y-4">
        <div className="flex flex-wrap gap-3 justify-between items-center">
          <div><h2 className="font-semibold text-base">Guía editorial del episodio</h2><p className="text-xs text-[#aeb4c1]">Contenido guardado en Biblioteca. Solo actualiza gráficas cuando tú lo solicites.</p></div>
          <button type="button" className="om06b-btn-primary" onClick={()=>{setDraft(cloneEditorial(episode));setEditEditorial(true)}}><Edit3 className="w-3.5 h-3.5"/>Editar guía</button>
        </div>
        <div className="grid md:grid-cols-2 gap-3">
          <div className="om06c-panel"><h3 className="text-sm font-semibold mb-3">Preguntas al público</h3><div className="space-y-2">{episode.questions.map((q,i)=><div key={i} className="om06c-editorial-item text-xs text-slate-200"><p>{q}</p><div><button type="button" className="om06b-btn-secondary" onClick={()=>applyEditorial('question',{question:q},'Pregunta')}>Enviar a gráfica Pregunta</button></div></div>)}</div></div>
          <div className="om06c-panel"><h3 className="text-sm font-semibold mb-3">Frases y titulares</h3><div className="space-y-2">{episode.phrases.map((p,i)=><div key={i} className="om06c-editorial-item text-xs text-slate-200"><p>{p}</p><div><button type="button" className="om06b-btn-secondary" onClick={()=>applyEditorial('banner',{phrase:p},'Frase')}>Enviar a gráfica Banner</button></div></div>)}</div></div>
          <div className="om06c-panel"><h3 className="text-sm font-semibold mb-3">Textos bíblicos y reflexiones</h3><div className="space-y-2">{episode.scriptures.map((s,i)=><div key={i} className="om06c-editorial-item text-xs text-slate-200"><strong>{s.reference}</strong><p>{s.text}</p>{s.reflection&&<p className="text-[#aeb4c1]">{s.reflection}</p>}<div><button type="button" className="om06b-btn-secondary" onClick={()=>applyEditorial('scripture',{reference:s.reference,text:s.text},'Texto')}>Enviar a gráfica Versículo</button></div></div>)}</div></div>
          <div className="om06c-panel"><h3 className="text-sm font-semibold mb-3">Citas y pensamientos</h3><div className="space-y-2">{episode.quotes.map((q,i)=><div key={i} className="om06c-editorial-item text-xs text-slate-200"><p>“{q.quote}”</p><strong className="text-[#aeb4c1]">{q.author}</strong><div><button type="button" className="om06b-btn-secondary" onClick={()=>applyEditorial('quote',{quote:q.quote,author:q.author,source:q.context||''},'Cita')}>Enviar a gráfica Cita</button></div></div>)}</div></div>
          <div className="om06c-panel md:col-span-2"><h3 className="text-sm font-semibold mb-3">Cinta informativa</h3><div className="space-y-1.5">{episode.tickerNews.map((line,i)=><p key={i} className="text-xs text-slate-200">{line}</p>)}</div><button type="button" className="om06b-btn-secondary mt-3" onClick={()=>applyEditorial('ticker',{items:episode.tickerNews},'Cinta')}>Enviar lista a gráfica Cinta</button></div>
        </div>
      </div>}
    </div>

    {editing&&(() => {
      const isExistingBlock = episode.rundown.some(b=>b.id===editing.id);
      const modalTitle = isExistingBlock ? 'Editar bloque' : 'Añadir bloque';
      return <div role="dialog" aria-modal="true" aria-label={modalTitle} className="om06c-dialog-backdrop"><form onChange={()=>setBlockError('')} onSubmit={saveBlock} className="om06c-dialog max-w-xl"><div className="flex justify-between items-center"><h3 className="text-base font-semibold text-white">{modalTitle}</h3><button type="button" className="om06b-btn-secondary" onClick={()=>setEditing(null)} aria-label="Cerrar"><X className="w-4 h-4"/></button></div>
      <label className="block text-xs text-[#aeb4c1]">Título<input className="om06c-field mt-1" value={editing.title} maxLength={200} required onChange={e=>setEditing({...editing,title:e.target.value})}/></label>
      <div className="grid grid-cols-2 gap-3"><label className="text-xs text-[#aeb4c1]">Conductor<input className="om06c-field mt-1" value={editing.presenter} onChange={e=>setEditing({...editing,presenter:e.target.value})}/></label><label className="text-xs text-[#aeb4c1]">Duración (segundos)<input className="om06c-field mt-1" type="number" min={1} max={14400} required value={editing.durationSeconds} onChange={e=>setEditing({...editing,durationSeconds:Number(e.target.value)})}/></label></div>
      <label className="block text-xs text-[#aeb4c1]">Escena en OBS{liveConnected?<select className="om06c-field mt-1" value={editing.obsSceneTarget} onChange={e=>setEditing({...editing,obsSceneTarget:e.target.value})}><option value="">Selecciona escena</option>{!sceneNames.includes(editing.obsSceneTarget)&&editing.obsSceneTarget&&<option value={editing.obsSceneTarget}>{editing.obsSceneTarget} (no detectada)</option>}{sceneNames.map(name=><option key={name} value={name}>{name}</option>)}</select>:<input className="om06c-field mt-1" placeholder="Nombre exacto de escena" value={editing.obsSceneTarget} onChange={e=>setEditing({...editing,obsSceneTarget:e.target.value})}/>}<span className="block text-[11px] text-slate-400 mt-1">Con OBS conectado selecciona una escena real; desconectado puedes planificar su nombre y verificarlo más tarde.</span></label>
      <label className="block text-xs text-[#aeb4c1]">Notas para realización<textarea rows={3} className="om06c-field mt-1" value={editing.notes} onChange={e=>setEditing({...editing,notes:e.target.value})}/></label>
      <label className="flex gap-2 items-center text-xs text-slate-200"><input type="checkbox" className="accent-[#245fce]" checked={!!editing.introVideoAttached} onChange={e=>setEditing({...editing,introVideoAttached:e.target.checked})}/>Este segmento requiere un video de intro (asignación de fuente en OBS por separado)</label>
      <div><div className="text-xs text-[#aeb4c1] mb-2">Gráficas previstas · no se activan automáticamente</div><div className="grid grid-cols-2 md:grid-cols-3 gap-1.5">{TYPES.map(type=><label key={type} className="text-[11px] flex items-center gap-2 text-slate-200 rounded-lg bg-[#14161b] border border-white/10 px-2.5 py-1.5"><input type="checkbox" className="accent-[#245fce]" checked={(editing.graphicComponents||[]).includes(type)} onChange={e=>setEditing({...editing,graphicComponents:e.target.checked?[...(editing.graphicComponents||[]),type]:(editing.graphicComponents||[]).filter(t=>t!==type)})}/>{components[type]?.name||type}</label>)}</div>
      {!!Object.keys(customComponents).length && <div className="mt-3 space-y-1.5"><div className="text-xs text-orange-200">Gráficas independientes previstas</div>
      <div className="grid grid-cols-2 gap-1.5">{Object.values(customComponents).map(g=><label key={g.instanceId} className="text-[11px] flex items-center gap-2 text-slate-200 rounded-lg bg-[#14161b] border border-white/10 px-2.5 py-1.5">
        <input type="checkbox" className="accent-[#245fce]" checked={(editing.customGraphicIds||[]).includes(g.instanceId!)} onChange={e=>setEditing({...editing,customGraphicIds:e.target.checked?[...(editing.customGraphicIds||[]),g.instanceId!]:(editing.customGraphicIds||[]).filter(id=>id!==g.instanceId)})}/>{g.name}
      </label>)}</div></div>}
      </div>
      <div role="status" className="text-xs text-amber-200">{blockError}</div>
      <div className="om06c-dialog-footer"><button type="button" className="om06b-btn-secondary" onClick={()=>setEditing(null)}>Cancelar</button><button type="submit" className="om06b-btn-primary">Guardar bloque</button></div>
    </form></div>;
    })()}

    {editEditorial&&<div role="dialog" aria-modal="true" aria-label="Editar guía editorial" className="om06c-dialog-backdrop"><div className="om06c-dialog max-w-3xl"><div className="flex justify-between items-center"><div><h3 className="text-base font-semibold text-white">Editar guía editorial</h3><p className="text-xs text-[#aeb4c1]">Edita el episodio completo; las gráficas permanecen independientes hasta que decidas enviarlas.</p></div><button type="button" className="om06b-btn-secondary" onClick={()=>setEditEditorial(false)} aria-label="Cerrar"><X className="w-4 h-4"/></button></div>
      {([{key:'questions',title:'Preguntas al público'},{key:'phrases',title:'Frases'},{key:'tickerNews',title:'Cinta informativa'}] as {key:Section;title:string}[]).map(section=><div key={section.key} className="space-y-2"><div className="flex items-center justify-between"><h4 className="text-sm font-semibold">{section.title}</h4><button type="button" className="om06b-btn-secondary" onClick={()=>editArray(section.key,'add')}><Plus className="w-3.5 h-3.5"/>Añadir</button></div>{draft[section.key].map((v,i)=><div key={i} className="flex gap-2"><textarea rows={2} aria-label={`${section.title} ${i+1}`} className="om06c-field" value={v} onChange={e=>updateSimple(section.key,i,e.target.value)}/><button type="button" className="om06b-btn-secondary" title="Eliminar" aria-label={`Eliminar ${section.title} ${i+1}`} onClick={()=>editArray(section.key,'remove',i)}><Trash2 className="w-4 h-4"/></button></div>)}</div>)}
      <div className="space-y-2"><div className="flex justify-between items-center"><h4 className="font-semibold text-sm">Versículos</h4><button type="button" className="om06b-btn-secondary" onClick={()=>setDraft(d=>({...d,scriptures:[...d.scriptures,{reference:'',text:'',reflection:''}]}))}>Añadir</button></div>{draft.scriptures.map((s,i)=><div key={i} className="om06c-editorial-item"><input aria-label={`Referencia ${i+1}`} className="om06c-field" placeholder="Referencia" value={s.reference} onChange={e=>setDraft(d=>({...d,scriptures:d.scriptures.map((x,j)=>j===i?{...x,reference:e.target.value}:x)}))}/><textarea aria-label={`Texto ${i+1}`} className="om06c-field" placeholder="Texto" rows={2} value={s.text} onChange={e=>setDraft(d=>({...d,scriptures:d.scriptures.map((x,j)=>j===i?{...x,text:e.target.value}:x)}))}/><textarea aria-label={`Reflexión ${i+1}`} className="om06c-field" placeholder="Reflexión" rows={2} value={s.reflection||''} onChange={e=>setDraft(d=>({...d,scriptures:d.scriptures.map((x,j)=>j===i?{...x,reflection:e.target.value}:x)}))}/><div><button type="button" className="om06b-btn-secondary" onClick={()=>setDraft(d=>({...d,scriptures:d.scriptures.filter((_,j)=>j!==i)}))}>Eliminar versículo</button></div></div>)}</div>
      <div className="space-y-2"><div className="flex justify-between items-center"><h4 className="font-semibold text-sm">Citas</h4><button type="button" className="om06b-btn-secondary" onClick={()=>setDraft(d=>({...d,quotes:[...d.quotes,{quote:'',author:'',context:''}]}))}>Añadir</button></div>{draft.quotes.map((q,i)=><div key={i} className="om06c-editorial-item"><textarea aria-label={`Cita ${i+1}`} className="om06c-field" placeholder="Cita" rows={2} value={q.quote} onChange={e=>setDraft(d=>({...d,quotes:d.quotes.map((x,j)=>j===i?{...x,quote:e.target.value}:x)}))}/><input aria-label={`Autor ${i+1}`} className="om06c-field" placeholder="Autor" value={q.author} onChange={e=>setDraft(d=>({...d,quotes:d.quotes.map((x,j)=>j===i?{...x,author:e.target.value}:x)}))}/><input aria-label={`Contexto ${i+1}`} className="om06c-field" placeholder="Contexto" value={q.context||''} onChange={e=>setDraft(d=>({...d,quotes:d.quotes.map((x,j)=>j===i?{...x,context:e.target.value}:x)}))}/><div><button type="button" className="om06b-btn-secondary" onClick={()=>setDraft(d=>({...d,quotes:d.quotes.filter((_,j)=>j!==i)}))}>Eliminar cita</button></div></div>)}</div>
      <div className="om06c-dialog-footer"><button type="button" className="om06b-btn-secondary" onClick={()=>setEditEditorial(false)}>Cancelar</button><button type="button" className="om06b-btn-primary" onClick={commitEditorial}><Save className="w-3.5 h-3.5"/>Guardar guía</button></div>
    </div></div>}
  </div>;
};
