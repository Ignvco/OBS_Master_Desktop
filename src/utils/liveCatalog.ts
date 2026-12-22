import type { EditorialComponentConfig, OBSSceneSource } from '../types';
import { matchingLiveSources } from './liveSources.ts';

export const filters = {
  all: 'Catálogo', favorites: 'Favoritas', ready: 'Preparadas',
  review: 'Revisar', live: 'En Program'
} as const;
export type Filter = keyof typeof filters;

export function normalizeSearch(text: string) {
  return text.toLocaleLowerCase('es').normalize('NFD').replace(/\p{M}/gu, '').trim();
}

export function catalogText(config: Pick<EditorialComponentConfig,'content'|'layers'>) {
  const fields = ['name','role','title','subtitle','phrase','headline','question','verse','reference',
    'quote','author','text','message','label','handle','username','instructions','items','news','instagram','youtube'];
  const values = fields.flatMap(key => config.content[key] ?? []);
  const layers = config.layers?.filter(l => l.kind === 'text' && !l.hidden).map(l => l.text) || [];
  return [...layers,...values].filter((v):v is string => typeof v === 'string' && !!v.trim());
}

export function graphicState(config: Pick<EditorialComponentConfig,'name'|'instanceId'|'type'|'visibleInOBS'>,
  sources: OBSSceneSource[], linked: string, connected: boolean, hasProgram: boolean, pending: boolean) {
  const matches = connected && hasProgram ? matchingLiveSources(sources,config,config.type,linked) : [];
  const source = matches.length === 1 ? matches[0] : undefined;
  const live = !!source?.enabled && config.visibleInOBS;
  const status = !connected ? 'OBS desconectado' : !hasProgram ? 'Sin escena Program'
    : pending ? 'Aplicando…' : !source ? matches.length > 1 ? 'Vínculo ambiguo' : 'Sin vínculo'
    : live ? 'Visible en Program' : config.visibleInOBS ? 'Fuente OBS desactivada' : 'Oculta';
  return { source, live, status, pending, ambiguous: matches.length > 1 };
}

export function inFilter(state: ReturnType<typeof graphicState>, filter: Filter, favorite: boolean) {
  switch (filter) {
    case 'all': return true;
    case 'favorites': return favorite;
    case 'ready': return !!state.source && !state.live && !state.pending;
    case 'review': return !state.source;
    case 'live': return state.live;
  }
}

export type GraphicIntent = { scene: string; visible: boolean };

export function intentMatches(intent: GraphicIntent, scene: string, visible: boolean) {
  return intent.scene === scene && intent.visible === visible;
}
