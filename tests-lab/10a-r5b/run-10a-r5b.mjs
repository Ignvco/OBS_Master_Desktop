/**
 * OBS MASTER V5.0 — Fase 10A-R5B Independent Electron Integration Runner (Step 4)
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startMockObsServerR5B } from './mockObsServerR5B.mjs';

const WORKTREE = path.resolve(process.argv[2] || process.cwd());
const OUT_DIR = path.resolve(process.argv[3] || path.join(os.tmpdir(), `obs-10a-r5b-out-${Date.now()}`));
const SHOTS_DIR = path.join(OUT_DIR, 'screenshots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-10a-r5b-runtime-'));
const dataDir = path.join(tmpDir, 'data');
const userDataDir = path.join(tmpDir, 'userdata');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(userDataDir, { recursive: true });

const engineEntry = path.join(WORKTREE, 'desktop-app', 'compiled', 'desktop-app', 'graphicsEngine.js');
const staticDir = path.join(WORKTREE, 'dist');
if (!fs.existsSync(engineEntry) || !fs.existsSync(path.join(staticDir, 'index.html'))) {
  console.error('Missing compiled artifacts. Run build and desktop:server first.');
  process.exit(2);
}

const engineProc = spawn(process.execPath, [engineEntry], {
  env: { PATH: process.env.PATH || '', HOME: tmpDir, STDQ_DATA_DIR: dataDir, STDQ_STATIC_DIR: staticDir, OBS_MASTER_ENGINE_PORT: '0' },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let engineStderr = '';
engineProc.stderr.on('data', (d) => { engineStderr += d.toString('utf8'); });

const enginePort = await new Promise((resolvePort, rejectPort) => {
  const timer = setTimeout(() => rejectPort(new Error(`Graphics Engine timeout: ${engineStderr}`)), 12_000);
  const rl = createInterface({ input: engineProc.stdout });
  rl.on('line', (line) => {
    if (!line.startsWith('{')) return;
    try {
      const ev = JSON.parse(line);
      if (ev.event === 'ready' && ev.port > 0) { clearTimeout(timer); rl.close(); resolvePort(ev.port); }
    } catch { /* ignore */ }
  });
});

const mockObs = await startMockObsServerR5B(enginePort);
const blockedExternalUrls = [];
let finalEvidence = null;

const ctrlServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const json = (obj, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  try {
    if (u.pathname === '/obs/reset') {
      const st = mockObs.resetFixture();
      return json({ ok: true, obs: st, rpcMark: mockObs.getRpcMark() });
    }
    if (u.pathname === '/obs/state') {
      return json({ obs: mockObs.getState(), rpcMark: mockObs.getRpcMark() });
    }
    if (u.pathname === '/obs/has-input') {
      return json({ exists: mockObs.hasInputInScenes(u.searchParams.get('name') || '') });
    }
    if (u.pathname === '/obs/rpc-since') {
      const mark = Number(u.searchParams.get('mark') || 0);
      return json({ calls: mockObs.getRpcSince(mark), obs: mockObs.getState() });
    }
    if (u.pathname === '/obs/arm-hook') {
      mockObs.armHook({
        onRpc: u.searchParams.get('onRpc') || 'GetSceneList',
        matchCallIndex: Number(u.searchParams.get('matchCallIndex') || 1),
        delayMs: Number(u.searchParams.get('delayMs') || 100),
        injectEvent: u.searchParams.get('injectEvent') || 'input_settings_changed',
        inputName: u.searchParams.get('inputName') || 'CAMARA_INVITADO_AJENA',
      });
      return json({ ok: true });
    }
    if (u.pathname === '/blocked-external') {
      blockedExternalUrls.push(u.searchParams.get('url') || '');
      return json({ ok: true });
    }
    if (u.pathname === '/report' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => { finalEvidence = JSON.parse(body); json({ ok: true }); });
      return;
    }
    json({ error: 'not found' }, 404);
  } catch (err) {
    json({ error: String(err) }, 500);
  }
});

await new Promise((r) => ctrlServer.listen(0, '127.0.0.1', r));
const ctrlPort = ctrlServer.address().port;

const driverPath = path.resolve(import.meta.dirname, 'electronDriverR5B.cjs');
const electronBin = path.join(WORKTREE, 'desktop-app', 'node_modules', '.bin', 'electron');
const flags = process.platform === 'linux' && process.env.STDQ_QA_HEADLESS === '1'
  ? ['--ozone-platform=headless', '--disable-gpu'] : [];
const eProc = spawn(electronBin, [...flags, driverPath], {
  env: {
    PATH: process.env.PATH || '',
    HOME: tmpDir,
    ELECTRON_ENABLE_LOGGING: '1',
    LAB_APP_URL: `http://127.0.0.1:${enginePort}`,
    LAB_OBS_PORT: String(mockObs.port),
    LAB_CTRL_URL: `http://127.0.0.1:${ctrlPort}`,
    LAB_SHOTS_DIR: SHOTS_DIR,
    LAB_USER_DATA_DIR: userDataDir,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let eStdout = '';
let eStderr = '';
eProc.stdout.on('data', (d) => { eStdout += d.toString('utf8'); });
eProc.stderr.on('data', (d) => { eStderr += d.toString('utf8'); });

const exitCode = await new Promise((resolveExit) => {
  const killTimer = setTimeout(() => eProc.kill('SIGKILL'), 150_000);
  eProc.once('exit', (code) => { clearTimeout(killTimer); resolveExit(code ?? 1); });
});

const allRpc = mockObs.getAllRpc();
mockObs.close();
ctrlServer.close();
engineProc.kill('SIGTERM');
await new Promise((r) => engineProc.once('exit', r));
fs.rmSync(tmpDir, { recursive: true, force: true });

if (exitCode !== 0 || !finalEvidence) {
  console.error('RUN_10A_R5B_FAILED exitCode=', exitCode);
  console.error('STDOUT:', eStdout);
  console.error('STDERR:', eStderr);
  process.exit(1);
}

const forbiddenTypes = new Set([
  'StartStream', 'StopStream', 'ToggleStream',
  'StartRecord', 'StopRecord', 'ToggleRecord',
  'StartVirtualCam', 'StopVirtualCam', 'SetCurrentProfile',
  'SetInputMute', 'SetInputVolume',
]);
const forbiddenCalls = allRpc.filter((c) => forbiddenTypes.has(c.requestType));

const output = {
  meta: {
    phase: '10A-R5B-ELECTRON',
    executedAtUtc: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
    electronVersion: JSON.parse(fs.readFileSync(path.join(WORKTREE, 'desktop-app', 'package.json'), 'utf8')).devDependencies.electron,
    rcVersion: JSON.parse(fs.readFileSync(path.join(WORKTREE, 'package.json'), 'utf8')).version,
    blockedExternalNetworkRequests: blockedExternalUrls,
    forbiddenCallsCount: forbiddenCalls.length,
    forbiddenCalls,
    totalObsRpcCallsRecorded: allRpc.length,
    obsRealVideoVerified: false,
  },
  evidence: finalEvidence,
  fullSimulatorRpcTrace: allRpc,
};

fs.writeFileSync(path.join(OUT_DIR, 'evidence-10a-r5b.json'), JSON.stringify(output, null, 2) + '\n', 'utf8');
console.log('RUN_10A_R5B_COMPLETE', JSON.stringify({
  outDir: OUT_DIR,
  totalObsRpcCallsRecorded: allRpc.length,
  forbiddenCallsCount: forbiddenCalls.length,
  blockedExternalRequests: blockedExternalUrls.length,
}));
