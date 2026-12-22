import React, { useRef } from 'react';
import { Clock, ListOrdered, Pause, Play, RotateCcw, X, ChevronDown } from 'lucide-react';
import type { CountdownState, RundownBlock } from '../../types';
import { formatTime } from '../../utils/animationEngine';
import { clockAction } from '../../utils/liveClock';

interface Props {
  blocks: RundownBlock[];
  clock: CountdownState;
  start: (seconds:number)=>void;
  pause: ()=>void;
  reset: ()=>void;
}
const labels = {pending:'Pendiente',preview:'Preview','on-air':'Marcado al aire',completed:'Completado'};

export function LiveRunTools({blocks,clock,start,pause,reset}:Props) {
  const presets = useRef<HTMLDivElement>(null);
  const action = clockAction(clock);
  const running = action.label === 'Pausar';
  const label = action.label + ' cuenta regresiva';
  const options = [3,5,10].map(m=>
    <button type="button" key={m} aria-label={'Iniciar '+m+' minutos'} title={'Iniciar '+m+' minutos'}
      onClick={()=>{presets.current?.hidePopover();start(m*60);}}>{m}m</button>);
  return <>
    <button type="button" className="lr-open" popoverTarget="lr-rundown" aria-label="Escaleta" title="Escaleta del episodio" aria-haspopup="dialog">
      <ListOrdered size={16}/><span>Escaleta</span>
    </button>
    <div className="lr-sheet" id="lr-rundown" popover="auto" role="dialog" aria-labelledby="lr-title"
      onToggle={event=>{
        if (event.newState === "open") {
          event.currentTarget.scrollTop = 0;
          event.currentTarget.querySelector("button")?.focus({preventScroll:true});
        }
      }}>
      <div className="lr-heading">
        <div><h2 id="lr-title">Escaleta del episodio</h2><p>Solo lectura · Los estados son editoriales y no confirman la señal de Program.</p></div>
        <button type="button" popoverTarget="lr-rundown" popoverTargetAction="hide" aria-label="Cerrar escaleta"><X size={17}/></button>
      </div>
      <ol tabIndex={0} aria-label="Bloques del episodio">
        {blocks.map(b=><li key={b.id} data-block={b.id}>
          <div><strong>{b.timePlanned}</strong><small>Dur. {formatTime(b.durationSeconds)}</small></div>
          <div><strong>{b.title}</strong><small>{b.notes || b.presenter}</small></div>
          <span data-status={b.status}>{labels[b.status]}</span>
        </li>)}
      </ol>
      {!blocks.length && <p>Este episodio aún no tiene bloques.</p>}
    </div>
    <div className="lr-clock" role="group" aria-label="Cuenta regresiva compartida con Inicio" data-mode={running?'running':clock.isPaused?'paused':'idle'}>
      <Clock size={15}/><strong role="timer" title="Cuenta regresiva compartida con Inicio">{formatTime(clock.remainingSeconds)}</strong>
      <button type="button" aria-label={label} title={label} onClick={()=>action.seconds===null?pause():start(action.seconds)}>
        {running?<Pause size={15}/>:<Play size={15}/>}
      </button>
      <div className="lr-inline">{options}</div>
      <button type="button" className="lr-more" popoverTarget="lr-options" aria-label="Duraciones de cuenta regresiva"><ChevronDown size={15}/></button>
      <div id="lr-options" ref={presets} popover="auto">{options}</div>
      <button type="button" aria-label="Reiniciar cuenta regresiva" title="Reiniciar cuenta regresiva" onClick={reset}><RotateCcw size={15}/></button>
    </div>
  </>;
}
