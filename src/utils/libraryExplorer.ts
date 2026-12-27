import type {MediaAsset} from '../types/index.ts';
export type ResourceFilter='all'|MediaAsset['type'];
export type ResourceStatus='all'|'linked'|'missing';
export type ResourceSort='recent'|'name'|'size';
export function exploreAssets(assets:MediaAsset[], search:string, type:ResourceFilter, status:ResourceStatus, sort:ResourceSort, linkedIds:string[]){
 const query=search.trim().toLocaleLowerCase('es');
 return assets.filter(a=>(type==='all'||a.type===type)&&(status==='all'||(status==='linked'?linkedIds.includes(a.id):!!a.isMissing))&&
  `${a.name} ${a.type} ${(a.tags||[]).join(' ')} ${a.notes||''}`.toLocaleLowerCase('es').includes(query))
  .sort((a,b)=>sort==='name'?a.name.localeCompare(b.name,'es'):sort==='size'?(b.sizeBytes??0)-(a.sizeBytes??0):((Date.parse(b.uploadedAt)||0)-(Date.parse(a.uploadedAt)||0)));
}
