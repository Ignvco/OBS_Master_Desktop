// Preserve the user's box and never enlarge a title or truncate its content.
export function largestFittingSize(current:number,fits:(size:number)=>boolean):number|null{
  if(!Number.isFinite(current)||current<8)return null;
  if(fits(current))return current;
  let low=8,high=Math.floor(current),best:number|null=null;
  while(low<=high){
    const middle=Math.floor((low+high)/2);
    if(fits(middle)){best=middle;low=middle+1;}
    else high=middle-1;
  }
  return best;
}
