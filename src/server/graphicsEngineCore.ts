/**
 * OBS MASTER V5.0 — Independent Graphics Engine Core (Fase 03).
 * Owns exclusive persistent storage lock, startup recovery, HTTP/SSE serving,
 * explicit lifecycle state machine, health/readiness contracts, and authenticated local shutdown.
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, resolve, sep } from 'node:path';
import { atomicWriteFileSync } from './atomicStorage.ts';
import { DATA_DIRECTORY } from './runtimePaths.ts';
import { SingleWriterLock } from './singleWriterLock.ts';
import {
  closeAllSseClients,
  drainPendingWrites,
  ensureStationReady,
  getBridgeDiagnostics,
  safeOrigin,
  stationMiddleware,
} from './stationBridge.ts';

export const ENGINE_SERVICE_NAME = 'graphics-engine';
export const ENGINE_PROTOCOL_VERSION = 1;
export const ENGINE_VERSION = '4.2.0-rc.6';
export const ENGINE_CONTROL_TOKEN_FILE = '.engine-control.token';

export type EngineLifecycleState =
  | 'STOPPED'
  | 'STARTING'
  | 'RECOVERING'
  | 'READY'
  | 'DEGRADED'
  | 'FAILED'
  | 'STOPPING';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

export function computeDataDirHash(dataDir: string): string {
  return createHash('sha256').update(resolve(dataDir), 'utf8').digest('hex');
}

export function isLoopbackHostHeader(host: string | undefined): boolean {
  return typeof host === 'string' && /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host);
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(value));
}

function verifyTokenConstantTime(provided: string | undefined, expected: string): boolean {
  if (!provided || typeof provided !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface GraphicsEngineOptions {
  port: number;
  staticDir: string;
  dataDir?: string;
  onShutdownRequested?: () => void;
}

export interface GraphicsEngineHandle {
  readonly instanceId: string;
  readonly dataDirHash: string;
  readonly port: number;
  readonly servers: Server[];
  getState(): EngineLifecycleState;
  getHealthPayload(): Record<string, unknown>;
  stop(): Promise<void>;
}

/**
 * Pure request handler factory (used both by standalone Graphics Engine and direct unit tests).
 */
