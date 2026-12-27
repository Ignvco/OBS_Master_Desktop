import test from 'node:test';
import assert from 'node:assert/strict';
import {shapePresets,safeShapeStyle} from '../utils/creativeStyles.ts';
import {updateSelectionProperty} from '../utils/studioPresets.ts';
import {uploadLogo} from '../services/logoUpload.ts';
import type {EditorialComponentConfig} from '../types/index.ts';

test('Las máscaras conservan encuadre, transparencia y capas bloqueadas',()=>{
  const image={kind:'image',imageFit:'cover',imagePosition:'left',opacity:.65,assetUrl:'/api/station/media/example.png'};
  const config={type:'lower-third',layers:[{...image,id:'a'},{...image,id:'b',locked:true}]} as EditorialComponentConfig;
  for(const {value} of shapePresets){
    const {layers}=updateSelectionProperty(config,['a','b'],'shapePreset',value);
    assert.deepEqual(layers![0],{...config.layers![0],shapePreset:value});
    assert.deepEqual(layers![1],config.layers![1]);
    const style=safeShapeStyle(layers![0]);
    if(value==='rectangle')assert.equal(style.clipPath,undefined);
    else assert.ok(style.clipPath||style.borderRadius);
  }
});
test('Logo rechaza tipo incompatible y más de 4 MiB antes del envío',async()=>{
  await assert.rejects(uploadLogo(new File(['x'],'x.svg',{type:'image/svg+xml'})),/PNG/);
  await assert.rejects(uploadLogo(new File([new Uint8Array(4194305)],'x.png',{type:'image/png'})),/4 MB/);
});
