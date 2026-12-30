import type {EditorialComponentConfig} from '../types/index.ts';
import {componentMotionProps} from './animationEngine.ts';
import {normalizeLayerMotion} from './layerTimeline.ts';

// Local rehearsal only. OBS visibility is always controlled independently.
export function rehearsalTimes(config:EditorialComponentConfig) {
  const a=config.animation;
  const transition=componentMotionProps(a).transition;
  const delay=Math.max(0,a.delayMs);
  const entry=Math.round(Math.max(0,transition.duration ?? a.entryDurationMs/1000)*1000);
  let last=delay+entry;
  if(a.staggerWords||a.preset==='stagger-fade-up'){
    last=Math.max(last,delay+Math.max(150,Math.min(2000,a.entryDurationMs))+300);
  }
  for(const layer of [...Object.values(config.layerOverrides??{}),...(config.layers??[])]){
    if(!layer?.motion)continue;
    const m=normalizeLayerMotion(layer.motion);
    if(m.effect!=="none")last=Math.max(last,m.delayMs+m.entryMs+(m.holdMs>0?m.holdMs+m.exitMs:0));
  }
  const untilExit=last+1400;
  const exit=Math.max(50,a.exitDurationMs);
  return {delay,entry,hold:untilExit-delay-entry,untilExit,exit,total:untilExit+exit};
}
