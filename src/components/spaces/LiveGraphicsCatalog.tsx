import React, { useEffect, useRef, useState } from 'react';
import { Eye, EyeOff, Star, Search, List, LayoutGrid, Pencil, Info, RotateCcw, Link2, X } from 'lucide-react';
import type { CountdownState, EditorialComponentConfig, OBSSceneSource } from '../../types';
import { catalogText, filters, graphicState, inFilter, normalizeSearch, type Filter, type GraphicIntent } from '../../utils/liveCatalog';
import { GraphicComponentRenderer } from '../overlays/GraphicComponentRenderers';
import css from './liveCatalog.css?inline';

interface Props {
  items: {id:string; label:string; config:EditorialComponentConfig; linked:string}[];
  sources: OBSSceneSource[];
  scene?: string;
  connected: boolean;
  countdown: CountdownState;
  pending: string[];
  locked: boolean;
  onEdit: (id:string)=>void;
  onReplay: (id:string,source?:string)=>void;
  onToggle: (id:string,source:string,intent:GraphicIntent)=>void;
  onLink: (id:string,name:string)=>void;
  onCreate: (id:string,scene:string)=>Promise<void>;
}

const Thumbnail = React.memo(function Thumbnail({config,countdown}: Pick<Props,'countdown'> & {config:EditorialComponentConfig}) {
  const ref = useRef<HTMLDivElement>(null);
  const [scale,setScale] = useState(0);
  const [visible,setVisible] = useState(false);
  const width = config.geometry.width || 1920, height = config.geometry.height || 1080;
  useEffect(()=>{
    const target = ref.current!;
    const resize = new ResizeObserver(([{contentRect:r}])=>{
      setScale(Math.max(0, Math.min((r.width-16)/width,(r.height-10)/height,1)));
    });
    const observer = new IntersectionObserver(([entry])=>setVisible(entry.isIntersecting),{rootMargin:'90px'});
    resize.observe(target);
    observer.observe(target);
    return ()=>{resize.disconnect();observer.disconnect();};
  },[width,height]);
  return <div ref={ref} className="lc-thumb" aria-hidden="true" inert>
    {visible && scale>0 && <div style={{width,height,transform:`translate(-50%,-50%) scale(${scale})`}}>
      <GraphicComponentRenderer config={config} countdown={countdown} isCanvasPreview />
    </div>}
  </div>;
});

const defaults = ['lower-third','banner','question','logo-bug','ticker'];
function readFavorites():string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem('om-live-favorites') || 'null');
    if(Array.isArray(value) && value.every(v=>typeof v==='string')) return value;
  } catch { /* Use the default selection when storage is unavailable. */ }
  return defaults;
}

