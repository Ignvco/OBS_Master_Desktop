import type { CountdownState } from '../types';

export function clockAction(clock: Pick<CountdownState,'isRunning'|'isPaused'|'remainingSeconds'|'durationSeconds'>) {
  if (clock.isRunning && !clock.isPaused) return {label:'Pausar', seconds:null};
  if (clock.isPaused && clock.remainingSeconds > 0) return {label:'Reanudar', seconds:null};
  return {label:'Iniciar', seconds:clock.remainingSeconds || clock.durationSeconds || 300};
}
