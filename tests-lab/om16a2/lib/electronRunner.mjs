/**
 * OBS MASTER V10 — OM-16A.3 Electron UI Supervisor (`electronRunner.mjs`).
 *
 * Connects `electronDriver.cjs` to the main lab runner (`run-om16a2.mjs`):
 * - Spawns isolated Graphics Engine serving compiled `dist/`
 * - Spawns isolated loopback Mock OBS WebSocket v5 (`127.0.0.1:0`)
 * - Spawns loopback proxy with `/__om16a3_bootstrap__` pre-configured to Mock OBS port
 * - Seeds deterministic synthetic station (15 templates + 2 custom graphics)
 * - Launches sandboxed Electron (`xvfb-run -a` on headless Linux when DISPLAY is inactive)
 * - Captures physical disk I/O snapshots around UI execution
 * - Guarantees full teardown and non-zero failure propagation (never silent success).
 */
import { isDeepStrictEqual } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  connectSseWatcher,
  createIsolatedRuntimeDir,
  createLoopbackProxy,
  detectEnvironmentCapabilities,
  diffDiskIo,
  spawnIsolatedEngine,
} from './engineHarness.mjs';
import { startMockObsServer } from './mockObsServer.mjs';
import { buildSyntheticStation, createSyntheticPngWithTag } from './syntheticFixtures.mjs';
import { DEFAULT_SEED } from './stats.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const DRIVER_PATH = path.resolve(THIS_DIR, '..', 'electronDriver.cjs');

