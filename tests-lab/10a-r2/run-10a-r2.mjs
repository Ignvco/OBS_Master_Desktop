/**
 * OBS MASTER V5.0 — Fase 10A-R2 Independent Electron + Overlay Verification Runner
 *
 * Boots the compiled 10A-R2 Graphics Engine + dist/ on an ephemeral loopback port,
 * launches mockObsServerR2 on an ephemeral loopback port, and drives real sandboxed
 * Electron 45.8.1 (main UI BrowserWindow + real local overlay BrowserWindow) with
 * zero outbound network access and zero stream/record commands.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { startMockObsServerR2 } from './mockObsServerR2.mjs';

const WORKTREE = path.resolve(process.argv[2] || process.cwd());
const OUT_DIR = path.resolve(process.argv[3] || path.join(os.tmpdir(), `obs-10a-r2-out-${Date.now()}`));
const SHOTS_DIR = path.join(OUT_DIR, 'screenshots');
fs.mkdirSync(SHOTS_DIR, { recursive: true });

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-10a-r2-runtime-'));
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
  env: {
    PATH: process.env.PATH || '',
    HOME: tmpDir,
    STDQ_DATA_DIR: dataDir,
    STDQ_STATIC_DIR: staticDir,
    OBS_MASTER_ENGINE_PORT: '0',
  },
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
      if (ev.event === 'ready' && ev.port > 0) {
        clearTimeout(timer);
        rl.close();
        resolvePort(ev.port);
      }
    } catch { /* ignore */ }
  });
});

const mockObs = await startMockObsServerR2(enginePort);

async function readEngineStation() {
  const res = await fetch(`http://127.0.0.1:${enginePort}/api/station/state`);
  if (!res.ok) return null;
  const body = await res.json();
  return body.state ?? body;
}

