import React,{useLayoutEffect,useState} from 'react';
import type {GraphicLayer} from '../../types';
import {largestFittingSize} from '../../utils/studioTextFit';

export function TextFitNotice({root,layer,onFit}:{
  root:React.RefObject<HTMLDivElement|null>;layer:GraphicLayer;onFit:(size:number)=>void
}){
  const [result,setResult]=useState<{size:number|null}|null>(null);
  useLayoutEffect(()=>{
    let active=true;
    function measure(){
      if(!active)return;
      const node=root.current?.querySelector<HTMLElement>('[data-stdq-layer="'+CSS.escape(layer.id)+'"]');
      if(!node?.clientWidth||!node.clientHeight){setResult(null);return;}
      const style=getComputedStyle(node);
      const size=parseFloat(style.fontSize);
      // Centered flex text can overflow equally above and below the box.
      // Measure from the start edge, in local CSS pixels, independent of zoom.
      const probe=node.cloneNode(true) as HTMLElement;
      probe.removeAttribute('data-stdq-layer');
      probe.setAttribute('aria-hidden','true');
      Object.assign(probe.style,{visibility:'hidden',pointerEvents:'none',alignItems:'flex-start',justifyContent:'flex-start',rotate:'none',transform:'none'});
      node.after(probe);
      try{
        const fit=largestFittingSize(size,px=>{
          probe.style.fontSize=px+'px';
          return probe.scrollHeight<=probe.clientHeight&&probe.scrollWidth<=probe.clientWidth;
        });
        setResult({size:fit===size?0:fit});
      }finally{probe.remove();}
    }
    measure();
    document.fonts.ready.then(measure);
    document.fonts.addEventListener('loadingdone',measure);
    return ()=>{active=false;document.fonts.removeEventListener('loadingdone',measure);};
  },[root,layer]);
  if(!result||result.size===0)return null;
  return <div role="status" className="text-xs text-amber-300 space-y-2">
    <p>El texto se recorta. Amplía la caja{result.size===null?' o acorta el texto.':' o reduce la fuente.'}</p>
    {result.size!==null&&<button type="button" className="rounded-lg border border-white/10 px-3 py-2" onClick={()=>onFit(result.size!)}>Ajustar a {result.size} px</button>}
  </div>;
}