function isDisplayActive(display) {
  if (!display) return false;
  try {
    execFileSync('xdpyinfo', ['-display', display], { stdio: 'ignore', timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export async function runElectronUiSuite({
  buildRoot = null,
  seed = DEFAULT_SEED,
  scenarios = ['H01.1', 'H01.2', 'H01.3', 'H01.4', 'H01.5', 'M1', 'M2', 'M3'],
  m1UiSeconds = 3,
  timeoutMs = 180_000,
} = {}) {
  const caps = detectEnvironmentCapabilities({ buildRoot });
  if (!caps.hasElectronBinary || !caps.hasDistBuild) {
    return {
      executed: false,
      blockedReason: `Falta binario Electron (${caps.hasElectronBinary}) o build dist/ (${caps.hasDistBuild}). Usa --build-root=<copia-desechable-compilada> o compila bajo Node ${caps.expectedNodeVersion}.`,
      ok: false,
      cases: {},
    };
  }
  const headless = process.platform === 'linux' && process.env.OM16_HEADLESS === '1';
  const needXvfb = !headless && process.platform === 'linux' && !isDisplayActive(process.env.DISPLAY);
  if (needXvfb && !caps.hasXvfbRun) {
    return {
      executed: false,
      blockedReason: 'Sin pantalla gráfica activa (DISPLAY) ni xvfb-run disponible.',
      ok: false,
      cases: {},
    };
  }

  const dirs = createIsolatedRuntimeDir('om16a3-el-');
  const outFile = path.join(dirs.root, 'electron-ui-results.json');
  let engine = null;
  let proxy = null;
  let mockObs = null;
  let child = null;
  let watcher = null;
  const episodes = scenarios.includes('H03.3');

  try {
    engine = await spawnIsolatedEngine({
      dataDir: dirs.dataDir,
      staticDir: caps.distDirPath,
      keepDir: true,
      buildRoot,
    });
    mockObs = await startMockObsServer(engine.port);
    proxy = await createLoopbackProxy(engine.baseUrl, {
      bootstrapObsConfig: {
        host: '127.0.0.1',
        port: mockObs.port,
        autoConnect: true,
        useSsl: false,
      },
      onIoSnapshot: () => engine.readDiskIoSnapshot(),
    });

    // Seed deterministic synthetic station before Electron starts
    const stationSeed = await buildSyntheticStation(seed + 1603, { customCount: 2 });
    const seedRes = await engine.request('/api/station/state', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stationSeed),
    });
    if (seedRes.status !== 200) throw new Error(`Failed seeding station for Electron UI: HTTP ${seedRes.status}`);

    if (episodes) {
      const seedEpisode = await engine.request('/api/station/library', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'episode.save', episode: stationSeed.episode }),
      });
      const upload = await engine.request('/api/station/media', {
        method: 'POST', headers: { 'Content-Type': 'image/png', 'X-File-Name': 'om16b4.png' },
        body: createSyntheticPngWithTag('om16b4'),
      });
      if (seedEpisode.status !== 200 || upload.status !== 201) throw new Error('H03.3 fixture failed');
      watcher = connectSseWatcher(engine.baseUrl);
      await watcher.ready;
    }
    const ioBefore = await engine.readDiskIoSnapshot();
    const obsMarkBefore = mockObs.getRpcMark();

    const env = {
      ...process.env,
      HOME: dirs.root,
      XDG_CONFIG_HOME: path.join(dirs.root, 'xdg-config'),
      XDG_CACHE_HOME: path.join(dirs.root, 'xdg-cache'),
      OBS_MASTER_USER_DATA: dirs.userDataDir,
      OBS_MASTER_ENGINE_PORT: String(engine.port),
      OM16A3_APP_URL: proxy.baseUrl,
      OM16A3_ENGINE_DIRECT_URL: engine.baseUrl,
      OM16A3_OBS_PORT: String(mockObs.port),
      OM16A3_DATA_DIR_HASH: engine.dataDirHash,
      OM16A3_UI_OUT_FILE: outFile,
      OM16A3_UI_SCENARIOS: scenarios.join(','),
      OM16A3_M1_UI_SECONDS: String(m1UiSeconds),
      OM16A3_DRIVER_TIMEOUT_MS: String(timeoutMs),
    };
    fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true, mode: 0o700 });
    fs.mkdirSync(env.XDG_CACHE_HOME, { recursive: true, mode: 0o700 });

    const cmd = needXvfb ? 'xvfb-run' : caps.electronBinaryPath;
    const cmdArgs = needXvfb
      ? ['-a', caps.electronBinaryPath, DRIVER_PATH]
      : headless ? ['--ozone-platform=headless', DRIVER_PATH] : [DRIVER_PATH];

    let stdout = '';
    let stderr = '';
    const exitInfo = await new Promise((resolve) => {
      child = spawn(cmd, cmdArgs, {
        cwd: buildRoot ? path.resolve(buildRoot) : dirs.root,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, timeoutMs + 10_000);

      child.once('exit', (code, signal) => {
        clearTimeout(killTimer);
        resolve({ code, signal });
      });
    });

    const ioAfter = await engine.readDiskIoSnapshot();
    const diskIoDelta = diffDiskIo(ioBefore, ioAfter);
    const obsWriteRpcs = mockObs.getWriteRpcsSince(obsMarkBefore);
    const obsReadRpcs = mockObs.getReadRpcsSince(obsMarkBefore);
    const obsStats = mockObs.getStats();

    let parsed = null;
    if (fs.existsSync(outFile)) {
      try { parsed = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { /* ignore */ }
    }

    if (exitInfo.code !== 0 || !parsed || !parsed.ok) {
      return {
        executed: true,
        ok: false,
        exitCode: exitInfo.code,
        signal: exitInfo.signal,
        fatalError: parsed?.fatalError ?? `Electron driver exited with code=${exitInfo.code} signal=${exitInfo.signal}`,
        stderrTail: stderr.split('\n').slice(-15).join('\n'),
        securityAudit: parsed?.securityAudit ?? null,
        cases: parsed?.cases ?? {},
        diskIoDelta,
        obsSummary: { obsStats, readRpcCount: obsReadRpcs.length, writeRpcCount: obsWriteRpcs.length },
      };
    }

    if (episodes) {
      const run = parsed.cases.H03_3;
      run.sse = watcher.getSnapshot();
      watcher.close();
      // Cross-check all renderer edits, including late requests up to process exit.
      await mockObs.close();
      mockObs = null;
      await proxy.close();
      run.proxyWrites = proxy.getRequests().filter(r => r.method !== 'GET' &&
        ['/api/station/state', '/api/station/library'].includes(r.route))
        .map(({ method, route, status }) => ({ method, route, status }));
      proxy = null;
      await engine.stop();
      engine = null;
      const disk = name => JSON.parse(fs.readFileSync(path.join(dirs.dataDir, name), 'utf8'));
      const persisted = (episode, library) => isDeepStrictEqual(run.final.episode, episode)
        && isDeepStrictEqual(run.final.library.episodes, library.episodes);
      run.disk = persisted(disk('station.json').episode, disk('library.json'))
        && !fs.existsSync(path.join(dirs.dataDir, '.episode-sync-journal.json'));
      engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
      run.restart = persisted((await engine.request('/api/station/state')).json.state.episode,
        (await engine.request('/api/station/library')).json.library);
      delete run.final;
    }
    // Attach engine-level session disk I/O context without overwriting per-scenario H01.3 counts
    if (parsed.cases?.V_H01_3) {
      parsed.cases.V_H01_3.engineSessionDiskIoDelta = diskIoDelta;
      if (parsed.cases.V_H01_3.instrumentedPhysicalWrites === null) {
        parsed.cases.V_H01_3.instrumentedPhysicalWrites = diskIoDelta.physicalAtomicWrites;
      }
      if (parsed.cases.V_H01_3.instrumentedFsyncTotalOps === null) {
        parsed.cases.V_H01_3.instrumentedFsyncTotalOps = diskIoDelta.totalFsyncCalls;
      }
    }

    return {
      executed: true,
      ok: true,
      exitCode: exitInfo.code,
      usedXvfb: needXvfb,
      headless,
      electronVersion: parsed.electronVersion,
      chromeVersion: parsed.chromeVersion,
      preloadedObsConfig: parsed.preloadedObsConfig,
      securityAudit: parsed.securityAudit,
      navigationFailures: parsed.navigationFailures,
      rendererCrashes: parsed.rendererCrashes,
      pageErrors: parsed.pageErrors,
      obsSummary: {
        obsStats,
        readRpcCount: obsReadRpcs.length,
        writeRpcCount: obsWriteRpcs.length,
        writeRpcTypes: obsWriteRpcs.map((w) => w.requestType),
      },
      diskIoDelta,
      cases: parsed.cases,
    };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (watcher) watcher.close();
    if (mockObs) await mockObs.close();
    if (proxy) await proxy.close();
    if (engine) await engine.stop();
    dirs.cleanup();
  }
}
