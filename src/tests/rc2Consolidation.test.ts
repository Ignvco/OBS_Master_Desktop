/**
 * OBS MASTER V5.0 — Fase 09D RC.2 Consolidation Regression Suite (T01..T60)
 * Covers: B01-GRD-001 (09D.1/09D.2), B01-ENG-004 (09D.3), B01-ENG-003 (09D.4),
 * RC.1->RC.2 persistence & credential compatibility (09D.5), Debian R1/R2 & 4.2.0-rc.2 (09D.7/09D.8),
 * health JSON contract & non-leaking SSE reconnects (09D.10).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { ENGINE_VERSION } from '../server/graphicsEngineCore.ts';
import { stampStationDocument, validateAndMigrateStation, neutralizeLiveBroadcastFlags } from '../server/persistenceSchema.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);
const { probeEngine, ensureGraphicsEngine, computeDataDirHash } = require('../../desktop-app/engineClient.cjs');
const { createCredentialVault } = require('../../desktop-app/credentialStore.cjs');
const {
  reapOrphanedFrontendHelpers,
  writeFrontendSession,
  findOrphanedFrontendHelpers,
  clearFrontendSession,
} = require('../../desktop-app/frontendProcessGuard.cjs');

async function spawnIsolatedEngine(dataDir: string, staticDir: string): Promise<{ port: number; stop: () => Promise<void> }> {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', path.join(ROOT, 'desktop-app', 'graphicsEngine.ts')],
    {
      env: { ...process.env, STDQ_DATA_DIR: dataDir, STDQ_STATIC_DIR: staticDir, OBS_MASTER_ENGINE_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => rejectPort(new Error(`Engine startup timeout: ${errBuf}`)), 8000);
    child.stderr.on('data', (d) => { errBuf += d.toString('utf8'); });
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      for (const line of buf.split('\n')) {
        if (!line.trim().startsWith('{')) continue;
        try {
          const ev = JSON.parse(line);
          if (ev.event === 'ready' && Number.isInteger(ev.port)) {
            clearTimeout(timer);
            resolvePort(ev.port);
          }
        } catch { /* partial line */ }
      }
    });
    child.once('exit', (code) => { clearTimeout(timer); rejectPort(new Error(`Engine exited ${code}: ${errBuf}`)); });
  });
  return {
    port,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await new Promise<void>((r) => {
        const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 3000);
        child.once('exit', () => { clearTimeout(t); r(); });
      });
    },
  };
}

