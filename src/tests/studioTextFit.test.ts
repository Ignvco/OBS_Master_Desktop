import test from 'node:test';
import assert from 'node:assert/strict';
import {largestFittingSize} from '../utils/studioTextFit.ts';

test('Ajustar conserva tamaños que caben y encuentra el máximo entero inferior',()=>{
  assert.equal(largestFittingSize(24.5,n=>n<=25),24.5);
  for(let limit=8;limit<600;limit++)assert.equal(largestFittingSize(600,n=>n<=limit),limit);
});
test('Una caja demasiado pequeña no fuerza valores ilegibles',()=>{
  assert.equal(largestFittingSize(34,n=>n<8),null);
  assert.equal(largestFittingSize(NaN,()=>true),null);
});
