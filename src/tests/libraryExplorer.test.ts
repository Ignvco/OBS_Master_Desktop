import test from 'node:test';
import assert from 'node:assert/strict';
import { assetPage, exploreAssets } from '../utils/libraryExplorer.ts';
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

test('OM09E: every asset remains reachable and a shortened last page is safe', () => {
  const rows = Array.from({ length: 2000 }, (_, i) => ({ ...assets[0], id: String(i) }));
  const { pages } = assetPage(rows, 1);
  assert.equal(pages, 42);
  assert.deepEqual(ids(Array.from({ length: pages }, (_, i) => assetPage(rows, i+1).items).flat()), ids(rows));
  assert.equal(assetPage(rows.slice(0, 48), 2).page, 1);
  assert.deepEqual(assetPage([], 5).items, []);
});
