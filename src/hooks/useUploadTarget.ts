import {useLayoutEffect,useRef} from 'react';
import type {EditorialComponentConfig} from '../types';

// Invalidate outstanding callbacks on edit, navigation (including A → B → A),
// read-only comparison and unmount. Uploading a file never reserves a draft.
export function useUploadTarget(config:EditorialComponentConfig,key:string|null,readOnly=false){
  const revision=useRef(0);
  useLayoutEffect(()=>()=>{ revision.current++; },[config,key,readOnly]);
  return ()=>{
    const initial=revision.current;
    return ()=>!readOnly && initial===revision.current;
  };
}
