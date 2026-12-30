import type {EditorialComponentConfig} from '../types/index.ts';
import {editableTemplateLayersFor} from './graphicLayers.ts';
import {isLocked} from './workspaceEditing.ts';

export type InspectorKind='text'|'shape'|'image'|'element'|'mixed'|'graphic';
/** Only certified registry IDs and actual layer data determine inspector context. */
export function inspectorContext(config:EditorialComponentConfig, ids:string[]){
 const originals=editableTemplateLayersFor(config);
 const entries=Array.from(new Set(ids)).flatMap(id=>{
  const layer=config.layers?.find(l=>l.id===id);
  const template=originals.find(l=>l.id===id);
  if(!layer&&!template)return [];
  let kind:Exclude<InspectorKind,'mixed'|'graphic'>=layer?.kind??'element';
  if(!layer){
   if(id==='brand-logo'||(config.type==='logo-bug'&&id==='logo'))kind='image';
   else if(template?.contentKey||id==='countdown-digits'||(config.type==='ticker'&&id==='headline')||(config.type==='social-pill'&&id==='headline'))kind='text';
   else if(id==='status-dot'||(config.type==='banner'&&id==='accent'))kind='shape';
  }
  return [{id,kind,name:layer?.name??template!.label,custom:!!layer,locked:isLocked(config,id),editableText:layer?.kind==='text'||!!(template?.contentKey&&typeof config.content[template.contentKey]==='string')}];
 });
 const editable=entries.filter(e=>!e.locked);
 const kinds=new Set(entries.map(e=>e.kind));
 const kind:InspectorKind=!entries.length?'graphic':kinds.size===1?entries[0].kind:'mixed';
 return {entries,editable,kind,name:entries.length===1?entries[0].name:entries.length>1?`${entries.length} capas`:config.name,
  single:entries.length===1,locked:entries.length>0&&!editable.length,
  canEditText:entries.length===1&&entries[0].editableText&&!entries[0].locked,
  canDuplicate:editable.some(e=>e.custom),
 };
}
export const inspectorKindLabel:Record<InspectorKind,string>={graphic:'Gráfica completa',text:'Texto',shape:'Forma',image:'Imagen',element:'Elemento de plantilla',mixed:'Selección mixta'};
