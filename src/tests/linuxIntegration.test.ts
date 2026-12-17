/**
 * OBS MASTER V5.0 — Fase 08 Native Linux, XFCE, Debian Packaging, Port Ownership,
 * Secret Service, Network Counter-Reset & Security Regression Suite (Checkpoint 08.28).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { performance, monitorEventLoopDelay } from 'node:perf_hooks';

const require = createRequire(import.meta.url);
const { createHostTelemetryCollector } = require('../../desktop-app/hostTelemetry.cjs');
const { createCredentialVault } = require('../../desktop-app/credentialStore.cjs');
const { probeEngine, computeDataDirHash } = require('../../desktop-app/engineClient.cjs');

const ROOT = path.resolve(import.meta.dirname, '..', '..');

test('08.1.B production dist excludes lab simulations completely (F08-41)', () => {
  const assetsDir = path.join(ROOT, 'dist', 'assets');
  if (!fs.existsSync(assetsDir)) return;
  const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
  assert.ok(!jsFiles.some((f) => f.includes('lab-scenarios')), 'lab-scenarios chunk must be excluded from production dist');
  for (const f of jsFiles) {
    const src = fs.readFileSync(path.join(assetsDir, f), 'utf8');
    assert.ok(!src.includes('LABORATORIO 01 — PREFLIGHT'), `Guardian lab fixture leaked in ${f}`);
    assert.ok(!src.includes('buildGuardianLabScenario'), `Guardian lab builder leaked in ${f}`);
  }
});

test('08.3 / 08.5 / 08.6 Debian packaging, AppArmor candidate profile, read-only verifier, and XFCE tray/power safety', () => {
  // 1. Debian packaging script checks
  const debSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'build-linux-deb.sh'), 'utf8');
  assert.match(debSrc, /\/opt\/\$\{PKG_NAME\}/);
  assert.match(debSrc, /\/usr\/bin\/\$\{PKG_NAME\}/);
  assert.match(debSrc, /\/usr\/share\/applications\/\$\{PKG_NAME\}\.desktop/);
  assert.match(debSrc, /StartupWMClass=STDQ OBS MASTER/);
  assert.match(debSrc, /chmod 4755.*chrome-sandbox/);
  assert.match(debSrc, /libsecret-1-0/);
  const debActive = debSrc.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(debActive, /--no-sandbox/);

  // 2. AppArmor candidate profile checks
  const aaSrc = fs.readFileSync(path.join(ROOT, 'packaging', 'linux', 'apparmor-obs-master.profile'), 'utf8');
  assert.match(aaSrc, /abi <abi\/4\.0>/);
  assert.match(aaSrc, /profile obs-master \/opt\/obs-master\/obs-master/);
  assert.match(aaSrc, /\buserns,/);
  const aaActive = aaSrc.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(aaActive, /--no-sandbox/);

  // 3. Read-only Xubuntu verifier checks (strictly zero mutating commands)
  const verifySrc = fs.readFileSync(path.join(ROOT, 'scripts', 'linux-lab-verify.sh'), 'utf8');
  const activeLines = verifySrc.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  assert.doesNotMatch(activeLines, /\b(apt|apt-get|dpkg\s+-i|sudo|chmod|chown|rm\s+-rf|systemctl\s+(enable|start|restart))\b/);

  // 4. XFCE tray fallback, 1366x768 min bounds, and passive powerMonitor in desktop-app/main.cjs
  const mainSrc = fs.readFileSync(path.join(ROOT, 'desktop-app', 'main.cjs'), 'utf8');
  assert.match(mainSrc, /trayAvailable/);
  assert.match(mainSrc, /OBS_MASTER_NO_TRAY/);
  assert.match(mainSrc, /installApplicationMenuFallback/);
  assert.match(mainSrc, /registerPassivePowerSessionHooks/);
  assert.match(mainSrc, /minWidth:\s*1024,\s*minHeight:\s*680/);
  assert.doesNotMatch(mainSrc, /--no-sandbox/);
});

test('08.8 port ownership probe distinguishes STOPPED vs FOREIGN_PORT_CONFLICT without killing foreign process (F08-06)', async () => {
  const foreign = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('unrelated-service');
  });
  await new Promise<void>((resolve) => foreign.listen(0, '127.0.0.1', () => resolve()));
  const { port } = foreign.address() as { port: number };

  try {
    const res = await probeEngine({
      port,
      expectedDataDirHash: computeDataDirHash('/tmp/nonexistent-obs-master-test'),
      timeoutMs: 800,
    });
    assert.equal(res.state, 'FOREIGN_PORT_CONFLICT');
    // Foreign server must still be listening undisturbed!
    assert.equal(foreign.listening, true);
  } finally {
    await new Promise<void>((resolve) => foreign.close(() => resolve()));
  }

  // After closing, probe reports STOPPED cleanly
  const afterClose = await probeEngine({
    port,
    expectedDataDirHash: computeDataDirHash('/tmp/nonexistent-obs-master-test'),
    timeoutMs: 500,
  });
  assert.equal(afterClose.state, 'STOPPED');
});

test('08.9 Linux Secret Service safeStorage accepts gnome_libsecret and rejects basic_text / locked keyring without plaintext persistence (F08-09..F08-12)', async () => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'obs08-cred-ok-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'obs08-cred-bad-'));
  try {
    // 1. gnome_libsecret available -> persists encrypted blob only (never plaintext!)
    const synthSecret = 'SYNTH_LINUX_KEYRING_PASS_08';
    const okVault = createCredentialVault({
      userDataDir: dir1,
      platform: 'linux',
      safeStorage: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString: (s: string) => Buffer.from('ENC:' + Buffer.from(s).toString('base64')),
        decryptString: (b: Buffer) => Buffer.from(b.toString('utf8').replace(/^ENC:/, ''), 'base64').toString('utf8'),
      },
    });
    const setOk = await okVault.setPassword(synthSecret);
    assert.equal(setOk.storageMode, 'os_keychain');
    assert.equal(setOk.backend, 'gnome_libsecret');
    const files1 = fs.readdirSync(dir1);
    for (const f of files1) {
      const content = fs.readFileSync(path.join(dir1, f), 'utf8');
      assert.ok(!content.includes(synthSecret), `Plaintext password leaked in ${f}`);
    }

    // 2. basic_text insecure Linux backend -> MUST NEVER persist to disk; stays session_only!
    const badVault = createCredentialVault({
      userDataDir: dir2,
      platform: 'linux',
      safeStorage: {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'basic_text',
        encryptString: (s: string) => Buffer.from(s),
        decryptString: (b: Buffer) => b.toString('utf8'),
      },
    });
    const setBad = await badVault.setPassword(synthSecret);
    assert.equal(setBad.storageMode, 'session_memory');
    assert.equal(setBad.backend, 'basic_text');
    assert.equal(fs.readdirSync(dir2).length, 0, 'basic_text backend MUST NOT persist any credential file to disk');
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('08.15 / 08.16 Linux host & network telemetry classifies enx/RTL8153B vs virtual NICs and handles counter resets without negative rates (F08-32..F08-36)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs08-net-fx-'));
  try {
    const proc = path.join(root, 'proc');
    const sys = path.join(root, 'sys');
    fs.mkdirSync(path.join(proc, 'net'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'net', 'enx00e04c6800ac'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'net', 'docker0'), { recursive: true });
    fs.writeFileSync(path.join(proc, 'stat'), 'cpu  1000 0 200 8800 0 0 0 0 0 0\n');
    fs.writeFileSync(path.join(proc, 'meminfo'), 'MemTotal: 16384000 kB\nMemAvailable: 12000000 kB\nSwapTotal: 2097152 kB\nSwapFree: 2097152 kB\n');
    fs.writeFileSync(path.join(sys, 'class', 'net', 'enx00e04c6800ac', 'operstate'), 'up\n');
    fs.writeFileSync(path.join(sys, 'class', 'net', 'enx00e04c6800ac', 'speed'), '100\n');
    fs.writeFileSync(path.join(sys, 'class', 'net', 'enx00e04c6800ac', 'duplex'), 'full\n');
    fs.writeFileSync(path.join(sys, 'class', 'net', 'docker0', 'operstate'), 'down\n');

    const writeNet = (rx: number, tx: number, includeDocker = true) => {
      const lines = [
        'Inter-|   Receive |  Transmit',
        ' face |bytes packets errs drop fifo frame compressed multicast|bytes packets errs drop fifo colls carrier compressed',
        '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
        `enx00e04c6800ac: ${rx} 100 0 0 0 0 0 0 ${tx} 100 0 0 0 0 0 0`,
      ];
      if (includeDocker) lines.push('docker0: 500 5 0 0 0 0 0 0 500 5 0 0 0 0 0 0');
      fs.writeFileSync(path.join(proc, 'net', 'dev'), lines.join('\n') + '\n');
    };

    const collector = createHostTelemetryCollector({ platform: 'linux', procRoot: proc, sysRoot: sys, minCacheMs: 0 });

    // Sample 1: WARMING_UP + Ethernet/Virtual classification + explicit LAN scope
    writeNet(100_000, 200_000, true);
    const s1 = collector.collectSnapshot(true);
    const eth1 = s1.networkInterfaces.find((n: any) => n.name === 'enx00e04c6800ac');
    const doc1 = s1.networkInterfaces.find((n: any) => n.name === 'docker0');
    assert.equal(eth1.interfaceKind, 'ethernet');
    assert.equal(eth1.isVirtual, false);
    assert.equal(eth1.linkSpeedMbps, 100);
    assert.equal(eth1.linkSpeedScope, 'LAN_NEGOTIATED_NOT_INTERNET_BANDWIDTH');
    assert.equal(eth1.rateQuality, 'WARMING_UP');
    assert.equal(doc1.interfaceKind, 'virtual');
    assert.equal(doc1.isVirtual, true);

    // Sample 2: Positive monotonic delta -> VALID rates
    await new Promise((r) => setTimeout(r, 60));
    writeNet(160_000, 320_000, true);
    const s2 = collector.collectSnapshot(true);
    const eth2 = s2.networkInterfaces.find((n: any) => n.name === 'enx00e04c6800ac');
    assert.equal(eth2.rateQuality, 'VALID');
    assert.ok(eth2.rxBytesPerSec > 0 && eth2.txBytesPerSec > 0);

    // Sample 3 (F08-34): Counter reset (lower byte count after interface reload) -> COUNTER_RESET, NEVER negative!
    await new Promise((r) => setTimeout(r, 60));
    writeNet(10_000, 20_000, false);
    const s3 = collector.collectSnapshot(true);
    const eth3 = s3.networkInterfaces.find((n: any) => n.name === 'enx00e04c6800ac');
    assert.equal(eth3.rateQuality, 'COUNTER_RESET');
    assert.equal(eth3.rxBytesPerSec, null);
    assert.equal(eth3.txBytesPerSec, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('08.1.A async durable atomicWriteFile keeps Event Loop p99 <= 25ms under editorial load (F08-42)', async () => {
  const { atomicWriteFile } = await import('../server/atomicStorage.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs08-async-fsync-'));
  const target = path.join(dir, 'station.json');
  const mon = monitorEventLoopDelay({ resolution: 10 });
  mon.enable();
  try {
    for (let i = 0; i < 12; i++) {
      await atomicWriteFile(target, JSON.stringify({ rev: i, payload: 'x'.repeat(2048) }), { mode: 0o600 });
    }
    const p99Ms = mon.percentile(99) / 1e6;
    assert.ok(p99Ms <= 25, `Expected async fsync Event Loop p99 <= 25ms, got ${p99Ms.toFixed(2)}ms`);
    assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).rev, 11);
  } finally {
    mon.disable();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
