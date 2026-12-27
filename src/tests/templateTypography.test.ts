import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeTemplateStyle,templateLayerProps} from '../utils/graphicLayers.ts';

const text={fontSize:48,fontWeight:800,fontFamily:'Space Grotesk',letterSpacing:2,lineHeight:1.3,color:'#ffffff',textAlign:'center' as const};

test('A missing layer style preserves template typography',()=>{
  const props=templateLayerProps({},'headline');
  const out=mergeTemplateStyle(text,props.style);
  for(const [key,value] of Object.entries(text))assert.equal(Reflect.get(out,key),value);
  assert.equal(out.position,'relative');
});
test('Explicit headline values win without erasing unrelated settings',()=>{
  const props=templateLayerProps({layerOverrides:{headline:{fontSize:24,letterSpacing:0,opacity:0,color:'#000000',hidden:true}}},'headline');
  const out=mergeTemplateStyle(text,props.style);
  assert.equal(out.fontSize,24);assert.equal(out.letterSpacing,'0px');assert.equal(out.opacity,0);
  assert.equal(out.display,'none');assert.equal(out.color,'#000000');assert.equal(out.lineHeight,1.3);
  assert.equal(text.fontSize,48);
});