export function LiveGraphicsCatalog({items,sources,scene,connected,countdown,pending,locked,onEdit,onReplay,onToggle,onLink,onCreate}:Props) {
  const [favorites,setFavorites] = useState(readFavorites);
  const [filter,setFilter] = useState<Filter>('all');
  const [query,setQuery] = useState('');
  const [linking,setLinking] = useState(false);
  const [creating,setCreating] = useState('');
  const [detail,setDetail] = useState('');
  const [list,setList] = useState(()=>{try{return localStorage.getItem('om-live-view')==='list';}catch{return false;}});
  const grid = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  useEffect(()=>{
    try {
      localStorage.setItem('om-live-favorites',JSON.stringify(favorites));
      localStorage.setItem('om-live-view',list?'list':'cards');
    } catch { /* Preferences remain usable in memory. */ }
  },[favorites,list]);
  useEffect(()=>{ if(grid.current) grid.current.scrollTop=0; },[filter,query,scene,list,linking]);

  const rows = items.map(item=>{
    const {config,id,label,linked} = item;
    const state = graphicState(config,sources,linked,connected,!!scene,pending.includes(id));
    const text = catalogText(config);
    const terms = normalizeSearch([label,config.name,state.source?.name,...text].join(' '));
    return {...item,...state,terms,excerpt:text[0],favorite:favorites.includes(id)};
  });
  const active = rows.filter(row=>row.live);
  const matches = (key:Filter)=>rows.filter(row=>inFilter(row,key,row.favorite));
  const results = matches(filter).filter(r=>r.terms.includes(normalizeSearch(query)));
  const busy = locked || pending.length>0 || !!creating;
  function reset(){setQuery('');setFilter('all');search.current?.focus();}
  function toggle(row:typeof rows[number]){
    if(!row.source || !scene || busy || linking) return;
    onToggle(row.id,row.source.name,{scene,visible:row.live});
  }

  return <section className="om07-panel om07-catalog lc" aria-label="Gráficas del programa">
    <style data-live-catalog="">{css}</style>
    <div className="om07-catalog-head">
      <h2>Gráficas del programa</h2>
      <button type="button" onClick={()=>{setLinking(!linking);setDetail('');}} aria-expanded={linking}>
        <Link2 size={14}/>{linking?'Cerrar vínculos':'Vínculos OBS'}
      </button>
    </div>
    <div className="lc-live" aria-label="Gráficas visibles en Program">
      <strong>En Program</strong>
      <span role="status">{!connected || !scene ? 'Sin verificar' : pending.length ? 'Actualizando…' : active.length || 'Sin gráficas visibles'}</span>
      {active.map(row=><button key={row.id} disabled={busy||linking} onClick={()=>toggle(row)}
        aria-label={'Retirar de Program '+row.label} title={'Retirar '+row.label}>
        <span>{row.label}</span><EyeOff size={14}/></button>)}
    </div>
    <div className="lc-filters" role="group" aria-label="Filtrar gráficas">
      {(Object.keys(filters) as Filter[]).map(key=><button key={key} aria-pressed={filter===key}
        onClick={()=>setFilter(key)}>{filters[key]} <span>{matches(key).length}</span></button>)}
    </div>
    <div className="lc-tools">
      <label><Search size={15}/><input ref={search} type="search" aria-label="Buscar gráfica" placeholder="Buscar gráfica" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <div role="group" aria-label="Vista del catálogo">
        <button aria-pressed={!list} onClick={()=>setList(false)}><LayoutGrid size={14}/>Tarjetas</button>
        <button aria-pressed={list} onClick={()=>setList(true)}><List size={15}/>Lista</button>
      </div>
    </div>
    {linking && <p className="om07-warn">Vínculos por escena · {scene || 'Sin Program'}. La emisión de tarjetas está deshabilitada durante la asignación.</p>}
    <div ref={grid} className={'lc-grid'+(list?' lc-list':'')} role="region" aria-label={`Catálogo de emisión · ${results.length} gráficas`}>
      {results.map(row=>{
        const {id,label,config,linked,source,live,favorite,status,excerpt} = row;
        return <article className="lc-item" key={id} data-graphic={id} data-live={live} aria-label={label}>
          <div className="lc-image">
            <Thumbnail config={config} countdown={countdown}/>
            <button className="lc-star" aria-label={'Favorita '+label} aria-pressed={favorite}
              title={favorite?'Quitar de favoritas':'Añadir a favoritas'}
              onClick={()=>{
                if(filter==='favorites' && favorite) search.current?.focus();
                setFavorites(old=>old.includes(id)?old.filter(i=>i!==id):[...old,id]);
              }}><Star size={15} fill={favorite?'currentColor':'none'}/></button>
          </div>
          <div className="lc-caption">
            <strong title={config.name}>{label}</strong>
            <small className={source?'':'om07-warn'}>{status}</small>
            {list && excerpt && <span title={excerpt}>{excerpt}</span>}
          </div>
          <div className="lc-actions">
            {!linking && <button className="lc-toggle" disabled={!source||busy} aria-label={(live?'Retirar ':'Mostrar ')+label}
              title={source ? source.name+' · '+scene : status} onKeyDown={e=>{if(e.repeat)e.preventDefault();}}
              onClick={()=>toggle(row)}>
              {live?<EyeOff size={14}/>:<Eye size={14}/>}{row.pending?'Aplicando…':live?'Retirar':'Mostrar'}
            </button>}
            <button aria-label={'Editar '+label} title="Editar borrador" onClick={()=>onEdit(id)}><Pencil size={14}/></button>
            <button aria-label={'Detalles '+label} title="Detalles" aria-expanded={detail===id}
              onClick={()=>setDetail(detail===id?'':id)}><Info size={15}/></button>
          </div>
          {detail===id && <div className="lc-detail">
            <strong>{config.name}</strong>
            {excerpt && <p>{excerpt}</p>}
            <p>Fuente OBS · {source?.name||'Sin vínculo válido'}</p>
            <p>{config.animation.preset} · {config.animation.entryDurationMs} / {config.animation.exitDurationMs} ms · {config.layers?.length??0} capas libres</p>
            <button disabled={!live||busy||linking} onClick={()=>onReplay(id,source?.name)}><RotateCcw size={14}/>Repetir animación</button>
          </div>}
          {linking && <div className="lc-link">
            <select aria-label={'Fuente OBS para '+label} value={linked||''} disabled={!connected||!scene||busy} onChange={e=>onLink(id,e.target.value)}>
              <option value="">Detección automática</option>
              {linked&&!sources.some(s=>s.name===linked)&&<option value={linked} disabled>Vínculo perdido · {linked}</option>}
              {sources.map(s=><option key={s.id} value={s.name}>{s.name}</option>)}
            </select>
            {config.instanceId && !linked && !source && !row.ambiguous && connected && scene &&
              <button disabled={busy} onClick={async()=>{
                if(!window.confirm(`¿Crear una fuente Browser Source para «${config.name}» en la escena «${scene}»? La fuente quedará DESACTIVADA.`))return;
                setCreating(id);
                try{await onCreate(id,scene);}
                catch(err){window.alert(err instanceof Error?err.message:'No se pudo crear la fuente.');}
                finally{setCreating('');}
              }}>{creating===id?'Creando…':'Crear fuente OBS'}</button>}
          </div>}
        </article>;
      })}
      {!results.length && <div className="lc-empty" role="status">Sin resultados <button onClick={reset}><X size={14}/>Limpiar filtros</button></div>}
    </div>
  </section>;
}
