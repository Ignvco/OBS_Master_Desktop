import React,{useLayoutEffect,useState} from 'react';
import type {EditorialComponentConfig} from '../../types';
import {largestFittingSize} from '../../utils/studioTextFit';

// Only measure the editor. Never change an on-air layout in response to a resize.
export function HeadlineFit({canvas,config,onFit}:{
  canvas:React.RefObject<HTMLDivElement|null>;
  config:EditorialComponentConfig;
  onFit:(size:number)=>void;
}){
  const [size,setSize]=useState<number|null>(0);
  const locked=config.layerOverrides?.headline?.locked;
  useLayoutEffect(()=>{
    const frame=canvas.current?.querySelector<HTMLElement>('[data-stdq-stacking]');
    const selector='[data-stdq-layer="headline"]';
    const title=frame?.querySelector<HTMLElement>(selector);
    if(!frame||!title||config.type==='ticker'){setSize(0);return;}
    let active=true;
    const measure=()=>{
      if(!active)return;
      if(!title.clientWidth||!title.textContent?.trim()){setSize(0);return;}
      const copy=frame.cloneNode(true) as HTMLElement;
      const target=copy.querySelector<HTMLElement>(selector)!;
      copy.setAttribute('aria-hidden','true');
      Object.assign(copy.style,{position:'absolute',left:'0',top:'0',visibility:'hidden',pointerEvents:'none'});
      // The clone must not appear in the editor's selection model.
      copy.querySelectorAll('[data-stdq-layer]').forEach(e=>e.removeAttribute('data-stdq-layer'));
      frame.after(copy);
      try{
        const current=parseFloat(getComputedStyle(title).fontSize);
        const fit=largestFittingSize(current,px=>{
          target.style.fontSize=px+'px';
          for(let el:HTMLElement|null=target;el&&el!==copy;el=el.parentElement){
            const s=getComputedStyle(el);
            if(el.clientWidth&&s.overflowX!=='visible'&&el.scrollWidth>el.clientWidth+1)return false;
            if(el.clientHeight&&s.overflowY!=='visible'&&el.scrollHeight>el.clientHeight+1)return false;
          }
          return true;
        });
        setSize(fit===current?0:fit);
      }finally{copy.remove();}
    };
    const resize=new ResizeObserver(measure);
    resize.observe(title);
    const changes=new MutationObserver(measure);
    changes.observe(title,{childList:true,characterData:true,subtree:true});
    document.fonts.ready.then(measure);
    document.fonts.addEventListener('loadingdone',measure);
    return ()=>{active=false;resize.disconnect();changes.disconnect();document.fonts.removeEventListener('loadingdone',measure);};
  },[canvas,config]);
  if(size===0)return null;
  return <div role="status" className="px-4 py-2 text-xs text-amber-300" data-headline-warning="">
    El titular se recorta. {locked?'La capa está bloqueada.':size===null||size<12?'Acorta el texto o amplía la caja.':
    <button type="button" className="underline" onClick={()=>onFit(size)}>Ajustar titular a {size} px</button>}
  </div>;
}
