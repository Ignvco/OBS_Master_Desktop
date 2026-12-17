import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { createSample, evaluateSampleFreshness, formatSampleValue } from '../services/telemetry/telemetryContract.ts';
import { RealBitrateEngine } from '../services/telemetry/bitrateEngine.ts';
import { FrameHealthEngine } from '../services/telemetry/frameHealthEngine.ts';
import { AudioHealthEngine, MONITORED_AUDIO_SOURCES } from '../services/telemetry/audioHealthEngine.ts';
import { AlertEngine } from '../services/telemetry/alertEngine.ts';
import { aggregateOperationalHealth } from '../services/telemetry/healthAggregator.ts';
import {
  AGGREGATED_HISTORY_LIMIT,
  INCIDENT_EVENT_LIMIT,
  RAW_HISTORY_LIMIT,
  TelemetryHistoryStore,
  buildSanitizedIncidentBundle,
} from '../services/telemetry/telemetryHistory.ts';
import { buildSyntheticLabSnapshot } from '../services/telemetry/telemetryEngine.ts';

const require = createRequire(import.meta.url);
const { createHostTelemetryCollector } = require('../../desktop-app/hostTelemetry.cjs');

test('05 telemetry contract distinguishes confirmed zero from UNKNOWN/WARMING_UP/STALE/UNSUPPORTED and resists wall-clock jumps (F05-26, F05-27)', () => {
  const zeroSample = createSample({
    metricId: 'obs.render.skipped',
    source: 'obs',
    value: 0,
    unit: 'frames',
    quality: 'VALID',
    sessionId: 's1',
    sampledAtMonotonicMs: 1000,
    receivedAtWallMs: 1_700_000_000_000,
  });
  assert.equal(zeroSample.value, 0);
  assert.equal(formatSampleValue(zeroSample, 0), '0 frames');

  const unknownSample = createSample({
    metricId: 'obs.stream.bitrate',
    source: 'obs',
    value: 0,
    unit: 'kbps',
    quality: 'UNKNOWN',
    sessionId: 's1',
    sampledAtMonotonicMs: 1000,
  });
  assert.equal(unknownSample.value, null);
  assert.equal(formatSampleValue(unknownSample), 'UNKNOWN');

  // F05-26: Stale after maxAgeMs (monotonic)
  const stale = evaluateSampleFreshness(zeroSample, 5000, 8000);
  assert.equal(stale.quality, 'STALE');
  assert.equal(stale.freshnessMs, 7000);

  // F05-27: Negative monotonic delta (clock discontinuity) -> UNKNOWN, never negative freshness
  const jump = evaluateSampleFreshness(zeroSample, 5000, 500);
  assert.equal(jump.quality, 'UNKNOWN');
  assert.equal(jump.value, null);
});

