/**
 * OBS MASTER V10 — OM-16A.2 Isolated Graphics Engine Supervisor, SSE Observer & Loopback Proxy.
 *
 * Isolation invariants:
 * - Always creates a fresh private temp dir (`mkdtempSync`), dedicated `STDQ_DATA_DIR`,
 *   and ephemeral loopback port (`OBS_MASTER_ENGINE_PORT=0`).
 * - Verifies engine identity (`/api/station/health`: service, protocolVersion, sha256(dataDir)).
 * - Never touches user AppData, production port 3000, or foreign processes.
 * - Cleans up child processes (SIGTERM -> SIGKILL fallback) and temp dirs even on error.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const METRICS_PRELOAD_URL = pathToFileURL(path.join(THIS_DIR, 'engineMetricsPreload.mjs')).href;

export function sha256FilePath(dir) {
  return crypto.createHash('sha256').update(path.resolve(dir), 'utf8').digest('hex');
}

export function detectEnvironmentCapabilities() {
  const nvmrcPath = path.join(REPO_ROOT, '.nvmrc');
  const expectedNode = fs.existsSync(nvmrcPath) ? fs.readFileSync(nvmrcPath, 'utf8').trim() : null;
  const distIndex = path.join(REPO_ROOT, 'dist', 'index.html');
  const compiledEngine = path.join(REPO_ROOT, 'desktop-app', 'compiled', 'desktop-app', 'graphicsEngine.js');
  const compiledServer = path.join(REPO_ROOT, 'desktop-app', 'compiled', 'desktop-app', 'server.js');
  const electronBin = path.join(REPO_ROOT, 'desktop-app', 'node_modules', '.bin', 'electron');
  const rootNodeModules = path.join(REPO_ROOT, 'node_modules');

  return {
    nodeVersion: process.versions.node,
    expectedNodeVersion: expectedNode,
    nodeMatchesNvmrc: expectedNode ? process.versions.node === expectedNode : false,
    platform: process.platform,
    arch: process.arch,
    displayEnv: process.env.DISPLAY || null,
    gcAvailable: typeof globalThis.gc === 'function',
    hasRootNodeModules: fs.existsSync(rootNodeModules),
    hasDistBuild: fs.existsSync(distIndex),
    hasCompiledEngine: fs.existsSync(compiledEngine),
    hasCompiledServer: fs.existsSync(compiledServer),
    hasElectronBinary: fs.existsSync(electronBin),
    electronBinaryPath: fs.existsSync(electronBin) ? electronBin : null,
    compiledEnginePath: fs.existsSync(compiledEngine) ? compiledEngine : null,
    sourceEnginePath: path.join(REPO_ROOT, 'desktop-app', 'graphicsEngine.ts'),
  };
}

export function createIsolatedRuntimeDir(prefix = 'om16a2-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'data');
  const staticDir = path.join(root, 'static');
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(staticDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>OM-16A.2 Stub</title>\n');
  return {
    root,
    dataDir,
    staticDir,
    userDataDir,
    cleanup() {
      // Ensure writable mode in case a fault test tightened temp dir permissions
      try { fs.chmodSync(dataDir, 0o700); } catch { /* ignore */ }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Spawns the real production Graphics Engine on an ephemeral loopback port (`127.0.0.1:0`).
 * Uses compiled `graphicsEngine.js` when available, otherwise runs `desktop-app/graphicsEngine.ts`
 * directly with `--experimental-strip-types`.
 */
