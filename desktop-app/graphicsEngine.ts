/**
 * OBS MASTER V5.0 — Standalone Independent Graphics Engine Process Entrypoint (Fase 03).
 * Runs independently of Electron UI lifecycle (via ELECTRON_RUN_AS_NODE=1, systemd --user, or Node 24).
 */
import { resolve } from 'node:path';
import { startGraphicsEngine } from '../src/server/graphicsEngineCore.ts';
import { DATA_DIRECTORY, STATIC_DIRECTORY } from '../src/server/runtimePaths.ts';

const port = Number(process.env.OBS_MASTER_ENGINE_PORT || 3000);
const staticDir = resolve(process.env.STDQ_STATIC_DIR || STATIC_DIRECTORY);
const dataDir = resolve(process.env.STDQ_DATA_DIR || DATA_DIRECTORY);

let engine: Awaited<ReturnType<typeof startGraphicsEngine>> | null = null;
let exiting = false;

async function gracefulExit(reason: string, code = 0): Promise<void> {
  if (exiting) return;
  exiting = true;
  try {
    if (engine) await engine.stop();
  } catch (err) {
    console.error(JSON.stringify({ event: 'shutdown_error', reason, error: err instanceof Error ? err.message : String(err) }));
  } finally {
    console.log(JSON.stringify({ event: 'stopped', reason }));
    process.exit(code);
  }
}

process.on('SIGTERM', () => { void gracefulExit('SIGTERM', 0); });
process.on('SIGINT', () => { void gracefulExit('SIGINT', 0); });

try {
  engine = await startGraphicsEngine({
    port,
    staticDir,
    dataDir,
    onShutdownRequested: () => { void gracefulExit('api_shutdown', 0); },
  });
  console.log(JSON.stringify({
    event: 'ready',
    service: 'graphics-engine',
    instanceId: engine.instanceId,
    port: engine.port,
    status: engine.getState(),
  }));
} catch (err: any) {
  console.error(JSON.stringify({
    event: 'startup_failed',
    code: err?.code ?? 'STARTUP_ERROR',
    message: err instanceof Error ? err.message : String(err),
  }));
  process.exit(1);
}