async function seedPublishedGraphicsVisible(visible = true) {
  const cur = await readEngineStation();
  if (!cur || !cur.components) return false;
  const nextComponents = { ...cur.components };
  for (const key of ['lower-third', 'banner', 'ticker']) {
    if (nextComponents[key]) {
      nextComponents[key] = { ...nextComponents[key], visibleInOBS: visible, updatedAt: new Date().toISOString() };
    }
  }
  const patchRes = await fetch(`http://127.0.0.1:${enginePort}/api/station/state`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${enginePort}`,
    },
    body: JSON.stringify({ components: nextComponents }),
  });
  return patchRes.ok;
}

const blockedExternalUrls = [];
let finalEvidence = null;

const ctrlServer = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  const json = (obj, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  try {
    if (u.pathname === '/obs/reset') {
      const studioMode = u.searchParams.get('studioMode') === 'true';
      const virtualCam = u.searchParams.get('virtualCam') === 'true';
      const audioMuted = u.searchParams.get('audioMuted') === 'true';
      const st = mockObs.resetFixture({ studioMode, virtualCamActive: virtualCam, audioMuted });
      await seedPublishedGraphicsVisible(true);
      return json({ ok: true, obs: st, rpcMark: mockObs.getRpcMark() });
    }
    if (u.pathname === '/obs/state') {
      return json({ obs: mockObs.getState(), station: await readEngineStation(), rpcMark: mockObs.getRpcMark() });
    }
    if (u.pathname === '/obs/rpc-since') {
      const mark = Number(u.searchParams.get('mark') || 0);
      return json({ calls: mockObs.getRpcSince(mark), obs: mockObs.getState(), station: await readEngineStation() });
    }
    if (u.pathname === '/obs/fail-item') {
      const sceneName = u.searchParams.get('sceneName');
      const sceneItemId = Number(u.searchParams.get('sceneItemId'));
      if (sceneName && Number.isFinite(sceneItemId)) {
        mockObs.setFailOnSetItem({ sceneName, sceneItemId, comment: 'Simulated OBS SetSceneItemEnabled failure' });
      } else {
        mockObs.setFailOnSetItem(null);
      }
      return json({ ok: true });
    }
    if (u.pathname === '/obs/fail-input-settings') {
      mockObs.setFailOnInputSettings(u.searchParams.get('sourceName') || null);
      return json({ ok: true });
    }
    if (u.pathname === '/obs/fail-group') {
      mockObs.setFailOnGroupList(u.searchParams.get('groupName') || null);
      return json({ ok: true });
    }
    if (u.pathname === '/obs/disconnect') {
      mockObs.disconnectAll(true);
      return json({ ok: true });
    }
    if (u.pathname === '/obs/allow-connect') {
      mockObs.allowConnections();
      return json({ ok: true });
    }
    if (u.pathname === '/obs/vcam') {
      mockObs.setVirtualCam(u.searchParams.get('active') === 'true');
      return json({ ok: true, obs: mockObs.getState() });
    }
    if (u.pathname === '/obs/studio') {
      mockObs.setStudioMode(u.searchParams.get('active') === 'true');
      return json({ ok: true, obs: mockObs.getState() });
    }
    if (u.pathname === '/blocked-external') {
      blockedExternalUrls.push(u.searchParams.get('url') || '');
      return json({ ok: true });
    }
    if (u.pathname === '/report' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        finalEvidence = JSON.parse(body);
        json({ ok: true });
      });
      return;
    }
    json({ error: 'not found' }, 404);
  } catch (err) {
    json({ error: String(err) }, 500);
  }
});

await new Promise((r) => ctrlServer.listen(0, '127.0.0.1', r));
const ctrlPort = ctrlServer.address().port;

const driverPath = path.resolve(import.meta.dirname, 'electronDriverR2.cjs');
const electronBin = path.join(WORKTREE, 'desktop-app', 'node_modules', '.bin', 'electron');
const eProc = spawn(electronBin, [driverPath], {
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
  const killTimer = setTimeout(() => eProc.kill('SIGKILL'), 180_000);
  eProc.once('exit', (code) => { clearTimeout(killTimer); resolveExit(code ?? 1); });
});

const allRpc = mockObs.getAllRpc();
mockObs.close();
ctrlServer.close();
engineProc.kill('SIGTERM');
await new Promise((r) => engineProc.once('exit', r));
fs.rmSync(tmpDir, { recursive: true, force: true });

if (exitCode !== 0 || !finalEvidence) {
  console.error('RUN_10A_R2_FAILED exitCode=', exitCode);
  console.error('STDOUT:', eStdout);
  console.error('STDERR:', eStderr);
  process.exit(1);
}

const forbiddenTypes = new Set([
  'StartStream',
  'StopStream',
  'ToggleStream',
  'StartRecord',
  'StopRecord',
  'ToggleRecord',
  'StartVirtualCam',
  'StopVirtualCam',
  'SetCurrentProfile',
  'SetInputMute',
  'SetInputVolume',
]);
const forbiddenCalls = allRpc.filter((c) => forbiddenTypes.has(c.requestType));

const output = {
  meta: {
    phase: '10A-R2',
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
    verificationScopeNote: 'Verified compiled UI, real local Graphics Engine HTTP/SSE, real local browser overlay DOM, and loopback OBS WebSocket v5 simulator. Real OBS Studio compositor video output on BROADCAST-01 was NOT executed in this phase.',
  },
  evidence: finalEvidence,
  fullSimulatorRpcTrace: allRpc,
};

fs.writeFileSync(path.join(OUT_DIR, 'evidence-10a-r2.json'), JSON.stringify(output, null, 2) + '\n', 'utf8');
console.log('RUN_10A_R2_COMPLETE', JSON.stringify({
  outDir: OUT_DIR,
  totalObsRpcCalls: allRpc.length,
  forbiddenCalls: forbiddenCalls.length,
  blockedExternalRequests: blockedExternalUrls.length,
  screenshots: fs.readdirSync(SHOTS_DIR).sort(),
}, null, 2));
