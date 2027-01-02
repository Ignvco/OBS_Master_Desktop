/**
 * OBS MASTER V10 — OM-16A.3 Isolated Graphics Engine Supervisor, Disk I/O Snapshots,
 * SSE Observer & Loopback Telemetry/Fault Proxy.
 *
 * Isolation invariants:
 * - Always creates a fresh private temp dir (`mkdtempSync`), dedicated `STDQ_DATA_DIR`,
 *   and ephemeral loopback port (`OBS_MASTER_ENGINE_PORT=0`).
 * - Verifies engine identity (`/api/station/health`: service, protocolVersion, sha256(dataDir)).
 * - Never touches user AppData, production port 3000, default OBS port 4455, or foreign processes.
 * - Cleans up child processes (SIGTERM -> SIGKILL fallback) and temp dirs even on error.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '..', '..', '..');
const METRICS_PRELOAD_URL = pathToFileURL(path.join(THIS_DIR, 'engineMetricsPreload.mjs')).href;

export function sha256FilePath(dir) {
  return crypto.createHash('sha256').update(path.resolve(dir), 'utf8').digest('hex');
}

function hasCommand(cmd) {
  try {
    execFileSync('which', [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function detectEnvironmentCapabilities({ buildRoot = null } = {}) {
  const effectiveBuildRoot = buildRoot ? path.resolve(buildRoot) : REPO_ROOT;
  const nvmrcPath = path.join(REPO_ROOT, '.nvmrc');
  const expectedNode = fs.existsSync(nvmrcPath) ? fs.readFileSync(nvmrcPath, 'utf8').trim() : null;
  const distDir = path.join(effectiveBuildRoot, 'dist');
  const distIndex = path.join(distDir, 'index.html');
  const compiledEngine = path.join(effectiveBuildRoot, 'desktop-app', 'compiled', 'desktop-app', 'graphicsEngine.js');
  const compiledServer = path.join(effectiveBuildRoot, 'desktop-app', 'compiled', 'desktop-app', 'server.js');
  const electronBin = path.join(effectiveBuildRoot, 'desktop-app', 'node_modules', '.bin', 'electron');
  const rootNodeModules = path.join(effectiveBuildRoot, 'node_modules');
  const hasXvfbRun = process.platform === 'linux' && hasCommand('xvfb-run');

  return {
    nodeVersion: process.versions.node,
    expectedNodeVersion: expectedNode,
    nodeMatchesNvmrc: expectedNode ? process.versions.node === expectedNode : false,
    platform: process.platform,
    arch: process.arch,
    displayEnv: process.env.DISPLAY || null,
    hasXvfbRun,
    canLaunchElectronUi: fs.existsSync(electronBin) && fs.existsSync(distIndex) && (Boolean(process.env.DISPLAY) || process.env.OM16_HEADLESS === '1' || hasXvfbRun || process.platform !== 'linux'),
    gcAvailable: typeof globalThis.gc === 'function',
    usingExternalBuildRoot: Boolean(buildRoot && path.resolve(buildRoot) !== REPO_ROOT),
    hasRootNodeModules: fs.existsSync(rootNodeModules),
    hasDistBuild: fs.existsSync(distIndex),
    distDirPath: fs.existsSync(distIndex) ? distDir : null,
    hasCompiledEngine: fs.existsSync(compiledEngine),
    hasCompiledServer: fs.existsSync(compiledServer),
    hasElectronBinary: fs.existsSync(electronBin),
    electronBinaryPath: fs.existsSync(electronBin) ? electronBin : null,
    compiledEnginePath: fs.existsSync(compiledEngine) ? compiledEngine : null,
    sourceEnginePath: path.join(REPO_ROOT, 'desktop-app', 'graphicsEngine.ts'),
  };
}

export function createIsolatedRuntimeDir(prefix = 'om16a3-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'data');
  const staticDir = path.join(root, 'static');
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(staticDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>OM-16A.3 Stub</title>\n');
  return {
    root,
    dataDir,
    staticDir,
    userDataDir,
    cleanup() {
      // Restore writable permissions on temp dirs if a fault test tightened them
      try { fs.chmodSync(dataDir, 0o700); } catch { /* ignore */ }
      try { fs.chmodSync(path.join(dataDir, 'media'), 0o700); } catch { /* ignore */ }
      try { fs.chmodSync(path.join(dataDir, 'assets'), 0o700); } catch { /* ignore */ }
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

