import test from 'node:test';
import assert from 'node:assert/strict';
import { graphicState, inFilter, intentMatches, normalizeSearch } from '../utils/liveCatalog.ts';

const graphic = {type:'lower-third' as const, name:'Lower', visibleInOBS:true};
const source = {id:'1',name:'Lower',type:'browser_source',enabled:true,locked:false};
const state = (sources=[source], connected=true, program=true, pending=false) =>
  graphicState(graphic,sources,'',connected,program,pending);

test('En Program requiere fuente activa y HTML publicado visible',()=>{
  assert.equal(state().live,true);
  assert.equal(state([{...source,enabled:false}]).live,false);
  assert.equal(graphicState({...graphic,visibleInOBS:false},[source],'',true,true,false).live,false);
  assert.equal(inFilter(state(),'ready',false),false);
});
test('Sin conexión, Program o vínculo único se requiere revisión',()=>{
  for(const row of [state([],true),state([source],false),state([source],true,false),state([source,{...source,id:'2'}])]){
    assert.equal(row.live,false);
    assert.equal(inFilter(row,'review',false),true);
    assert.equal(inFilter(row,'ready',true),false);
  }
});
test('Preparadas excluye operaciones pendientes y respeta favoritas',()=>{
  const disabled = [{...source,enabled:false}];
  assert.equal(inFilter(state(disabled),'ready',false),true);
  assert.equal(inFilter(state(disabled,true,true,true),'ready',true),false);
  assert.equal(inFilter(state(),'favorites',false),false);
  assert.equal(inFilter(state(),'favorites',true),true);
});
test('Buscar sin tildes ni distinción de mayúsculas',()=>{
  assert.equal(normalizeSearch('  CAPÍTULO de hoy '),'capitulo de hoy');
});
test('Retirar no puede convertirse en Mostrar ni apuntar a otro Program',()=>{
  const intent = {scene:'A',visible:true};
  assert.equal(intentMatches(intent,'A',true),true);
  assert.equal(intentMatches(intent,'B',true),false);
  assert.equal(intentMatches(intent,'A',false),false);
});
