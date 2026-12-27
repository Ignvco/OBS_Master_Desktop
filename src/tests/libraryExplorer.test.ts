import test from 'node:test';
import assert from 'node:assert/strict';
import { exploreAssets } from '../utils/libraryExplorer.ts';
import type { MediaAsset } from '../types/index.ts';

const assets: MediaAsset[] = [
  { id:'a', name:'Zócalo', type:'image', url:'/a', uploadedAt:'2026-01-01', tags:['Señal'], sizeBytes:48 },
  { id:'b', name:'Audio', type:'audio', url:'/b', uploadedAt:'2026-01-03', notes:'Música local', isMissing:true },
  { id:'c', name:'Intro', type:'video', url:'/c', uploadedAt:'2026-01-02', sizeBytes:80 },
];
const ids = (rows: MediaAsset[]) => rows.map(row => row.id);

test('OM09D: combines type, text and episode links without changing the catalog', () => {
  const before = structuredClone(assets);
  assert.deepEqual(ids(exploreAssets(assets, ' SEÑAL ', 'image', 'linked', 'recent', ['a','b'])), ['a']);
  assert.deepEqual(exploreAssets(assets, 'señal', 'image', 'linked', 'name', ['b']), []);
  assert.deepEqual(ids(exploreAssets(assets, 'música', 'all', 'missing', 'size', [])), ['b']);
  assert.deepEqual(assets, before);
});

test('OM09D: sort Spanish labels, dates and sizes with missing metadata', () => {
  const sorted = (sort: 'recent'|'name'|'size') => ids(exploreAssets(assets,'','all','all',sort,[]));
  assert.deepEqual(sorted('size'), ['c','a','b']);
  assert.deepEqual(sorted('name'), ['b','c','a']);
  assert.deepEqual(sorted('recent'), ['b','c','a']);
  assert.deepEqual(ids(assets), ['a','b','c']);
});