export function diffDiskIo(before, after) {
  if (!before || !after) {
    return {
      instrumented: false,
      physicalAtomicWrites: null,
      totalFsyncCalls: null,
      fileFsyncCalls: null,
      dirFsyncCalls: null,
      writeSyscalls: null,
      bytesWritten: null,
      unlinkCalls: null,
    };
  }
  return {
    instrumented: Boolean(before.instrumented && after.instrumented),
    physicalAtomicWrites: (after.totalPhysicalAtomicWrites ?? 0) - (before.totalPhysicalAtomicWrites ?? 0),
    atomicRenamesSync: (after.atomicRenamesSync ?? 0) - (before.atomicRenamesSync ?? 0),
    atomicRenamesAsync: (after.atomicRenamesAsync ?? 0) - (before.atomicRenamesAsync ?? 0),
    totalFsyncCalls: (after.totalFsyncCalls ?? 0) - (before.totalFsyncCalls ?? 0),
    fileFsyncCalls: (after.totalFileFsyncCalls ?? 0) - (before.totalFileFsyncCalls ?? 0),
    dirFsyncCalls: (after.totalDirFsyncCalls ?? 0) - (before.totalDirFsyncCalls ?? 0),
    writeSyscalls: (after.writeSyscallsTotal ?? 0) - (before.writeSyscallsTotal ?? 0),
    bytesWritten: (after.bytesWrittenTotal ?? 0) - (before.bytesWrittenTotal ?? 0),
    unlinkCalls: (after.unlinkCallsTotal ?? 0) - (before.unlinkCallsTotal ?? 0),
  };
}

/**
 * Spawns the real production Graphics Engine on an ephemeral loopback port (`127.0.0.1:0`).
 * Uses compiled `graphicsEngine.js` when available (respecting `buildRoot`), otherwise runs
 * `desktop-app/graphicsEngine.ts` directly with `--experimental-strip-types`.
 */