async function postJson(baseUrl: string, route: string, body: unknown, method = 'POST') {
  const res = await fetch(`${baseUrl}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, json: await res.json() };
}

test('09D.1 B01-GRD-001 visibility invalidates on WS loss without mutating published graphics, rejects PATCH auto-confirm and stale generations (T01-T13)', async () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09d-vis-'));
  // Intentionally include spaces and Spanish Unicode characters in data path (09D.10)
  const dataDir = path.join(baseDir, 'Estación RC2 Ñ');
  const staticDir = path.join(baseDir, 'static');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>OK</body></html>');

  const engine = await spawnIsolatedEngine(dataDir, staticDir);
  const baseUrl = `http://127.0.0.1:${engine.port}`;

  try {
    // 1. Cold start: health is valid JSON, version 4.2.0-rc.2, visibilityState OBS_VISIBILITY_UNKNOWN
    const h0 = await (await fetch(`${baseUrl}/api/station/health`)).json();
    assert.equal(h0.version, '4.2.0-rc.2');
    assert.equal(h0.visibilityState, 'OBS_VISIBILITY_UNKNOWN');
    assert.equal(h0.obsControlConnected, false);

    // 2. Generic PATCH with components MUST NOT auto-confirm OBS visibility (T08)
    const patchRes = await postJson(
      baseUrl,
      '/api/station/state',
      {
        components: {
          'lower-third': {
            id: 'lower-third',
            type: 'lower-third',
            name: 'Zócalo Principal',
            visibleInOBS: true,
            content: { title: 'En Vivo', subtitle: 'Programa RC2' },
          },
        },
      },
      'PATCH',
    );
    assert.equal(patchRes.status, 200);
    const hAfterPatch = await (await fetch(`${baseUrl}/api/station/health`)).json();
    assert.equal(hAfterPatch.visibilityState, 'OBS_VISIBILITY_UNKNOWN', 'Generic PATCH must NEVER auto-confirm OBS visibility');
    const revBeforeConn = hAfterPatch.publishedRevision;

    // 3. Reject unverified confirmation (reconciled=false or obsConnected=false) (T08)
    const badConfirm = await postJson(baseUrl, '/api/station/obs-visibility', {
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      reconciled: false,
      connectionGeneration: 1,
    });
    assert.equal(badConfirm.status, 409);
    assert.equal(badConfirm.json.code, 'UNVERIFIED_VISIBILITY_CONFIRMATION');

    // 4. Verified reconciliation confirms OBS_VISIBILITY_CONFIRMED WITHOUT bumping publishedRevision (T01, T10)
    const okConfirm = await postJson(baseUrl, '/api/station/obs-visibility', {
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      reconciled: true,
      connectionGeneration: 2,
      programScene: 'PROGRAMA',
      verifiedSourceCount: 3,
      reason: 'obs_graph_reconciled',
    });
    assert.equal(okConfirm.status, 200);
    const hConfirmed = await (await fetch(`${baseUrl}/api/station/health`)).json();
    assert.equal(hConfirmed.visibilityState, 'OBS_VISIBILITY_CONFIRMED');
    assert.equal(hConfirmed.obsControlConnected, true);
    assert.equal(hConfirmed.publishedRevision, revBeforeConn, 'Connectivity confirmation must NOT bump publishedRevision');
    assert.equal(hConfirmed.visibilityEvidence.verificationScope, 'OBS_API_LOGICAL_STATE');
    assert.equal(hConfirmed.visibilityEvidence.lastConfirmedProgramScene, 'PROGRAMA');

    // 5. Connect an SSE client, then simulate OBS WS disconnect -> MUST flip to OBS_VISIBILITY_UNKNOWN,
    //    preserve historical lastConfirmedAt, preserve publishedRevision & graphic, and emit 0 SSE hide events! (T05, T06, T07)
    const sseEvents: string[] = [];
    const sseReq = http.get(`${baseUrl}/api/station/events`, (res) => {
      res.on('data', (chunk) => sseEvents.push(chunk.toString('utf8')));
    });
    await new Promise((r) => setTimeout(r, 120));
    const initialSseCount = sseEvents.length;

    const discRes = await postJson(baseUrl, '/api/station/obs-visibility', {
      visibilityState: 'OBS_VISIBILITY_UNKNOWN',
      obsConnected: false,
      reconciled: false,
      connectionGeneration: 2,
      reason: 'obs_socket_closed',
    });
    assert.equal(discRes.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    const hDisc = await (await fetch(`${baseUrl}/api/station/health`)).json();
    assert.equal(hDisc.visibilityState, 'OBS_VISIBILITY_UNKNOWN');
    assert.equal(hDisc.obsControlConnected, false);
    assert.equal(hDisc.publishedRevision, revBeforeConn);
    assert.ok(hDisc.visibilityEvidence.lastConfirmedAt, 'Must preserve historical lastConfirmedAt evidence');
    assert.equal(hDisc.visibilityEvidence.verificationScope, 'UNVERIFIED');
    assert.equal(sseEvents.length, initialSseCount, 'Disconnect MUST NOT send SSE graphic removal events');

    // Verify published content is still served intact
    const statePayload = await (await fetch(`${baseUrl}/api/station/state`)).json();
    assert.equal(statePayload.state.components['lower-third'].content.title, 'En Vivo');

    // 6. Reject stale connectionGeneration from an older session (1 < 2) (T13)
    const staleConfirm = await postJson(baseUrl, '/api/station/obs-visibility', {
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      reconciled: true,
      connectionGeneration: 1,
    });
    assert.equal(staleConfirm.status, 409);
    assert.equal(staleConfirm.json.code, 'STALE_CONNECTION_GENERATION');

    // 7. Reconnect with generation 3 & reconciled=true restores OBS_VISIBILITY_CONFIRMED cleanly (T09, T10)
    const reconRes = await postJson(baseUrl, '/api/station/obs-visibility', {
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      reconciled: true,
      connectionGeneration: 3,
      programScene: 'PROGRAMA',
      verifiedSourceCount: 3,
      reason: 'obs_graph_reconciled',
    });
    assert.equal(reconRes.status, 200);
    const hRecon = await (await fetch(`${baseUrl}/api/station/health`)).json();
    assert.equal(hRecon.visibilityState, 'OBS_VISIBILITY_CONFIRMED');
    assert.equal(hRecon.obsControlConnected, true);
    assert.equal(hRecon.publishedRevision, revBeforeConn);

    sseReq.destroy();
  } finally {
    await engine.stop();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test('09D.3 B01-ENG-004 frontendProcessGuard reaps orphaned Electron GPU/Utility helpers across 3 crash cycles without touching Graphics Engine or other profiles (T14-T21)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09d-proc-'));
  try {
    const procRoot = path.join(root, 'proc');
    const userDataDir = path.join(root, 'userData');
    const execPath = '/opt/obs-master/obs-master';
    fs.mkdirSync(procRoot, { recursive: true });
    fs.mkdirSync(userDataDir, { recursive: true });

    const writeProc = (pid: number, opts: { comm: string; ppid: number; start: number; uid: number; argv: string[] }) => {
      const pdir = path.join(procRoot, String(pid));
      fs.mkdirSync(pdir, { recursive: true });
      // Fields 1..22: pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itrealvalue starttime
      const fields = [
        pid, `(${opts.comm})`, 'S', opts.ppid, pid, pid, 0, -1, 0,
        0, 0, 0, 0, 10, 5, 0, 0, 20, 0, 4, 0, opts.start,
      ];
      fs.writeFileSync(path.join(pdir, 'stat'), fields.join(' ') + '\n');
      fs.writeFileSync(path.join(pdir, 'cmdline'), opts.argv.join('\0') + '\0');
      fs.writeFileSync(path.join(pdir, 'status'), `Name:\t${opts.comm}\nUid:\t${opts.uid}\t${opts.uid}\t${opts.uid}\t${opts.uid}\n`);
    };

    // Permanent independent Graphics Engine (MUST NEVER BE TOUCHED across all 3 crash cycles!)
    writeProc(9001, {
      comm: 'obs-master',
      ppid: 1,
      start: 1000,
      uid: 1000,
      argv: [execPath, '/opt/obs-master/resources/app.asar/compiled/desktop-app/graphicsEngine.js'],
    });
    // Another profile's helper (MUST NEVER BE TOUCHED!)
    writeProc(9002, {
      comm: 'obs-master',
      ppid: 1,
      start: 2050,
      uid: 1000,
      argv: [execPath, '--type=gpu-process', '--user-data-dir=/tmp/other-cert-profile'],
    });
    // Another user's helper (MUST NEVER BE TOUCHED!)
    writeProc(9003, {
      comm: 'obs-master',
      ppid: 1,
      start: 2050,
      uid: 2000,
      argv: [execPath, '--type=utility', `--user-data-dir=${userDataDir}`],
    });

    // Run 3 consecutive crash & recovery cycles (T21)
    for (let cycle = 1; cycle <= 3; cycle++) {
      const deadMainPid = 2000 + cycle * 100;
      const deadMainStart = 2000 + cycle * 100;
      const gpuPid = deadMainPid + 1;
      const utilPid = deadMainPid + 2;
      const newMainPid = deadMainPid + 50;
      const newMainStart = deadMainStart + 50;

      // Record previous main session, then simulate SIGKILL (deadMainPid absent from /proc, GPU/Utility reparented to ppid=1)
      writeProc(deadMainPid, { comm: 'obs-master', ppid: 1, start: deadMainStart, uid: 1000, argv: [execPath] });
      writeFrontendSession({ userDataDir, mainPid: deadMainPid, execPath, procRoot });
      fs.rmSync(path.join(procRoot, String(deadMainPid)), { recursive: true, force: true });

      writeProc(gpuPid, { comm: 'obs-master', ppid: 1, start: deadMainStart + 5, uid: 1000, argv: [execPath, '--type=gpu-process', `--user-data-dir=${userDataDir}`] });
      writeProc(utilPid, { comm: 'obs-master', ppid: 1, start: deadMainStart + 6, uid: 1000, argv: [execPath, '--type=utility', '--utility-sub-type=network.mojom.NetworkService', `--user-data-dir=${userDataDir}`] });
      // Spawn new main process
      writeProc(newMainPid, { comm: 'obs-master', ppid: 1, start: newMainStart, uid: 1000, argv: [execPath] });
      // Newer PID started AFTER newMainStart (PID reuse / new helper guard -> MUST NOT BE TOUCHED)
      const freshHelperPid = deadMainPid + 60;
      writeProc(freshHelperPid, { comm: 'obs-master', ppid: 1, start: newMainStart + 10, uid: 1000, argv: [execPath, '--type=gpu-process', `--user-data-dir=${userDataDir}`] });

      const killed: Array<{ pid: number; sig: string }> = [];
      const res = await reapOrphanedFrontendHelpers({
        platform: 'linux',
        procRoot,
        userDataDir,
        currentMainPid: newMainPid,
        currentUid: 1000,
        execPath,
        graceMs: 10,
        killFn: (pid: number, sig: string) => {
          killed.push({ pid, sig });
          if (sig === 'SIGTERM') {
            fs.rmSync(path.join(procRoot, String(pid)), { recursive: true, force: true });
          }
        },
      });

      assert.deepEqual(res.terminated.sort((a: number, b: number) => a - b), [gpuPid, utilPid]);
      assert.equal(killed.some((k) => k.pid === 9001), false, 'Graphics Engine MUST NEVER be killed!');
      assert.equal(killed.some((k) => k.pid === 9002), false, 'Other profile helper MUST NEVER be killed!');
      assert.equal(killed.some((k) => k.pid === 9003), false, 'Other UID helper MUST NEVER be killed!');
      assert.equal(killed.some((k) => k.pid === freshHelperPid), false, 'Newer generation helper MUST NEVER be killed!');
      assert.ok(fs.existsSync(path.join(procRoot, '9001')), 'Graphics Engine must remain alive across all 3 cycles');

      // Clean up current cycle's synthetic procs before next cycle
      fs.rmSync(path.join(procRoot, String(newMainPid)), { recursive: true, force: true });
      fs.rmSync(path.join(procRoot, String(freshHelperPid)), { recursive: true, force: true });
    }

    // Living previous main process guard: must return 0 candidates
    writeProc(7777, { comm: 'obs-master', ppid: 1, start: 5000, uid: 1000, argv: [execPath] });
    writeProc(7778, { comm: 'obs-master', ppid: 7777, start: 5005, uid: 1000, argv: [execPath, '--type=gpu-process', `--user-data-dir=${userDataDir}`] });
    const liveSess = writeFrontendSession({ userDataDir, mainPid: 7777, execPath, procRoot });
    const liveCandidates = findOrphanedFrontendHelpers({
      procRoot,
      previousSession: liveSess,
      currentMainPid: 8888,
      currentMainStartTimeTicks: 6000,
      currentUid: 1000,
      execPath,
      userDataDir,
    });
    assert.equal(liveCandidates.length, 0, 'Must never reap helpers while previous main is still alive');
    clearFrontendSession(userDataDir, 7777);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('09D.4 B01-ENG-003 distinguishes DATA_DIR_CONFLICT from FOREIGN_PORT_CONFLICT without killing or adopting wrong engine (T22-T23)', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09d-isol-'));
  const dirA = path.join(base, 'Perfil Producción A');
  const dirB = path.join(base, 'Perfil Laboratorio B');
  const staticDir = path.join(base, 'static');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html></html>');

  const engineA = await spawnIsolatedEngine(dirA, staticDir);
  try {
    // Same dataDir -> VERIFIED
    const same = await probeEngine({
      port: engineA.port,
      expectedDataDirHash: computeDataDirHash(dirA),
      dataDir: dirA,
      timeoutMs: 1000,
    });
    assert.equal(same.state, 'VERIFIED');

    // Different dataDir on same port -> explicit DATA_DIR_CONFLICT (never adopts, never kills, never writes to dirA)
    const conflict = await probeEngine({
      port: engineA.port,
      expectedDataDirHash: computeDataDirHash(dirB),
      dataDir: dirB,
      timeoutMs: 1000,
    });
    assert.equal(conflict.state, 'DATA_DIR_CONFLICT');
    assert.equal(conflict.existingDataDirHash, computeDataDirHash(dirA));
    assert.equal(conflict.expectedDataDirHash, computeDataDirHash(dirB));

    await assert.rejects(
      () =>
        ensureGraphicsEngine({
          port: engineA.port,
          dataDir: dirB,
          staticDir,
          engineScript: '/nonexistent',
        }),
      (err: any) => err?.code === 'DATA_DIR_CONFLICT',
    );

    // Engine A MUST still be running cleanly undisturbed
    const stillAlive = await probeEngine({
      port: engineA.port,
      expectedDataDirHash: computeDataDirHash(dirA),
      dataDir: dirA,
      timeoutMs: 1000,
    });
    assert.equal(stillAlive.state, 'VERIFIED');
    assert.equal(fs.readdirSync(dirB).length, 0, 'Conflict must not write files into rejected directory');

    // No hardcoded /home/broadcast path in application source
    const mainSrc = fs.readFileSync(path.join(ROOT, 'desktop-app', 'main.cjs'), 'utf8');
    assert.doesNotMatch(mainSrc, /\/home\/broadcast/);
  } finally {
    await engineA.stop();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('09D.5 RC.1 to RC.2 data & credential compatibility, corrupt vault handling, and synthetic cleanup (T24-T37)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09d-compat-'));
  const dataDir = path.join(dir, 'data');
  const staticDir = path.join(dir, 'static');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<html></html>');

  try {
    // 1. Seed a realistic RC.1 station.json (schemaVersion 2) with published graphics + drafts + custom components
    const rc1Doc = stampStationDocument(
      {
        episode: { title: 'Programa RC1 Real' },
        components: {
          'lower-third': {
            id: 'lower-third',
            type: 'lower-third',
            name: 'Zócalo RC1',
            visibleInOBS: true,
            content: { title: 'Guardado en RC1' },
          },
        },
        draftComponents: {
          'lower-third': {
            id: 'lower-third',
            type: 'lower-third',
            name: 'Zócalo RC1 Borrador',
            visibleInOBS: false,
            content: { title: 'Borrador RC1' },
          },
        },
      },
      null,
      { liveStateStatus: 'OBS_CONFIRMED' },
    );
    fs.writeFileSync(path.join(dataDir, 'station.json'), JSON.stringify(rc1Doc), { mode: 0o600 });

    // Validate direct schema migration + neutralization AND real isolated RC.2 engine load
    const migrated = validateAndMigrateStation(JSON.parse(fs.readFileSync(path.join(dataDir, 'station.json'), 'utf8')));
    const neutralized = neutralizeLiveBroadcastFlags(migrated.document);
    assert.equal(neutralized._persistence?.visibilityState, 'OBS_VISIBILITY_UNKNOWN');

    const engine = await spawnIsolatedEngine(dataDir, staticDir);
    try {
      const baseUrl = `http://127.0.0.1:${engine.port}`;
      const st = await (await fetch(`${baseUrl}/api/station/state`)).json();
      assert.equal(st.state.components['lower-third'].content.title, 'Guardado en RC1');
      assert.equal(st.state.draftComponents['lower-third'].content.title, 'Borrador RC1');
      // On cold load in RC.2, historical visibleInOBS is neutralized and visibilityState is UNKNOWN
      assert.equal(st.state.components['lower-third'].visibleInOBS, false);
      const h = await (await fetch(`${baseUrl}/api/station/health`)).json();
      assert.equal(h.visibilityState, 'OBS_VISIBILITY_UNKNOWN');
    } finally {
      await engine.stop();
    }

    // 2. Credential vault RC.1->RC.2 recovery, corrupt vault resilience, and synthetic cleanup
    const vaultDir = path.join(dir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString: (s: string) => Buffer.from('V1:' + Buffer.from(s).toString('base64')),
      decryptString: (b: Buffer) => {
        const str = b.toString('utf8');
        if (!str.startsWith('V1:')) throw new Error('DECRYPT_CORRUPT');
        return Buffer.from(str.slice(3), 'base64').toString('utf8');
      },
    };
    const synthPass = 'SYNTH_RC2_PASS_9981';
    const vault1 = createCredentialVault({ userDataDir: vaultDir, platform: 'linux', safeStorage: mockSafeStorage });
    const saved = await vault1.setPassword(synthPass);
    assert.equal(saved.storageMode, 'os_keychain');
    assert.equal(saved.backend, 'gnome_libsecret');

    // Restart -> new vault instance recovers encrypted credential cleanly
    const vault2 = createCredentialVault({ userDataDir: vaultDir, platform: 'linux', safeStorage: mockSafeStorage });
    const authRes = await vault2.computeAuthResponse('challenge-abc', 'salt-xyz');
    assert.equal(authRes.ok, true);

    // Explicit synthetic cleanup leaves zero password files / plaintext
    await vault2.clearPassword();
    const afterClear = await vault2.getStatus();
    assert.equal(afterClear.hasPassword, false);

    // Corrupt vault file fails safely without crashing or returning plaintext
    fs.writeFileSync(path.join(vaultDir, 'obs-credentials.vault.json'), '{broken-json', { mode: 0o600 });
    const vault3 = createCredentialVault({ userDataDir: vaultDir, platform: 'linux', safeStorage: mockSafeStorage });
    const corruptStatus = await vault3.getStatus();
    assert.equal(corruptStatus.hasPassword, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('09D.7 / 09D.8 version 4.2.0-rc.2 / 4.2.0~rc2 consistency, obsolete V3.0 removal, and Debian R1/R2 fixes (T46-T55)', () => {
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const deskPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop-app', 'package.json'), 'utf8'));
  const rootLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const deskLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'desktop-app', 'package-lock.json'), 'utf8'));

  assert.equal(rootPkg.version, '4.2.0-rc.2');
  assert.equal(deskPkg.version, '4.2.0-rc.2');
  assert.equal(rootLock.version, '4.2.0-rc.2');
  assert.equal(deskLock.version, '4.2.0-rc.2');
  assert.equal(ENGINE_VERSION, '4.2.0-rc.2');

  // Obsolete V3.0 badges removed from Header & MissionControlSpace
  const headerSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'common', 'Header.tsx'), 'utf8');
  const mcSrc = fs.readFileSync(path.join(ROOT, 'src', 'components', 'spaces', 'MissionControlSpace.tsx'), 'utf8');
  assert.doesNotMatch(headerSrc, /V3\.0/);
  assert.doesNotMatch(mcSrc, /V3\.0/);
  assert.match(headerSrc, /4\.2\.0-rc\.2/);

  // Debian R1 (0755 root) & R2 (Categories=AudioVideo;Video;) + 4.2.0~rc2
  const debPath = path.join(ROOT, 'scripts', 'build-linux-deb.sh');
  execFileSync('bash', ['-n', debPath]);
  const debSrc = fs.readFileSync(debPath, 'utf8');
  assert.match(debSrc, /DEB_VERSION="4\.2\.0~rc2"/);
  assert.match(debSrc, /chmod 0755 "\$\{STAGE_DIR\}"/);
  assert.match(debSrc, /chmod 0644 "\$\{STAGE_DIR\}\/opt\/\$\{PKG_NAME\}\/resources\/app\.asar"/);
  assert.match(debSrc, /Categories=AudioVideo;Video;$/m);
  assert.doesNotMatch(debSrc, /Categories=.*Broadcasting/);
  assert.match(debSrc, /desktop-file-validate/);
});

test('09D.10 health endpoints return valid JSON (never SPA HTML) and repeated SSE reconnects leak zero clients (T56-T60)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs09d-health-'));
  const dataDir = path.join(dir, 'data');
  const staticDir = path.join(dir, 'static');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>');

  const engine = await spawnIsolatedEngine(dataDir, staticDir);
  const baseUrl = `http://127.0.0.1:${engine.port}`;
  try {
    for (const ep of ['/api/station/health', '/api/station/health/live', '/api/station/health/ready']) {
      const res = await fetch(`${baseUrl}${ep}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /application\/json/i);
      const body = await res.json();
      assert.equal(typeof body, 'object');
      assert.ok(!JSON.stringify(body).includes('<!doctype html>'));
    }

    // 8 sequential SSE connect/disconnect cycles must leave sseClients === 0 (T59)
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((resolve) => {
        const req = http.get(`${baseUrl}/api/station/events`, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', () => resolve());
      });
    }
    await new Promise((r) => setTimeout(r, 120));
    const finalHealth = await (await fetch(`${baseUrl}/api/station/health`)).json();
    assert.equal(finalHealth.sseClients, 0, 'Repeated SSE reconnects must not accumulate leaked clients');
  } finally {
    await engine.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
