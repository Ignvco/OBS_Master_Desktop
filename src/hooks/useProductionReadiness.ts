import { useSyncExternalStore } from 'react';
import type { OBSStatus } from '../types';
import type { ProductionProfile } from '../services/guardian/guardianTypes';
import { localGraphicsState, localObsState, productionReadiness } from '../services/guardian/productionReadiness';
import { obsService } from '../services/obsWebSocket';
import { telemetryEngine } from '../services/telemetry/telemetryEngine';

// Reutiliza el muestreo de App. Los selectores primitivos evitan renders por cambios de latencia o edad.
const subscribe = (notify: () => void) => telemetryEngine.subscribe(notify);
const readObs = () => localObsState(obsService.getDiagnostics(), obsService.getReconciledGraph());
const readGraphics = () => {
  const snapshot = telemetryEngine.getSnapshot();
  return snapshot.syntheticLabLabel ? 'pending' : localGraphicsState(snapshot.graphics);
};

export function useProductionReadiness(profile: ProductionProfile, status: OBSStatus) {
  const obs = useSyncExternalStore(subscribe, readObs);
  const graphics = useSyncExternalStore(subscribe, readGraphics);
  return productionReadiness(profile, status, obs, graphics);
}