export async function spawnIsolatedEngine(options = {}) {
  const caps = detectEnvironmentCapabilities({ buildRoot: options.buildRoot ?? null });
  const ownedDir = !options.dataDir;
  const dirs = ownedDir
    ? createIsolatedRuntimeDir(options.prefix ?? 'om16a3-eng-')
    : {
        root: path.dirname(options.dataDir),
        dataDir: options.dataDir,
        staticDir: options.staticDir ?? (caps.distDirPath || createIsolatedRuntimeDir('om16a3-static-').staticDir),
        userDataDir: options.userDataDir ?? path.join(path.dirname(options.dataDir), 'userData'),
        cleanup() {},
      };

  const staticDir = options.staticDir ?? (caps.distDirPath || dirs.staticDir);
  const useCompiled = caps.hasCompiledEngine && options.preferSource !== true;
  const entry = useCompiled ? caps.compiledEnginePath : caps.sourceEnginePath;
  const uid = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const metricsFile = path.join(dirs.root, `engine-metrics-${uid}.json`);
  const ioMetricsFile = path.join(dirs.root, `engine-io-${uid}.json`);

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
          OM16A2_ENGINE_IO_FILE: ioMetricsFile,
          OM16A2_METRICS_SAMPLE_MS: String(options.metricsSampleMs ?? 250),
        }
      : {}),
    ...(options.env ?? {}),
  };

  const startHr = process.hrtime.bigint();
  const proc = spawn(process.execPath, nodeArgs, {
    cwd: options.buildRoot ? path.resolve(options.buildRoot) : REPO_ROOT,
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
    if (stopped) return { metrics: readMetrics(), stopMs: 0 };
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
        return JSON.parse(fs.readFileSync(metricsFile, 'utf8'));
      }
    } catch { /* ignore */ }
    return null;
  }

  /**
   * Captures an exact mid-run physical disk I/O snapshot from the running child engine via SIGUSR2.
   */
  async function readDiskIoSnapshot(timeoutMs = 1500) {
    if (options.collectMetrics === false) return null;
    if (proc.exitCode !== null || proc.signalCode !== null) {
      return readMetrics()?.diskIo ?? null;
    }
    const prevCaptured = (() => {
      try {
        return fs.existsSync(ioMetricsFile) ? JSON.parse(fs.readFileSync(ioMetricsFile, 'utf8')).capturedAtMs : 0;
      } catch {
        return 0;
      }
    })();
    const triggerTs = Date.now();
    try {
      proc.kill('SIGUSR2');
    } catch {
      return readMetrics()?.diskIo ?? null;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (fs.existsSync(ioMetricsFile)) {
          const parsed = JSON.parse(fs.readFileSync(ioMetricsFile, 'utf8'));
          if (parsed && parsed.capturedAtMs >= triggerTs && parsed.capturedAtMs !== prevCaptured) {
            return parsed.diskIo;
          }
          if (parsed && parsed.capturedAtMs >= triggerTs - 2 && prevCaptured === 0) {
            return parsed.diskIo;
          }
        }
      } catch { /* wait for atomic completion */ }
      await new Promise((r) => setTimeout(r, 15));
    }
    try {
      if (fs.existsSync(ioMetricsFile)) {
        return JSON.parse(fs.readFileSync(ioMetricsFile, 'utf8')).diskIo ?? null;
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
    readDiskIoSnapshot,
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
 * Transparent loopback HTTP proxy for:
 * - traffic accounting (counts, bytes, RTTs)
 * - deterministic fault injection (`409`, `503`, connection drop)
 * - optional `/__om16a3_bootstrap__` endpoint so Electron can seed `localStorage`
 *   (e.g. `stdq_obs_connection_config`) on the exact app origin BEFORE loading the app bundle.
 * - streaming SSE pass-through for `/api/station/events` so Electron UI works transparently via proxy.
 */
export async function createLoopbackProxy(targetBaseUrl, options = {}) {
  const target = new URL(targetBaseUrl);
  const requests = [];
  let faultInterceptor = null;
  let bootstrapConfig = options.bootstrapObsConfig ?? null;
  const onIoSnapshot = options.onIoSnapshot ?? null;

  const server = http.createServer((req, res) => {
    const t0 = process.hrtime.bigint();
    const route = (req.url || '/').split('?')[0];

    if (route === '/__om16a3_io_snapshot__' && req.method === 'GET' && onIoSnapshot) {
      Promise.resolve(onIoSnapshot()).then((snap) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ diskIo: snap ?? null }));
      }).catch((err) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: String(err?.message || err) }));
      });
      return;
    }

    // Pre-load bootstrap endpoint (zero production code loaded yet; sets localStorage on proxy origin)
    if (route === '/__om16a3_bootstrap__' && req.method === 'GET') {
      const cfgJson = JSON.stringify(bootstrapConfig ?? { host: '127.0.0.1', port: 0, autoConnect: false, useSsl: false });
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>OM16A3 Bootstrap</title></head><body><script>
        try {
          localStorage.clear();
          localStorage.setItem('stdq_obs_connection_config', ${JSON.stringify(cfgJson)});
        } catch (e) {}
        window.__OM16A3_BOOTSTRAPPED__ = true;
      </script></body></html>`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }

    // Stream SSE transparently without buffering
    if (route === '/api/station/events' && req.method === 'GET') {
      const proxyHeaders = { ...req.headers, host: `${target.hostname}:${target.port}` };
      if (proxyHeaders.origin) proxyHeaders.origin = targetBaseUrl;
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          path: req.url,
          method: 'GET',
          headers: proxyHeaders,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 200, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', () => { try { res.end(); } catch { /* ignore */ } });
      req.on('close', () => { try { upstream.destroy(); } catch { /* ignore */ } });
      upstream.end();
      return;
    }

    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const reqBody = Buffer.concat(chunks);

      if (route === '/__om16a3_fault__' && req.method === 'POST') {
        try {
          const cfg = JSON.parse(reqBody.toString('utf8') || '{}');
          if (!cfg || !cfg.active) {
            faultInterceptor = null;
          } else {
            let remaining = Number.isInteger(cfg.count) ? cfg.count : 1;
            const targetRoutes = Array.isArray(cfg.routes) ? cfg.routes : (cfg.route ? [cfg.route] : []);
            const targetMethods = Array.isArray(cfg.methods) ? cfg.methods : (cfg.method ? [cfg.method] : ['PATCH', 'POST']);
            faultInterceptor = (r) => {
              if (remaining <= 0) return null;
              if (targetRoutes.length && !targetRoutes.includes(r.route)) return null;
              if (targetMethods.length && !targetMethods.includes(r.method)) return null;
              remaining -= 1;
              return {
                status: cfg.status ?? 503,
                body: cfg.body ?? { code: 'PERMISSION_DENIED', error: 'Fallo simulado de almacenamiento (503)' },
                drop: Boolean(cfg.drop),
                dropAfterUpstream: Boolean(cfg.dropAfterUpstream),
                label: cfg.label ?? 'UI_INJECTED_FAULT',
              };
            };
          }
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: String(err?.message || err) }));
        }
        return;
      }

      let dropAfterUpstream = false;
      let dropAfterLabel = 'DROP_AFTER_UPSTREAM';
      if (faultInterceptor) {
        const decision = await faultInterceptor({ method: req.method, route, url: req.url, body: reqBody, headers: req.headers });
        if (decision) {
          if (decision.dropAfterUpstream) {
            dropAfterUpstream = true;
            dropAfterLabel = decision.label ?? 'DROP_AFTER_UPSTREAM';
          } else {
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
      }

      const proxyHeaders = { ...req.headers, host: `${target.hostname}:${target.port}` };
      if (proxyHeaders.origin) proxyHeaders.origin = targetBaseUrl;
      if (proxyHeaders.referer) {
        try {
          const refUrl = new URL(proxyHeaders.referer);
          proxyHeaders.referer = `${targetBaseUrl}${refUrl.pathname}${refUrl.search}`;
        } catch { /* ignore */ }
      }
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
            if (dropAfterUpstream) {
              requests.push({
                method: req.method,
                route,
                status: 0,
                upstreamStatus: upRes.statusCode ?? 0,
                reqBytes: reqBody.length,
                resBytes: 0,
                rttMs: Number(rttMs.toFixed(3)),
                fault: dropAfterLabel,
              });
              req.socket.destroy();
              return;
            }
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
    setBootstrapObsConfig(cfg) { bootstrapConfig = cfg; },
    setFaultInterceptor(fn) { faultInterceptor = fn; },
    getRequests() { return [...requests]; },
    resetRequests() { requests.length = 0; },
    async close() {
      await new Promise((r) => server.close(r));
    },
  };
}
