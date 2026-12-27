import React,{useEffect,useState} from 'react';

export const studioFonts=['Plus Jakarta Sans','Barlow Condensed','Playfair Display','Space Grotesk','JetBrains Mono'];
export const fontChoices=[...studioFonts,'sans-serif','serif','monospace'];

// Check the actual packaged face. document.fonts.check alone can succeed with a fallback.
export function FontAvailability({family,weight}:{family?:string;weight?:number}){
  const name=family||'Plus Jakarta Sans';
  const [failed,setFailed]=useState(false);
  useEffect(()=>{
    let current=true;
    setFailed(false);
    if(studioFonts.includes(name)){
      document.fonts.load((weight||400)+' 32px "'+name+'"','¿Qué año?').then(
        faces=>{if(current)setFailed(!faces.some(face=>face.status==='loaded'));},
        ()=>{if(current)setFailed(true);}
      );
    }
    return ()=>{current=false;};
  },[name,weight]);
  if(!studioFonts.includes(name))return <p role="status">Fuente del sistema. Puede variar entre equipos.</p>;
  return failed?<p role="alert" className="text-amber-300">No se pudo cargar {name}. Revisa el encuadre antes de publicar.</p>:null;
}