export async function spawnIsolatedEngine(options = {}) {
  const caps = detectEnvironmentCapabilities();
  const ownedDir = !options.dataDir;
  const dirs = ownedDir
    ? createIsolatedRuntimeDir(options.prefix ?? 'om16a2-eng-')
    : {
        root: path.dirname(options.dataDir),
        dataDir: options.dataDir,
        staticDir: options.staticDir ?? (caps.hasDistBuild ? path.join(REPO_ROOT, 'dist') : createIsolatedRuntimeDir('om16a2-static-').staticDir),
        userDataDir: options.userDataDir ?? path.join(path.dirname(options.dataDir), 'userData'),
        cleanup() {},
      };

  const staticDir = options.staticDir ?? (caps.hasDistBuild ? path.join(REPO_ROOT, 'dist') : dirs.staticDir);
  const useCompiled = caps.hasCompiledEngine && options.preferSource !== true;
  const entry = useCompiled ? caps.compiledEnginePath : caps.sourceEnginePath;
  const metricsFile = path.join(dirs.root, `engine-metrics-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`);

  const nodeArgs = [];
  if (!useCompiled) nodeArgs.push('--experimental-strip-types');
  if (options.collectMetrics !== false) {
    nodeArgs.push('--import', METRICS_PRELOAD_URL);
  }
  nodeArgs.push(entry);

  const env = {
    PATH: process.env.PATH || '',
    HOME: dirs.root,
    STDQ_DATA_DIR: dirs.dataDir,
    STDQ_STATIC_DIR: staticDir,
    OBS_MASTER_ENGINE_PORT: String(options.port ?? 0),
    ...(options.collectMetrics !== false
      ? {
          OM16A2_ENGINE_METRICS_FILE: metricsFile,
          OM16A2_METRICS_SAMPLE_MS: String(options.metricsSampleMs ?? 250),
        }
      : {}),
    ...(options.env ?? {}),
  };

  const startHr = process.hrtime.bigint();
  const proc = spawn(process.execPath, nodeArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  let stdout = '';
  proc.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const readyEvent = await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      rejectReady(new Error(`Graphics Engine boot timeout (${entry}): ${stderr}`));
    }, options.bootTimeoutMs ?? 15_000);

    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      rejectReady(new Error(`Graphics Engine exited early (code=${code}, signal=${signal}): ${stderr}`));
    });

    const rl = createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      stdout += line + '\n';
      if (!line.startsWith('{')) return;
      try {
        const parsed = JSON.parse(line);
        if (parsed.event === 'ready' && parsed.port > 0) {
          clearTimeout(timer);
          rl.close();
          resolveReady(parsed);
        }
      } catch {
        /* ignore non-JSON lines */
      }
    });
  });

  const bootMs = Number(process.hrtime.bigint() - startHr) / 1e6;
  const port = Number(readyEvent.port);
  const baseUrl = `http://127.0.0.1:${port}`;
  const expectedDataDirHash = sha256FilePath(dirs.dataDir);

  // Strict identity verification before accepting engine handle
  const healthRes = await fetch(`${baseUrl}/api/station/health`, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
  assert.equal(healthRes.status, 200, 'Engine health check must return 200');
  const health = await healthRes.json();
  assert.equal(health.service, 'graphics-engine', 'Unexpected service identity on isolated port');
  assert.equal(health.protocolVersion, 1, 'Unexpected engine protocolVersion');
  assert.equal(health.dataDirHash, expectedDataDirHash, 'Engine dataDirHash mismatch — aborting to protect isolation');

  let stopped = false;

  const stop = async (signal = 'SIGTERM') => {
    if (stopped) return readMetrics();
    stopped = true;
    const tStop = process.hrtime.bigint();
    if (proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolveExit) => {
        const killFallback = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }, 5000);
        proc.once('exit', () => {
          clearTimeout(killFallback);
          resolveExit();
        });
        try { proc.kill(signal); } catch { resolveExit(); }
      });
    }
    const stopMs = Number(process.hrtime.bigint() - tStop) / 1e6;
    const metrics = readMetrics();
    if (ownedDir && options.keepDir !== true) {
      dirs.cleanup();
    }
    return { metrics, stopMs: Number(stopMs.toFixed(3)) };
  };

  function readMetrics() {
    try {
      if (fs.existsSync(metricsFile)) {
        const data = JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
        return data;
      }
    } catch { /* ignore */ }
    return null;
  }

  return {
    pid: proc.pid,
    proc,
    port,
    baseUrl,
    dataDir: dirs.dataDir,
    staticDir,
    rootDir: dirs.root,
    instanceId: health.instanceId,
    dataDirHash: expectedDataDirHash,
    bootMs: Number(bootMs.toFixed(3)),
    entryMode: useCompiled ? 'compiled-js' : 'source-strip-types',
    readStderr: () => stderr,
    readStdout: () => stdout,
    readMetrics,
    async health() {
      const r = await fetch(`${baseUrl}/api/station/health`, { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      return { status: r.status, body: await r.json() };
    },
    async request(urlPath, init = {}) {
      const headers = {
        Origin: baseUrl,
        ...(init.headers ?? {}),
      };
      const t0 = process.hrtime.bigint();
      const res = await fetch(`${baseUrl}${urlPath}`, {
        cache: 'no-store',
        signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
        ...init,
        headers,
      });
      const rttMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-json */ }
      return { status: res.status, headers: res.headers, text, json, rttMs };
    },
    stop,
    cleanupDir: () => dirs.cleanup(),
  };
}

/**
 * Connects a real HTTP SSE client to `/api/station/events` and separates:
 * - initial snapshot event
 * - subsequent `event: update` broadcasts
 * - `: ping` heartbeats
 * - `event: error` frames
 */