test('05 real bitrate derivation resolves outputKbitsPerSec across all edge cases (F05-01..F05-09)', () => {
  const eng = new RealBitrateEngine();

  // F05-01: First sample -> WARMING_UP (never fabricates 0)
  const s1 = eng.ingest({ sessionId: 's1', connectionGeneration: 1, outputActive: true, outputReconnecting: false, outputBytes: 1_000_000, outputDurationMs: 10_000, sampledAtMonotonicMs: 1000 });
  assert.equal(s1.quality, 'WARMING_UP');
  assert.equal(s1.instantKbps, null);

  // Exact dimensional check: 1,500,000 bytes in 2000 ms => (1,500,000 * 8) / 2000 = 6000.0 kbps
  const s2 = eng.ingest({ sessionId: 's1', connectionGeneration: 1, outputActive: true, outputReconnecting: false, outputBytes: 2_500_000, outputDurationMs: 12_000, sampledAtMonotonicMs: 3000 });
  assert.equal(s2.quality, 'VALID');
  assert.equal(s2.instantKbps, 6000);
  assert.equal(s2.rolling5sKbps, 6000);

  // F05-03: Zero duration delta (duplicate sample) -> no NaN/Infinity, preserves valid state
  const sDup = eng.ingest({ sessionId: 's1', connectionGeneration: 1, outputActive: true, outputReconnecting: false, outputBytes: 2_500_000, outputDurationMs: 12_000, sampledAtMonotonicMs: 3500 });
  assert.equal(sDup.quality, 'VALID');
  assert.equal(sDup.instantKbps, 6000);

  // F05-04: Out-of-order monotonic sample ignored safely
  const sOoo = eng.ingest({ sessionId: 's1', connectionGeneration: 1, outputActive: true, outputReconnecting: false, outputBytes: 500_000, outputDurationMs: 5_000, sampledAtMonotonicMs: 2000 });
  assert.equal(sOoo.instantKbps, 6000);

  // F05-02: Counter reset (deltaBytes < 0) -> resets cleanly to WARMING_UP, never negative
  const sReset = eng.ingest({ sessionId: 's1', connectionGeneration: 1, outputActive: true, outputReconnecting: false, outputBytes: 100_000, outputDurationMs: 1000, sampledAtMonotonicMs: 5000 });
  assert.equal(sReset.quality, 'WARMING_UP');
  assert.equal(sReset.instantKbps, null);

  // F05-05 / F05-06: Generation / session change NEVER computes cross-session delta
  eng.ingest({ sessionId: 's1', connectionGeneration: 1, outputActive: true, outputReconnecting: false, outputBytes: 1_600_000, outputDurationMs: 3000, sampledAtMonotonicMs: 7000 });
  const sNewGen = eng.ingest({ sessionId: 's2', connectionGeneration: 2, outputActive: true, outputReconnecting: false, outputBytes: 2_000_000, outputDurationMs: 4000, sampledAtMonotonicMs: 8000 });
  assert.equal(sNewGen.quality, 'WARMING_UP');
  assert.equal(sNewGen.instantKbps, null);

  // F05-08 / F05-09: Stream stopped -> UNKNOWN (never reports 0 as active bitrate)
  const sOff = eng.ingest({ sessionId: 's2', connectionGeneration: 2, outputActive: false, outputReconnecting: false, outputBytes: 0, outputDurationMs: 0, sampledAtMonotonicMs: 9000 });
  assert.equal(sOff.quality, 'UNKNOWN');
  assert.equal(sOff.instantKbps, null);
});

test('05 frame health engine strictly separates rendering, encoding, and stream output denominators (F05-10, F05-11)', () => {
  const fh = new FrameHealthEngine(30);

  // F05-11: Zero denominator -> WARMING_UP (never NaN or fabricated 0%)
  const z = fh.ingest({
    sessionId: 's1',
    activeFps: 30,
    averageFrameRenderTimeMs: 3.1,
    renderSkippedFrames: 0,
    renderTotalFrames: 0,
    outputSkippedFrames: 0,
    outputTotalFrames: 0,
    streamActive: true,
    streamSkippedFrames: 0,
    streamTotalFrames: 0,
    sampledAtMonotonicMs: 1000,
  });
  assert.equal(z.frameBudgetMs, 33.33);
  assert.equal(z.renderingLag.quality, 'WARMING_UP');
  assert.equal(z.renderingLag.cumulativeLossPercent, null);

  // Independent denominators across 3 subsystems
  const m1 = fh.ingest({
    sessionId: 's1',
    activeFps: 30,
    averageFrameRenderTimeMs: 3.33,
    renderSkippedFrames: 2,
    renderTotalFrames: 1000,   // 0.2%
    outputSkippedFrames: 5,
    outputTotalFrames: 500,    // 1.0%
    streamActive: true,
    streamSkippedFrames: 10,
    streamTotalFrames: 200,    // 5.0%
    sampledAtMonotonicMs: 3000,
  });
  assert.equal(m1.renderingLag.cumulativeLossPercent, 0.2);
  assert.equal(m1.encodingLag.cumulativeLossPercent, 1.0);
  assert.equal(m1.streamOutputDrops.cumulativeLossPercent, 5.0);
  assert.equal(m1.renderBudgetUtilizationPercent, 10.0);

  // F05-10: Counter reset detection
  const mReset = fh.ingest({
    sessionId: 's1',
    activeFps: 30,
    averageFrameRenderTimeMs: 3.0,
    renderSkippedFrames: 0,
    renderTotalFrames: 100,
    outputSkippedFrames: 0,
    outputTotalFrames: 100,
    streamActive: true,
    streamSkippedFrames: 0,
    streamTotalFrames: 50,
    sampledAtMonotonicMs: 5000,
  });
  assert.equal(mReset.renderingLag.resetDetected, true);
  assert.equal(mReset.renderingLag.windowLossPercent, null);
});

