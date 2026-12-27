import type {MediaAsset} from '../types/index.ts';
export type ResourceFilter='all'|MediaAsset['type'];
export type ResourceStatus='all'|'linked'|'missing';
export type ResourceSort='recent'|'name'|'size';
export function exploreAssets(assets:MediaAsset[], search:string, type:ResourceFilter, status:ResourceStatus, sort:ResourceSort, linkedIds:string[]){
 const links = new Set(linkedIds);
 const query=search.trim().toLocaleLowerCase('es');
 return assets.filter(a=>(type==='all'||a.type===type)&&(status==='all'||(status==='linked'?links.has(a.id):!!a.isMissing))&&
  `${a.name} ${a.type} ${(a.tags||[]).join(' ')} ${a.notes||''}`.toLocaleLowerCase('es').includes(query))
  .sort((a,b)=>sort==='name'?a.name.localeCompare(b.name,'es'):sort==='size'?(b.sizeBytes??0)-(a.sizeBytes??0):((Date.parse(b.uploadedAt)||0)-(Date.parse(a.uploadedAt)||0)));
}

export const ASSETS_PER_PAGE = 48;

export function assetPage(results: MediaAsset[], requested: number) {
  const pages = Math.max(1, Math.ceil(results.length / ASSETS_PER_PAGE));
  const page = Math.max(1, Math.min(requested, pages));
  const start = (page - 1) * ASSETS_PER_PAGE;
  return { page, pages, items: results.slice(start, start + ASSETS_PER_PAGE) };
}