export function connectSseWatcher(baseUrl) {
  const state = {
    connected: false,
    initialEvents: [],
    updateEvents: [],
    heartbeats: 0,
    errorEvents: [],
    rawBytes: 0,
    closed: false,
  };
  let req;
  let buffer = '';

  const ready = new Promise((resolve, reject) => {
    const u = new URL('/api/station/events', baseUrl);
    req = http.get(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        headers: { Origin: baseUrl, Accept: 'text/event-stream' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          reject(new Error(`SSE HTTP ${res.statusCode}`));
          return;
        }
        state.connected = true;
        resolve();
        res.on('data', (chunk) => {
          state.rawBytes += chunk.length;
          buffer += chunk.toString('utf8');
          let idx;
          while ((idx = buffer.indexOf('\n\n')) !== -1) {
            const frame = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            if (!frame.trim()) continue;
            if (frame.startsWith(':')) {
              if (frame.includes('ping')) state.heartbeats += 1;
              continue;
            }
            const lines = frame.split('\n');
            let eventType = 'message';
            let id = '';
            const dataLines = [];
            for (const l of lines) {
              if (l.startsWith('event:')) eventType = l.slice(6).trim();
              else if (l.startsWith('id:')) id = l.slice(3).trim();
              else if (l.startsWith('data:')) dataLines.push(l.slice(5).trim());
            }
            const dataStr = dataLines.join('\n');
            let parsed = null;
            try { parsed = JSON.parse(dataStr); } catch { /* ignore */ }
            const record = { atMs: Date.now(), eventType, id, data: parsed, bytes: Buffer.byteLength(dataStr, 'utf8') };
            if (eventType === 'error') {
              state.errorEvents.push(record);
            } else if (eventType === 'update') {
              if (state.initialEvents.length === 0) state.initialEvents.push(record);
              else state.updateEvents.push(record);
            }
          }
        });
        res.on('end', () => { state.closed = true; });
      },
    );
    req.on('error', (err) => {
      if (!state.connected) reject(err);
      state.closed = true;
    });
  });

  return {
    ready,
    getSnapshot() {
      return {
        connected: state.connected,
        initialEventCount: state.initialEvents.length,
        updateEventCount: state.updateEvents.length,
        heartbeats: state.heartbeats,
        errorEventCount: state.errorEvents.length,
        rawBytes: state.rawBytes,
        updates: state.updateEvents.map((e) => ({ id: e.id, atMs: e.atMs, bytes: e.bytes, rev: e.data?._revision ?? null })),
      };
    },
    markUpdates() {
      return state.updateEvents.length;
    },
    updatesSince(mark) {
      return state.updateEvents.slice(mark);
    },
    close() {
      state.closed = true;
      try { req?.destroy(); } catch { /* ignore */ }
    },
  };
}

/**
 * Transparent loopback HTTP proxy for traffic accounting and deterministic fault injection
 * (e.g. simulating 409, 503, or connection drop on a specific route without changing production code).
 */
export async function createLoopbackProxy(targetBaseUrl) {
  const target = new URL(targetBaseUrl);
  const requests = [];
  let faultInterceptor = null;

  const server = http.createServer((req, res) => {
    const t0 = process.hrtime.bigint();
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const reqBody = Buffer.concat(chunks);
      const route = (req.url || '/').split('?')[0];

      if (faultInterceptor) {
        const decision = faultInterceptor({ method: req.method, route, url: req.url, body: reqBody, headers: req.headers });
        if (decision) {
          const rttMs = Number(process.hrtime.bigint() - t0) / 1e6;
          if (decision.drop) {
            requests.push({ method: req.method, route, status: 0, reqBytes: reqBody.length, resBytes: 0, rttMs, fault: 'DROP' });
            req.socket.destroy();
            return;
          }
          const payload = JSON.stringify(decision.body ?? { error: 'Simulated fault' });
          res.writeHead(decision.status ?? 503, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(payload);
          requests.push({
            method: req.method,
            route,
            status: decision.status ?? 503,
            reqBytes: reqBody.length,
            resBytes: Buffer.byteLength(payload),
            rttMs,
            fault: decision.label ?? `HTTP_${decision.status ?? 503}`,
          });
          return;
        }
      }

      const proxyHeaders = { ...req.headers, host: `${target.hostname}:${target.port}` };
      if (proxyHeaders.origin) proxyHeaders.origin = targetBaseUrl;
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: req.method,
          headers: proxyHeaders,
        },
        (upRes) => {
          const resChunks = [];
          upRes.on('data', (c) => resChunks.push(c));
          upRes.on('end', () => {
            const resBody = Buffer.concat(resChunks);
            const rttMs = Number(process.hrtime.bigint() - t0) / 1e6;
            requests.push({
              method: req.method,
              route,
              status: upRes.statusCode ?? 0,
              reqBytes: reqBody.length,
              resBytes: resBody.length,
              rttMs: Number(rttMs.toFixed(3)),
            });
            res.writeHead(upRes.statusCode ?? 500, upRes.headers);
            res.end(resBody);
          });
        },
      );
      upstream.on('error', (err) => {
        requests.push({ method: req.method, route, status: 502, reqBytes: reqBody.length, resBytes: 0, rttMs: 0, error: err.message });
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
      if (reqBody.length) upstream.write(reqBody);
      upstream.end();
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const proxyBaseUrl = `http://127.0.0.1:${port}`;

  return {
    port,
    baseUrl: proxyBaseUrl,
    setFaultInterceptor(fn) { faultInterceptor = fn; },
    getRequests() { return [...requests]; },
    resetRequests() { requests.length = 0; },
    async close() {
      await new Promise((r) => server.close(r));
    },
  };
}