export function createGraphicsEngineHandler(options: {
  staticDir: string;
  getHealth: () => Record<string, unknown>;
  getState: () => EngineLifecycleState;
  controlToken?: string;
  onAuthenticatedShutdown?: () => void;
  onActiveRequestDelta?: (delta: number) => void;
}) {
  const root = resolve(options.staticDir);
  return (req: IncomingMessage, res: ServerResponse) => {
    // Local security (03.9): reject DNS rebinding / non-loopback Host headers on ALL routes.
    if (!isLoopbackHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: 'Host no autorizado. Solo se admite loopback local.' });
      return;
    }

    options.onActiveRequestDelta?.(1);
    let decremented = false;
    const done = () => {
      if (!decremented) {
        decremented = true;
        options.onActiveRequestDelta?.(-1);
      }
    };
    res.once('finish', done);
    res.once('close', done);

    const address = req.url || '/';
    const route = address.split('?')[0];

    if (route === '/api/station/health') {
      const payload = options.getHealth();
      const queryIdx = address.indexOf('?');
      if (queryIdx !== -1 && options.controlToken) {
        const params = new URLSearchParams(address.slice(queryIdx + 1));
        const nonce = params.get('nonce');
        if (nonce && /^[0-9a-f]{16,64}$/i.test(nonce)) {
          payload.identityProof = createHmac('sha256', options.controlToken).update(nonce).digest('hex');
        }
      }
      sendJson(res, 200, payload);
      return;
    }

    if (route === '/api/station/health/live') {
      const state = options.getState();
      const alive = state !== 'STOPPED' && state !== 'FAILED';
      sendJson(res, alive ? 200 : 503, {
        alive,
        status: state,
        service: ENGINE_SERVICE_NAME,
      });
      return;
    }

    if (route === '/api/station/health/ready') {
      const health = options.getHealth();
      const ready = health.readiness === true;
      sendJson(res, ready ? 200 : 503, health);
      return;
    }

    if (route === '/api/engine/shutdown') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Método no permitido' });
        return;
      }
      if (!safeOrigin(req)) {
        sendJson(res, 403, { error: 'Origen no autorizado' });
        return;
      }
      const headerToken =
        typeof req.headers['x-engine-control-token'] === 'string'
          ? req.headers['x-engine-control-token']
          : undefined;
      if (!options.controlToken || !verifyTokenConstantTime(headerToken, options.controlToken)) {
        sendJson(res, 403, { error: 'Token de control del motor inválido o ausente' });
        return;
      }
      sendJson(res, 202, {
        ok: true,
        status: 'STOPPING',
        service: ENGINE_SERVICE_NAME,
      });
      setImmediate(() => options.onAuthenticatedShutdown?.());
      return;
    }

    // Local security (04.8): enforce Origin / Sec-Fetch-Site protection on ALL state-mutating HTTP requests.
    if (req.method && !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase()) && !safeOrigin(req)) {
      sendJson(res, 403, { error: 'Origen no autorizado para mutación local.' });
      return;
    }

    stationMiddleware(req, res, () => {
      if (route?.startsWith('/api/')) {
        sendJson(res, 404, { error: 'No existe ese recurso' });
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      let relative: string;
      try {
        relative = decodeURIComponent(route || '/');
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (relative.includes('\\') || relative.includes('\0')) {
        res.writeHead(400);
        res.end();
        return;
      }
      const candidate = resolve(root, '.' + (relative === '/' ? '/index.html' : relative));
      if (candidate !== root && !candidate.startsWith(root + sep)) {
        res.writeHead(403);
        res.end();
        return;
      }
      let asset = candidate;
      if (!existsSync(asset) || !statSync(asset).isFile()) {
        if (relative.startsWith('/assets/') || relative.includes('.')) {
          res.writeHead(404);
          res.end();
          return;
        }
        asset = resolve(root, 'index.html');
      }
      if (!existsSync(asset)) {
        res.writeHead(503);
        res.end('Build sin archivos de frontend.');
        return;
      }
      const stats = statSync(asset);
      const headers = {
        'Content-Type': MIME[extname(asset).toLowerCase()] || 'application/octet-stream',
        'Content-Length': stats.size,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': asset.endsWith('index.html') ? 'no-store' : 'public, max-age=3600',
      };
      res.writeHead(200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(asset)
        .on('error', () => res.destroy())
        .pipe(res);
    });
  };
}

export async function startGraphicsEngine(options: GraphicsEngineOptions): Promise<GraphicsEngineHandle> {
  const dataDir = resolve(options.dataDir ?? DATA_DIRECTORY);
  const instanceId = randomUUID();
  const dataDirHash = computeDataDirHash(dataDir);
  const startedAt = new Date().toISOString();
  const startMonotonic = Date.now();
  const controlToken = randomBytes(32).toString('hex');
  const controlTokenPath = join(dataDir, ENGINE_CONTROL_TOKEN_FILE);

  let state: EngineLifecycleState = 'STARTING';
  let activeClients = 0;
  let stopped = false;

  // 1. Acquire exclusive cross-process Single Writer Lock BEFORE recovery or listening (REV-02-02)
  const writerLock = new SingleWriterLock(dataDir, {
    instanceId,
    version: ENGINE_VERSION,
    port: options.port || null,
  });
  try {
    await writerLock.acquire();
  } catch (err) {
    state = 'FAILED';
    throw err;
  }

  // 2. Execute startup transaction recovery strictly under Single Writer Lock (REV-02-01)
  state = 'RECOVERING';
  try {
    await ensureStationReady();
  } catch {
    // Recovery lockout state is reflected inside getBridgeDiagnostics() -> DEGRADED
  }

  // 3. Persist local control token (0600, dotfile excluded from backups & never exposed over HTTP)
  atomicWriteFileSync(controlTokenPath, controlToken, { mode: 0o600, tag: 'token' });

  const computeEffectiveState = (): EngineLifecycleState => {
    if (state === 'STOPPING' || state === 'STOPPED' || state === 'FAILED') return state;
    const diag = getBridgeDiagnostics();
    if (diag.recoveryBlocked || diag.persistenceStatus !== 'OK') return 'DEGRADED';
    return 'READY';
  };

  const getHealthPayload = (): Record<string, unknown> => {
    const diag = getBridgeDiagnostics();
    const effective = computeEffectiveState();
    return {
      ok: effective === 'READY',
      mode: 'desktop',
      service: ENGINE_SERVICE_NAME,
      version: ENGINE_VERSION,
      protocolVersion: ENGINE_PROTOCOL_VERSION,
      instanceId,
      dataDirHash,
      epoch: diag.epoch,
      status: effective,
      liveness: effective !== 'STOPPED' && effective !== 'FAILED',
      readiness: effective === 'READY',
      uptime: Number(((Date.now() - startMonotonic) / 1000).toFixed(2)),
      startedAt,
      persistenceStatus: diag.persistenceStatus,
      recoveryStatus: diag.recoveryStatus,
      visibilityState: diag.visibilityState,
      obsControlConnected: diag.obsControlConnected,
      visibilityEvidence: diag.visibilityEvidence,
      publishedRevision: diag.publishedRevision,
      activeClients,
      sseClients: diag.sseClients,
      pendingWrites: diag.pendingWrites,
    };
  };

  let handleRef: GraphicsEngineHandle | null = null;
  const handler = createGraphicsEngineHandler({
    staticDir: options.staticDir,
    getHealth: getHealthPayload,
    getState: computeEffectiveState,
    controlToken,
    onActiveRequestDelta: delta => {
      activeClients = Math.max(0, activeClients + delta);
    },
    onAuthenticatedShutdown: () => {
      void handleRef?.stop().finally(() => {
        options.onShutdownRequested?.();
      });
    },
  });

  const listen = (host: string) =>
    new Promise<Server>((resolveServer, rejectServer) => {
      const server = createServer(handler);
      server.once('error', rejectServer);
      server.listen(options.port, host, () => {
        server.removeListener('error', rejectServer);
        resolveServer(server);
      });
    });

  const servers: Server[] = [];
  try {
    servers.push(await listen('127.0.0.1'));
    const boundAddress = servers[0].address();
    const boundPort = typeof boundAddress === 'object' && boundAddress ? boundAddress.port : options.port;
    try {
      servers.push(await listen('::1'));
    } catch (error: any) {
      if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error?.code)) {
        for (const srv of servers) srv.close();
        throw error;
      }
    }
    writerLock.updatePort(boundPort);
    state = computeEffectiveState();

    const stop = async (): Promise<void> => {
      if (stopped) return;
      stopped = true;
      state = 'STOPPING';
      closeAllSseClients();
      await Promise.all(
        servers.map(
          s =>
            new Promise<void>(done => {
              try {
                s.close(() => done());
              } catch {
                done();
              }
            }),
        ),
      );
      // 09A.1 — Drain any in-flight async atomicWriteFile() before releasing SingleWriterLock.
      await drainPendingWrites(5000);
      await rm(controlTokenPath, { force: true }).catch(() => undefined);
      writerLock.release();
      state = 'STOPPED';
    };

    // If a direct caller calls server.close() (e.g. smoke-server.mjs or existing unit tests),
    // release the SingleWriterLock and control token cleanly.
    servers[0].once('close', () => {
      if (!stopped) {
        stopped = true;
        state = 'STOPPED';
        void rm(controlTokenPath, { force: true }).catch(() => undefined);
        writerLock.release();
      }
    });

    handleRef = {
      instanceId,
      dataDirHash,
      port: boundPort,
      servers,
      getState: computeEffectiveState,
      getHealthPayload,
      stop,
    };
    return handleRef;
  } catch (err) {
    state = 'FAILED';
    await rm(controlTokenPath, { force: true }).catch(() => undefined);
    writerLock.release();
    throw err;
  }
}
