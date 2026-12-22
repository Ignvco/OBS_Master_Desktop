import test from 'node:test';
import assert from 'node:assert/strict';
import {clockAction} from '../utils/liveClock.ts';
const idle={durationSeconds:600,remainingSeconds:600,isPaused:false,isRunning:false};
test('En vivo inicia la duración seleccionada y respeta el último preset al finalizar',()=>{
  assert.equal(clockAction(idle).seconds,600);
  assert.equal(clockAction({...idle,remainingSeconds:0}).seconds,600);
});
test('Pausa y reanudación conservan la cuenta compartida',()=>{
  assert.deepEqual(clockAction({...idle,isRunning:true}),{label:'Pausar',seconds:null});
  assert.deepEqual(clockAction({...idle,isPaused:true,remainingSeconds:83}),{label:'Reanudar',seconds:null});
});
