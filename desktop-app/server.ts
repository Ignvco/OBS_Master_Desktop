/**
 * OBS MASTER V5.0 — Desktop Server Facade (delegates to Independent Graphics Engine Core).
 * Preserves createStationHandler and startStationServer contracts for tests and compatibility.
 */
import type { Server } from 'node:http';
import {
  ENGINE_PROTOCOL_VERSION,
  ENGINE_SERVICE_NAME,
  ENGINE_VERSION,
  createGraphicsEngineHandler,
  startGraphicsEngine,
} from '../src/server/graphicsEngineCore.ts';
import { getBridgeDiagnostics } from '../src/server/stationBridge.ts';

/** Public only on loopback; preserve existing OBS URLs at localhost:3000. */
export function createStationHandler(staticDir: string) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  return createGraphicsEngineHandler({
    staticDir,
    getState: () => {
      const diag = getBridgeDiagnostics();
      return diag.recoveryBlocked || diag.persistenceStatus !== 'OK' ? 'DEGRADED' : 'READY';
    },
    getHealth: () => {
      const diag = getBridgeDiagnostics();
      const status = diag.recoveryBlocked || diag.persistenceStatus !== 'OK' ? 'DEGRADED' : 'READY';
      return {
        ok: status === 'READY',
        mode: 'desktop',
        service: ENGINE_SERVICE_NAME,
        version: ENGINE_VERSION,
        protocolVersion: ENGINE_PROTOCOL_VERSION,
        epoch: diag.epoch,
        status,
        liveness: true,
        readiness: status === 'READY',
        uptime: Number(((Date.now() - t0) / 1000).toFixed(2)),
        startedAt,
        persistenceStatus: diag.persistenceStatus,
        recoveryStatus: diag.recoveryStatus,
        visibilityState: diag.visibilityState,
        publishedRevision: diag.publishedRevision,
        sseClients: diag.sseClients,
        pendingWrites: diag.pendingWrites,
      };
    },
  });
}

export async function startStationServer(options: { port: number; staticDir: string }): Promise<Server[]> {
  const engine = await startGraphicsEngine({
    port: options.port,
    staticDir: options.staticDir,
  });
  return engine.servers;
}