test('05 audio health monitors OBS sources, throttles high-frequency meters, and marks SonoBus transport UNSUPPORTED (F05-19..F05-21)', () => {
  const audio = new AudioHealthEngine(MONITORED_AUDIO_SOURCES, 200);
  audio.markSourcePresence(new Set(['AUDIO — SONOBUS']), 1000);
  audio.updateMute('AUDIO — SONOBUS', false, 1000);
  audio.updateVolume('AUDIO — SONOBUS', 1.0, 0.0, 1000);

  // F05-21: Burst of 20 high-frequency 50ms meter events -> throttled safely
  let accepted = 0;
  for (let i = 0; i < 20; i++) {
    if (audio.ingestVolumeMeters([{ inputName: 'AUDIO — SONOBUS', inputLevelsMul: [[0.5, 0.5]] }], 1000 + i * 50, true)) {
      accepted++;
    }
  }
  const snap1 = audio.getSnapshot();
  assert.ok(accepted <= 6, `Expected throttled updates <= 6, got ${accepted}`);
  assert.ok(snap1.throttledMeterDrops >= 14);
  assert.equal(snap1.sonobusTransport.quality, 'UNSUPPORTED');
  assert.equal(snap1.sonobusTransport.supported, false);

  // Clipping detection (>= 0.98)
  audio.ingestVolumeMeters([{ inputName: 'AUDIO — SONOBUS', inputLevelsMul: [[0.99, 0.4]] }], 3000, true);
  assert.equal(audio.getSnapshot().sources[0].clippingDetected, true);

  // Prolonged silence (10s while unmuted & expecting signal)
  audio.ingestVolumeMeters([{ inputName: 'AUDIO — SONOBUS', inputLevelsMul: [[0.0001]] }], 4000, true);
  audio.ingestVolumeMeters([{ inputName: 'AUDIO — SONOBUS', inputLevelsMul: [[0.0001]] }], 14_500, true);
  assert.equal(audio.getSnapshot().sources[0].prolongedSilenceDetected, true);

  // F05-19 & F05-20: Muted and then removed source
  audio.updateMute('AUDIO — SONOBUS', true, 15_000);
  assert.equal(audio.getSnapshot().sources[0].muted, true);
  audio.handleInputRemoved('AUDIO — SONOBUS', 16_000);
  assert.equal(audio.getSnapshot().sources[0].existsInObs, false);
  assert.equal(audio.getSnapshot().sources[0].quality, 'UNKNOWN');
});

