import test from 'node:test';
import assert from 'node:assert/strict';
import {rehearsalTimes} from '../utils/studioPreview.ts';
import {layerMotionFrames,normalizeLayerMotion} from '../utils/layerTimeline.ts';
import type {EditorialComponentConfig} from '../types/index.ts';

const config=(preset:string)=>({animation:{preset,entryDurationMs:500,delayMs:100,exitDurationMs:250}} as EditorialComponentConfig);
test('El ensayo respeta el factor de Cinematic Slide y la salida',()=>{
  assert.deepEqual(rehearsalTimes(config('cinematic-slide')),{entry:550,delay:100,hold:1400,untilExit:2050,exit:250,total:2300});
});
test('Las capas tardías usan los tiempos del renderizador, incluso sin salida automática',()=>{
  for(const holdMs of [0,1200]){
    const motion=normalizeLayerMotion({effect:'fade',delayMs:3000,holdMs});
    const frames=layerMotionFrames(motion)!;
    const c=config('apple-spring');
    c.layerOverrides={headline:{motion}};
    assert.equal(rehearsalTimes(c).untilExit,frames.delay+frames.duration+1400);
  }
});
test('Entrada escalonada reserva cuatro pasos y una capa sin efecto no retrasa la salida',()=>{
  const c=config('stagger-fade-up');
  c.layerOverrides={headline:{motion:normalizeLayerMotion({effect:'none',delayMs:9000})}};
  assert.equal(rehearsalTimes(c).untilExit,2300);
});
