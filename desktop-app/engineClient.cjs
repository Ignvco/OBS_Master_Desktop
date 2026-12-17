// OBS MASTER V5.0 — Detached Graphics Engine Client & Bounded Supervisor (Fase 03).
// Verifies engine identity (service + protocolVersion + dataDirHash) before connecting,
// never connects to or kills foreign processes on port 3000, and spawns a truly detached
// engine process that survives Electron window close, clean exit, and SIGKILL.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ENGINE_SERVICE_NAME = 'graphics-engine';
const ENGINE_PROTOCOL_VERSION = 1;
const ENGINE_CONTROL_TOKEN_FILE = '.engine-control.token';

function computeDataDirHash(dataDir) {
  return crypto.createHash('sha256').update(path.resolve(dataDir), 'utf8').digest('hex');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function probeEngine({ port, expectedDataDirHash, timeoutMs = 800 }) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/station/health`, {
      signal: AbortSignal.timeout(timeoutMs),
      cache: 'no-store',
    });
    let payload = null;
    try {
      payload = await res.json();
    } catch {
      return { state: 'FOREIGN_PORT_CONFLICT', reason: `Servicio no-JSON en el puerto ${port} (HTTP ${res.status})` };
    }
    if (
      payload &&
      payload.service === ENGINE_SERVICE_NAME &&
      payload.protocolVersion === ENGINE_PROTOCOL_VERSION &&
      payload.dataDirHash === expectedDataDirHash
    ) {
      return { state: 'VERIFIED', health: payload };
    }
    return {
      state: 'FOREIGN_PORT_CONFLICT',
      reason: `El puerto ${port} está ocupado por un servicio ajeno o con otro directorio de datos.`,
      payload,
    };
  } catch (err) {
    const code = err && err.cause && err.cause.code ? err.cause.code : err && err.code;
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') {
      return { state: 'STOPPED' };
    }
    if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      return { state: 'TIMEOUT' };
    }
    return { state: 'STOPPED', error: String(err && err.message ? err.message : err) };
  }
}

async function ensureGraphicsEngine({
  port = 3000,
  dataDir,
  staticDir,
  engineScript,
  execPath = process.execPath,
  useElectronAsNode = true,
  maxSpawnAttempts = 3,
  readyTimeoutMs = 10_000,
}) {
  const absDataDir = path.resolve(dataDir);
  const absStaticDir = path.resolve(staticDir);
  const expectedDataDirHash = computeDataDirHash(absDataDir);

  const initial = await probeEngine({ port, expectedDataDirHash });
  if (initial.state === 'VERIFIED') {
    return { reused: true, pid: null, health: initial.health };
  }
  if (initial.state === 'FOREIGN_PORT_CONFLICT') {
    const err = new Error(initial.reason);
    err.code = 'FOREIGN_PORT_CONFLICT';
    throw err;
  }

  let lastError = 'El motor gráfico no respondió dentro del tiempo esperado.';
  for (let attempt = 1; attempt <= maxSpawnAttempts; attempt += 1) {
    const env = {
      ...process.env,
      STDQ_DATA_DIR: absDataDir,
      STDQ_STATIC_DIR: absStaticDir,
      OBS_MASTER_ENGINE_PORT: String(port),
    };
    if (useElectronAsNode) {
      env.ELECTRON_RUN_AS_NODE = '1';
    } else {
      delete env.ELECTRON_RUN_AS_NODE;
    }

    const child = spawn(execPath, [engineScript], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    const spawnedPid = child.pid;
    let exitedEarly = false;
    child.once('exit', () => { exitedEarly = true; });
    // Crucial: unref immediately so Electron's exit or crash NEVER keeps or kills this service.
    child.unref();

    const deadline = Date.now() + readyTimeoutMs;
    let backoff = 100;
    while (Date.now() < deadline) {
      const check = await probeEngine({ port, expectedDataDirHash, timeoutMs: 600 });
      if (check.state === 'VERIFIED') {
        return { reused: false, pid: spawnedPid, health: check.health };
      }
      if (check.state === 'FOREIGN_PORT_CONFLICT') {
        const err = new Error(check.reason);
        err.code = 'FOREIGN_PORT_CONFLICT';
        throw err;
      }
      if (exitedEarly) break;
      await sleep(backoff);
      backoff = Math.min(500, Math.round(backoff * 1.4));
    }
    lastError = `Intento ${attempt}/${maxSpawnAttempts}: el motor gráfico no alcanzó estado verificado.`;
    if (attempt < maxSpawnAttempts) {
      await sleep(250 * attempt);
    }
  }
  const err = new Error(lastError);
  err.code = 'ENGINE_START_FAILED';
  throw err;
}

async function requestEngineShutdown({ port = 3000, dataDir, timeoutMs = 5_000 }) {
  const absDataDir = path.resolve(dataDir);
  const tokenPath = path.join(absDataDir, ENGINE_CONTROL_TOKEN_FILE);
  let token;
  try {
    token = fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    const err = new Error('No se encontró el token local de control del motor gráfico.');
    err.code = 'MISSING_CONTROL_TOKEN';
    throw err;
  }
  const res = await fetch(`http://127.0.0.1:${port}/api/engine/shutdown`, {
    method: 'POST',
    headers: {
      'X-Engine-Control-Token': token,
    },
    signal: AbortSignal.timeout(3_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error || `No se pudo detener el motor gráfico (HTTP ${res.status})`);
    err.code = 'SHUTDOWN_REJECTED';
    throw err;
  }
  const expectedDataDirHash = computeDataDirHash(absDataDir);
  const lockPath = path.join(absDataDir, '.writer.lock');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const check = await probeEngine({ port, expectedDataDirHash, timeoutMs: 300 });
    if (check.state === 'STOPPED' && !fs.existsSync(lockPath)) return { stopped: true };
    await sleep(60);
  }
  const finalCheck = await probeEngine({ port, expectedDataDirHash, timeoutMs: 300 });
  return { stopped: finalCheck.state === 'STOPPED' };
}

module.exports = {
  ENGINE_SERVICE_NAME,
  ENGINE_PROTOCOL_VERSION,
  ENGINE_CONTROL_TOKEN_FILE,
  computeDataDirHash,
  probeEngine,
  ensureGraphicsEngine,
  requestEngineShutdown,
};