test('05 unprivileged Linux host/GPU/network collector parses /proc & /sys fixtures honestly and handles missing/EACCES sensors (F05-16..F05-18, F05-22, F05-23)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs05-linux-fx-'));
  try {
    const proc = path.join(root, 'proc');
    const sys = path.join(root, 'sys');
    fs.mkdirSync(path.join(proc, 'net'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'hwmon', 'hwmon0'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'hwmon', 'hwmon1'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'power_supply', 'AC'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'power_supply', 'BAT0'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'net', 'enp0s31f6'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'drm', 'card0', 'device'), { recursive: true });
    fs.mkdirSync(path.join(sys, 'class', 'drm', 'card1', 'device'), { recursive: true });

    fs.writeFileSync(path.join(proc, 'stat'), 'cpu  1000 0 200 8800 0 0 0 0 0 0\n');
    // MemFree is tiny (500 MiB) while MemAvailable is 13 GiB -> collector MUST report MemAvailable!
    fs.writeFileSync(path.join(proc, 'meminfo'), [
      'MemTotal:       16384000 kB',
      'MemFree:          512000 kB',
      'MemAvailable:   13631488 kB',
      'SwapTotal:       2097152 kB',
      'SwapFree:        2097152 kB',
    ].join('\n'));
    fs.writeFileSync(path.join(proc, 'loadavg'), '0.65 0.58 0.52 1/410 1234\n');
    fs.writeFileSync(path.join(proc, 'net', 'dev'), [
      'Inter-|   Receive                                                |  Transmit',
      ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
      '    lo: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0',
      'enp0s31f6: 500000 400 0 0 0 0 0 0 900000 600 1 2 0 0 0 0',
    ].join('\n'));

    fs.writeFileSync(path.join(sys, 'class', 'net', 'enp0s31f6', 'operstate'), 'up\n');
    fs.writeFileSync(path.join(sys, 'class', 'net', 'enp0s31f6', 'speed'), '100\n');
    fs.writeFileSync(path.join(sys, 'class', 'net', 'enp0s31f6', 'duplex'), 'full\n');

    fs.writeFileSync(path.join(sys, 'class', 'hwmon', 'hwmon0', 'name'), 'coretemp\n');
    fs.writeFileSync(path.join(sys, 'class', 'hwmon', 'hwmon0', 'temp1_label'), 'Package id 0\n');
    fs.writeFileSync(path.join(sys, 'class', 'hwmon', 'hwmon0', 'temp1_input'), '61000\n');
    fs.writeFileSync(path.join(sys, 'class', 'hwmon', 'hwmon1', 'name'), 'nvme\n');
    fs.writeFileSync(path.join(sys, 'class', 'hwmon', 'hwmon1', 'temp1_input'), '39500\n');

    fs.writeFileSync(path.join(sys, 'class', 'power_supply', 'AC', 'type'), 'Mains\n');
    fs.writeFileSync(path.join(sys, 'class', 'power_supply', 'AC', 'online'), '0\n'); // AC lost (F05-22)
    fs.writeFileSync(path.join(sys, 'class', 'power_supply', 'BAT0', 'type'), 'Battery\n');
    fs.writeFileSync(path.join(sys, 'class', 'power_supply', 'BAT0', 'capacity'), '74\n');
    fs.writeFileSync(path.join(sys, 'class', 'power_supply', 'BAT0', 'status'), 'Discharging\n');

    // Intel UHD 620 + NVIDIA Quadro P520 (GP108 0x1d34 -> nvencSupported: false!)
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card0', 'device', 'vendor'), '0x8086\n');
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card0', 'device', 'device'), '0x3ea0\n');
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card0', 'device', 'uevent'), 'DRIVER=i915\n');
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card0', 'gt_cur_freq_mhz'), '850\n');
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card1', 'device', 'vendor'), '0x10de\n');
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card1', 'device', 'device'), '0x1d34\n');
    fs.writeFileSync(path.join(sys, 'class', 'drm', 'card1', 'device', 'uevent'), 'DRIVER=nouveau\n');

    const collector = createHostTelemetryCollector({ platform: 'linux', procRoot: proc, sysRoot: sys, minCacheMs: 0 });
    const snap1 = collector.collectSnapshot(true);
    assert.equal(snap1.cpu.quality, 'WARMING_UP'); // First /proc/stat tick sample

    fs.writeFileSync(path.join(proc, 'stat'), 'cpu  1250 0 250 9500 0 0 0 0 0 0\n'); // +300 busy / +1000 total = 30.0%
    const snap2 = collector.collectSnapshot(true);
    assert.equal(snap2.cpu.quality, 'VALID');
    assert.equal(snap2.cpu.usagePercent, 30);
    assert.equal(snap2.memory.availableBytes, 13631488 * 1024); // MemAvailable, NOT MemFree
    assert.equal(snap2.sensors.cpuPackageTempC.value, 61);
    assert.equal(snap2.sensors.ssdTempC.value, 39.5);
    assert.equal(snap2.power.acOnline.value, false);
    assert.equal(snap2.power.batteryPercent.value, 74);
    assert.equal(snap2.networkInterfaces[0].linkSpeedMbps, 100);
    assert.equal(snap2.networkInterfaces[0].txErrors, 1);
    assert.equal(snap2.gpus.length, 2);
    assert.equal(snap2.gpus[0].utilizationQuality, 'UNSUPPORTED'); // F05-16: no sudo intel_gpu_top
    assert.equal(snap2.gpus[1].nvencSupported, false); // Quadro P520 has no NVENC

    // F05-17 & F05-18: Missing / EACCES hwmon handled safely without crashing
    fs.chmodSync(path.join(sys, 'class', 'hwmon'), 0o000);
    const snapDenied = collector.collectSnapshot(true);
    assert.equal(snapDenied.sensors.cpuPackageTempC.quality, 'ERROR');
    fs.chmodSync(path.join(sys, 'class', 'hwmon'), 0o755);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('05 alert engine enforces sustain duration, hysteresis, deduplication, and acknowledgement without clearing condition (F05-12, F05-13, F05-33..F05-35)', () => {
  const engine = new AlertEngine();
  const baseInput = {
    nowMonoMs: 1000,
    nowWallMs: 1_700_000_000_000,
    obsConnectionState: 'READY',
    streamActive: true,
    streamReconnecting: false,
    streamCongestion: 0.0,
    bitrateKbps: 6000,
    bitrateQuality: 'VALID',
    activeFps: 30,
    averageRenderTimeMs: 3.5,
    windowFrameLossPercent: 0,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    cpuTempC: 60,
    availableMemoryGib: 11,
    acOnline: true,
    diskAvailableGib: 400,
    audioMutedWhileOnAir: [],
    audioProlongedSilenceSources: [],
    audioClippingSources: [],
  };

  // F05-13: Single transient congestion spike (2s < 4s sustain) MUST NOT fire ACTIVE
  engine.evaluate({ ...baseInput, nowMonoMs: 1000, streamCongestion: 0.65 });
  assert.equal(engine.getActiveAlerts().length, 0);
  engine.evaluate({ ...baseInput, nowMonoMs: 3000, streamCongestion: 0.05 });
  assert.equal(engine.getActiveAlerts().length, 0);

  // F05-12: Sustained congestion >= 4s fires ACTIVE
  engine.evaluate({ ...baseInput, nowMonoMs: 5000, streamCongestion: 0.65 });
  engine.evaluate({ ...baseInput, nowMonoMs: 9500, streamCongestion: 0.65 });
  assert.equal(engine.getActiveAlerts().length, 1);
  assert.equal(engine.getActiveAlerts()[0].ruleId, 'STREAM_CONGESTION_SUSTAINED');
  assert.equal(engine.getActiveAlerts()[0].state, 'ACTIVE');

  // F05-35: Duplicate evaluations do not duplicate alert records
  engine.evaluate({ ...baseInput, nowMonoMs: 11_000, streamCongestion: 0.65 });
  assert.equal(engine.getActiveAlerts().length, 1);

  // F05-33: Acknowledge preserves condition in ACKNOWLEDGED state
  assert.equal(engine.acknowledge('STREAM_CONGESTION_SUSTAINED'), true);
  assert.equal(engine.getActiveAlerts()[0].state, 'ACKNOWLEDGED');

  // F05-34: Hysteresis — dropping to 0.30 (below 0.40 trigger, above 0.20 recovery) MUST stay active!
  engine.evaluate({ ...baseInput, nowMonoMs: 13_000, streamCongestion: 0.30 });
  assert.equal(engine.getActiveAlerts().length, 1);
  // Dropping to 0.15 (<= 0.20 recovery) transitions to RECOVERED cleanly
  engine.evaluate({ ...baseInput, nowMonoMs: 15_000, streamCongestion: 0.15 });
  assert.equal(engine.getActiveAlerts().length, 0);
});

test('05 unified health aggregator isolates unsupported metrics and flags RECOVERY_LOCKED / OFFLINE (F05-14..F05-16)', () => {
  const offAirUnsupported = buildSyntheticLabSnapshot('unsupported-metrics')!;
  // Unsupported sensors/GPU MUST NOT mark station CRITICAL!
  assert.notEqual(offAirUnsupported.health.overallStatus, 'CRITICAL');

  const gfxDegraded = buildSyntheticLabSnapshot('graphics-degraded')!;
  assert.equal(gfxDegraded.health.domains.PERSISTENCE_HEALTH.status, 'CRITICAL');
  assert.equal(gfxDegraded.health.overallStatus, 'CRITICAL');

  const onAir = buildSyntheticLabSnapshot('on-air-healthy')!;
  assert.equal(onAir.health.broadcastState, 'ON AIR');
  assert.equal(onAir.health.overallStatus, 'HEALTHY');
  assert.match(onAir.health.youtubeVerificationDisclaimer, /YouTube/i);

  // Warming-up ON AIR stream must NOT claim STREAM_HEALTH=HEALTHY prematurely
  const warmingHealth = aggregateOperationalHealth({
    obsConnectionState: 'READY',
    obsSynchronized: true,
    streamActive: true,
    streamReconnecting: false,
    streamCongestion: 0,
    bitrate: { instantKbps: null, rolling5sKbps: null, rolling15sKbps: null, rolling30sKbps: null, quality: 'WARMING_UP', sampleAgeMs: 0, lastSampleMonotonicMs: 1000 },
    frames: onAir.frames,
    graphicsEngineStatus: 'READY',
    persistenceBlocked: false,
    audio: onAir.audio,
    hostAvailableMemoryGib: 10,
    hostCpuTempC: 55,
    hostAcOnline: true,
    activeAlerts: [],
  });
  assert.equal(warmingHealth.domains.STREAM_HEALTH.status, 'UNKNOWN');
});

test('05 bounded ring buffers cap memory and sanitized incident export strips all synthetic secrets with verified SHA256SUMS (F05-28, F05-29)', async () => {
  const store = new TelemetryHistoryStore();
  const baseWall = 1_700_000_000_000;
  // F05-28: Flood 2000 raw samples across 200 minutes + 1500 incident events
  for (let i = 0; i < 2000; i++) {
    store.pushSample({
      wallMs: baseWall + i * 6000,
      timeLabel: '12:00:00',
      obsCpuPercent: 8.5,
      obsFps: 30,
      obsRenderTimeMs: 3.1,
      derivedBitrateKbps: 6000,
      streamCongestion: 0.01,
      renderLossPercent: 0,
      encodingLossPercent: 0,
      streamLossPercent: 0,
      hostCpuPercent: 20,
      hostAvailableMemoryGib: 12,
      hostCpuTempC: 58,
      graphicsLatencyMs: 1.4,
    });
  }
  for (let i = 0; i < 1500; i++) {
    store.recordIncident('STATE_CHANGE', 'INFO', `Event #${i}`, baseWall + i * 1000);
  }
  assert.equal(store.getRawSamples().length, RAW_HISTORY_LIMIT);
  assert.equal(store.getAggregatedBuckets().length, AGGREGATED_HISTORY_LIMIT);
  assert.equal(store.getIncidents().length, INCIDENT_EVENT_LIMIT);
  assert.ok(store.getEstimatedMemoryBytes() < 32 * 1024 * 1024);

  // F05-29: Export with synthetic secrets injected into raw objects -> allowlist MUST strip 100% of them!
  const snap = buildSyntheticLabSnapshot('on-air-healthy')!;
  const bundle = await buildSanitizedIncidentBundle({
    appVersion: '4.2.0-rc.1',
    health: snap.health,
    rawSamples: store.getRawSamples().slice(-5),
    aggregatedBuckets: store.getAggregatedBuckets().slice(-5),
    alerts: snap.activeAlerts,
    incidents: store.getIncidents().slice(-5),
    communicationDiagnostics: {
      ...snap.communication,
      password: 'SYNTHETIC-OBS-PASSWORD-999',
      streamKey: 'live_synthetic_yt_key_xyz',
      authResponse: 'SYNTHETIC-AUTH-HASH-888',
    },
    graphicsHealth: {
      status: 'READY',
      service: 'graphics-engine',
      controlToken: 'SYNTHETIC-CONTROL-TOKEN-777',
      dataDir: '/Users/private/secret/path',
    },
    systemHealth: {
      platform: 'linux',
      arch: 'x64',
      envSecret: 'SYNTHETIC-ENV-SECRET-666',
      homeDir: '/home/private-user',
    },
  });

  const combined = Object.values(bundle.files).join('\n');
  for (const forbidden of [
    'SYNTHETIC-OBS-PASSWORD-999',
    'live_synthetic_yt_key_xyz',
    'SYNTHETIC-AUTH-HASH-888',
    'SYNTHETIC-CONTROL-TOKEN-777',
    '/Users/private/secret/path',
    'SYNTHETIC-ENV-SECRET-666',
    '/home/private-user',
  ]) {
    assert.equal(combined.includes(forbidden), false, `Forbidden secret leaked in export: ${forbidden}`);
  }

  // Verify every SHA-256 entry in SHA256SUMS matches exact file content
  for (const line of bundle.sha256Sums.trim().split('\n')) {
    const [expectedHash, fileName] = line.split('  ');
    const actualHash = crypto.createHash('sha256').update(bundle.files[fileName], 'utf8').digest('hex');
    assert.equal(actualHash, expectedHash);
  }
});

test('05 security boundary check: hostTelemetry has zero shell/sudo calls and IPC remains read-only origin-checked', () => {
  const hostSrcRaw = fs.readFileSync(path.resolve('desktop-app/hostTelemetry.cjs'), 'utf8');
  const hostCodeOnly = hostSrcRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*/g, '');
  const preloadSrc = fs.readFileSync(path.resolve('desktop-app/preload.cjs'), 'utf8');
  const mainSrc = fs.readFileSync(path.resolve('desktop-app/main.cjs'), 'utf8');

  assert.doesNotMatch(hostCodeOnly, /require\(['"](?:node:)?child_process['"]\)|execSync|execFile|spawn\(/);
  assert.match(preloadSrc, /getHostTelemetry:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('host-telemetry:snapshot'\)/);
  assert.match(mainSrc, /ipcMain\.handle\('host-telemetry:snapshot'/);
  assert.match(mainSrc, /assertTrustedSender\(event\)/);
});
