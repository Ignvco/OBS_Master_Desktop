import assert from 'node:assert/strict';
import test from 'node:test';
import {inspectorContext} from '../utils/inspectorContext.ts';
import {updateSelectionProperty} from '../utils/studioPresets.ts';
import type {EditorialComponentConfig} from '../types/index.ts';

import {makeGraphicLayer} from '../utils/graphicLayers.ts';

const config:EditorialComponentConfig = {
  id:'lower-third',visibleInOBS:false,updatedAt:'2026-12-27T00:00:00Z',
  font:{family:'Plus Jakarta Sans',size:36,weight:700,lineHeight:1.1,letterSpacing:0,color:'#FFFFFF',textTransform:'none',align:'left'},
  geometry:{x:0,y:0,width:900,height:120,scale:1,rotation:0,opacity:1,borderRadius:0,borderWidth:0,borderColor:'#FFFFFF',backgroundColor:'#000000',boxShadow:'none',padding:10},
  animation:{preset:'apple-spring',entryDurationMs:300,exitDurationMs:200,delayMs:0,easing:'linear',staggerWords:false,direction:'none',loopPulse:false},
  type:'lower-third', name:'Rótulo',content:{name:'Nombre'},
  layers:[{...makeGraphicLayer('image'),id:'a',name:'Foto'},{...makeGraphicLayer('shape'),id:'b',name:'Barra',locked:true}],
  layerOverrides:{subtitle:{locked:true}}
};

test('La selección ignora claves obsoletas y repetidas',()=>{
  assert.equal(inspectorContext(config,['stale']).kind,'graphic');
  const text=inspectorContext(config,['headline','headline']);
  assert.equal(text.canEditText,true);
  assert.equal(text.name,'Conductor');
});
test('El inspector distingue imágenes, formas y texto de plantilla',()=>{
  assert.equal(inspectorContext(config,['a']).kind,'image');
  assert.equal(inspectorContext(config,['b']).kind,'shape');
  assert.equal(inspectorContext(config,['headline']).kind,'text');
});
test('Las operaciones comunes de selección mixta preservan ambos tipos de bloqueo',()=>{
  const ids=['a','b','subtitle'];
  const context=inspectorContext(config,ids);
  assert.equal(context.kind,'mixed');
  assert.deepEqual(context.editable.map(e=>e.id),['a']);
  assert.equal(inspectorContext(config,['b','subtitle']).locked,true);
  const patch=updateSelectionProperty(config,ids,'opacity',0.4);
  assert.equal(patch.layers?.[0].opacity,0.4);
  assert.deepEqual(patch.layers?.[1],config.layers?.[1]);
  assert.deepEqual(patch.layerOverrides,config.layerOverrides);
});
