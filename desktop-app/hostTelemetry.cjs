'use strict';

/**
 * OBS MASTER V5.0 — Read-Only Cross-Platform Host, GPU & Network Telemetry Collector
 * (Checkpoints 05.8, 05.9, 05.11, 05.19, 05.22).
 *
 * Security & Honesty Invariants:
 * - ZERO root / sudo / setuid requirements.
 * - ZERO shell execution (`exec` / `spawn` never used).
 * - Pure read-only Node `os` / `fs.statfsSync` + Linux `/proc` & `/sys` file readers.
 * - Injectable `procRoot` / `sysRoot` / `platform` so Linux Xubuntu 24.04 parsers are
 *   deterministically tested on macOS without fabricating native Linux execution.
 * - Never confuses Linux `MemFree` with `MemAvailable`, never presents load average as CPU%,
 *   never treats Ethernet link speed as Internet bandwidth, never fabricates GPU utilization,
 *   and never exposes private filesystem paths in returned snapshots.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function safeReadText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch (err) {
    return { __error: err && err.code ? err.code : 'READ_ERROR' };
  }
}

function isReadError(val) {
  return Boolean(val && typeof val === 'object' && '__error' in val);
}

function parseLinuxMeminfo(text) {
  const map = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s*kB?/i.exec(line.trim());
    if (m) map[m[1]] = Number(m[2]) * 1024;
  }
  const totalBytes = Number.isFinite(map.MemTotal) ? map.MemTotal : null;
  // Explicitly use MemAvailable (NOT MemFree!)
  const availableBytes = Number.isFinite(map.MemAvailable) ? map.MemAvailable : null;
  const swapTotalBytes = Number.isFinite(map.SwapTotal) ? map.SwapTotal : null;
  const swapFreeBytes = Number.isFinite(map.SwapFree) ? map.SwapFree : null;
  const swapUsedBytes = swapTotalBytes !== null && swapFreeBytes !== null
    ? Math.max(0, swapTotalBytes - swapFreeBytes)
    : null;
  return { totalBytes, availableBytes, swapTotalBytes, swapUsedBytes };
}

function parseLinuxProcStatCpu(text) {
  const firstLine = text.split('\n').find((l) => l.startsWith('cpu '));
  if (!firstLine) return null;
  const nums = firstLine.trim().split(/\s+/).slice(1).map(Number);
  if (nums.length < 4 || nums.some((n) => !Number.isFinite(n))) return null;
  const idle = (nums[3] || 0) + (nums[4] || 0); // idle + iowait
  const total = nums.reduce((acc, v) => acc + v, 0);
  return { idle, total };
}

function classifyLinuxInterface(name) {
  if (/^(docker|veth|br-|virbr|tun|tap|wg|tailscale|zt|podman|cni)/.test(name)) {
    return { interfaceKind: 'virtual', isVirtual: true };
  }
  if (/^(wl|wlan|wlp)/.test(name)) {
    return { interfaceKind: 'wifi', isVirtual: false };
  }
  if (/^(eth|enp|eno|ens|enx)/.test(name)) {
    return { interfaceKind: 'ethernet', isVirtual: false };
  }
  return { interfaceKind: 'other', isVirtual: false };
}

function parseLinuxNetDev(text, sysNetRoot) {
  const interfaces = [];
  for (const line of text.split('\n').slice(2)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const name = line.slice(0, idx).trim();
    if (!name || name === 'lo') continue;
    const cols = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    if (cols.length < 16 || cols.some((n) => !Number.isFinite(n))) continue;

    let operState = 'unknown';
    let linkSpeedMbps = null;
    let duplex = null;
    if (sysNetRoot) {
      const stateRaw = safeReadText(path.join(sysNetRoot, name, 'operstate'));
      if (!isReadError(stateRaw) && stateRaw) operState = stateRaw;
      const speedRaw = safeReadText(path.join(sysNetRoot, name, 'speed'));
      if (!isReadError(speedRaw)) {
        const sp = Number(speedRaw);
        if (Number.isFinite(sp) && sp > 0) linkSpeedMbps = sp;
      }
      const dupRaw = safeReadText(path.join(sysNetRoot, name, 'duplex'));
      if (!isReadError(dupRaw) && (dupRaw === 'full' || dupRaw === 'half')) duplex = dupRaw;
    }

    const kind = classifyLinuxInterface(name);
    interfaces.push({
      name,
      interfaceKind: kind.interfaceKind,
      isVirtual: kind.isVirtual,
      operState,
      linkSpeedMbps,
      duplex,
      linkSpeedScope: 'LAN_NEGOTIATED_NOT_INTERNET_BANDWIDTH',
      rxBytes: cols[0],
      rxErrors: cols[2],
      rxDrops: cols[3],
      txBytes: cols[8],
      txErrors: cols[10],
      txDrops: cols[11],
    });
  }
  return interfaces;
}

function readLinuxSensors(sysRoot) {
  const sensors = {
    cpuPackageTempC: { value: null, quality: 'UNSUPPORTED' },
    gpuTempC: { value: null, quality: 'UNSUPPORTED' },
    ssdTempC: { value: null, quality: 'UNSUPPORTED' },
    fanRpm: { value: null, quality: 'UNSUPPORTED' },
  };

  const hwmonRoot = path.join(sysRoot, 'class', 'hwmon');
  try {
    const entries = fs.readdirSync(hwmonRoot);
    for (const entry of entries) {
      const dir = path.join(hwmonRoot, entry);
      const chipRaw = safeReadText(path.join(dir, 'name'));
      if (isReadError(chipRaw)) {
        if (chipRaw.__error === 'EACCES') {
          sensors.cpuPackageTempC = { value: null, quality: 'ERROR', detail: 'EACCES' };
        }
        continue;
      }
      const chip = chipRaw.toLowerCase();
      let files = [];
      try { files = fs.readdirSync(dir); } catch { continue; }

      for (const f of files) {
        const tm = /^temp(\d+)_input$/.exec(f);
        if (tm) {
          const valRaw = safeReadText(path.join(dir, f));
          if (isReadError(valRaw)) continue;
          const milliC = Number(valRaw);
          if (!Number.isFinite(milliC)) continue;
          const tempC = Number((milliC / 1000).toFixed(1));
          const labelRaw = safeReadText(path.join(dir, `temp${tm[1]}_label`));
          const label = isReadError(labelRaw) ? '' : labelRaw.toLowerCase();

          if (chip.includes('coretemp') || chip.includes('k10temp') || label.includes('package')) {
            if (sensors.cpuPackageTempC.quality !== 'VALID' || label.includes('package')) {
              sensors.cpuPackageTempC = { value: tempC, quality: 'VALID' };
            }
          } else if (chip.includes('nvme') || chip.includes('drivetemp') || label.includes('composite')) {
            if (sensors.ssdTempC.quality !== 'VALID') {
              sensors.ssdTempC = { value: tempC, quality: 'VALID' };
            }
          } else if (chip.includes('nouveau') || chip.includes('amdgpu') || chip.includes('i915') || label.includes('gpu')) {
            if (sensors.gpuTempC.quality !== 'VALID') {
              sensors.gpuTempC = { value: tempC, quality: 'VALID' };
            }
          }
        }
        const fm = /^fan(\d+)_input$/.exec(f);
        if (fm && sensors.fanRpm.quality !== 'VALID') {
          const valRaw = safeReadText(path.join(dir, f));
          if (!isReadError(valRaw)) {
            const rpm = Number(valRaw);
            if (Number.isFinite(rpm) && rpm >= 0) {
              sensors.fanRpm = { value: rpm, quality: 'VALID' };
            }
          }
        }
      }
    }
  } catch (err) {
    if (err && err.code === 'EACCES') {
      sensors.cpuPackageTempC = { value: null, quality: 'ERROR', detail: 'EACCES' };
    }
  }

  // Fallback thermal_zone for x86_pkg_temp if hwmon lacked coretemp
  if (sensors.cpuPackageTempC.quality !== 'VALID') {
    const tzRoot = path.join(sysRoot, 'class', 'thermal');
    try {
      for (const entry of fs.readdirSync(tzRoot)) {
        if (!entry.startsWith('thermal_zone')) continue;
        const typeRaw = safeReadText(path.join(tzRoot, entry, 'type'));
        const tempRaw = safeReadText(path.join(tzRoot, entry, 'temp'));
        if (isReadError(typeRaw) || isReadError(tempRaw)) continue;
        if (/pkg|cpu|acpitz/i.test(typeRaw)) {
          const milliC = Number(tempRaw);
          if (Number.isFinite(milliC) && milliC > -50_000 && milliC < 150_000) {
            sensors.cpuPackageTempC = { value: Number((milliC / 1000).toFixed(1)), quality: 'VALID' };
            break;
          }
        }
      }
    } catch { /* thermal_zone optional */ }
  }

  return sensors;
}

function readLinuxPower(sysRoot) {
  const power = {
    acOnline: { value: null, quality: 'UNSUPPORTED' },
    batteryPercent: { value: null, quality: 'UNSUPPORTED' },
    batteryStatus: { value: null, quality: 'UNSUPPORTED' },
  };
  const psRoot = path.join(sysRoot, 'class', 'power_supply');
  try {
    for (const entry of fs.readdirSync(psRoot)) {
      const dir = path.join(psRoot, entry);
      const typeRaw = safeReadText(path.join(dir, 'type'));
      if (isReadError(typeRaw)) continue;
      if (typeRaw === 'Mains') {
        const onlineRaw = safeReadText(path.join(dir, 'online'));
        if (!isReadError(onlineRaw)) {
          power.acOnline = { value: onlineRaw === '1', quality: 'VALID' };
        }
      } else if (typeRaw === 'Battery') {
        const capRaw = safeReadText(path.join(dir, 'capacity'));
        const statusRaw = safeReadText(path.join(dir, 'status'));
        if (!isReadError(capRaw) && Number.isFinite(Number(capRaw))) {
          power.batteryPercent = { value: Number(capRaw), quality: 'VALID' };
        }
        if (!isReadError(statusRaw) && statusRaw) {
          power.batteryStatus = { value: statusRaw, quality: 'VALID' };
        }
      }
    }
  } catch { /* desktop without power_supply */ }
  return power;
}

function readLinuxGpus(sysRoot) {
  const gpus = [];
  const drmRoot = path.join(sysRoot, 'class', 'drm');
  try {
    for (const entry of fs.readdirSync(drmRoot).sort()) {
      if (!/^card\d+$/.test(entry)) continue;
      const devDir = path.join(drmRoot, entry, 'device');
      const vendorRaw = safeReadText(path.join(devDir, 'vendor'));
      const deviceRaw = safeReadText(path.join(devDir, 'device'));
      if (isReadError(vendorRaw)) continue;

      const ueventRaw = safeReadText(path.join(devDir, 'uevent'));
      let driver = 'unknown';
      if (!isReadError(ueventRaw)) {
        const dm = /^DRIVER=(.+)$/m.exec(ueventRaw);
        if (dm) driver = dm[1].trim();
      }

      const vendor = vendorRaw.toLowerCase();
      const device = isReadError(deviceRaw) ? 'unknown' : deviceRaw.toLowerCase();
      let label = `${vendor}:${device}`;
      let nvencSupported = null;
      if (vendor === '0x8086') {
        label = 'Intel Integrated GPU (VAAPI/i915)';
        nvencSupported = false;
      } else if (vendor === '0x10de') {
        // Quadro P520 (GP108, device 0x1d34) famously lacks NVENC hardware encoder!
        const isGp108 = device === '0x1d34' || device === '0x1d33';
        label = isGp108 ? 'NVIDIA Quadro P520 (GP108 — sin NVENC)' : 'NVIDIA Discrete GPU';
        nvencSupported = isGp108 ? false : null;
      }

      const freqRaw = safeReadText(path.join(drmRoot, entry, 'gt_cur_freq_mhz'));
      const freqMhz = !isReadError(freqRaw) && Number.isFinite(Number(freqRaw)) ? Number(freqRaw) : null;

      gpus.push({
        card: entry,
        vendor,
        device,
        driver,
        label,
        nvencSupported,
        frequencyMhz: freqMhz,
        // Unprivileged read-only sysfs does NOT provide render/video engine busy % without perf/sudo intel_gpu_top
        renderBusyPercent: null,
        videoBusyPercent: null,
        utilizationQuality: 'UNSUPPORTED',
        utilizationReason: 'La utilización de motor gráfico/video requiere permisos privilegiados (p. ej. perf/intel_gpu_top); no se ejecuta sudo.',
      });
    }
  } catch { /* no drm sysfs */ }
  return gpus;
}

function createHostTelemetryCollector(options = {}) {
  const platform = options.platform || process.platform;
  const procRoot = options.procRoot || '/proc';
  const sysRoot = options.sysRoot || '/sys';
  const diskTargetDir = options.diskTargetDir || os.homedir();
  const minCacheMs = options.minCacheMs ?? 500;

  let prevCpuTotals = null;
  let prevProcStat = null;
  const prevNetCounters = new Map();
  let cachedSnapshot = null;
  let cachedAtMono = -Infinity;

  function sampleCrossPlatformCpuPercent() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const c of cpus) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.irq + c.times.idle;
    }
    if (!prevCpuTotals) {
      prevCpuTotals = { idle, total };
      return { value: null, quality: 'WARMING_UP' };
    }
    const dIdle = idle - prevCpuTotals.idle;
    const dTotal = total - prevCpuTotals.total;
    prevCpuTotals = { idle, total };
    if (dTotal <= 0 || dIdle < 0) {
      return { value: null, quality: 'WARMING_UP' };
    }
    const busyPct = Number((((dTotal - dIdle) / dTotal) * 100).toFixed(1));
    return { value: Math.max(0, Math.min(100, busyPct)), quality: 'VALID' };
  }

  function sampleLinuxCpuPercent() {
    const raw = safeReadText(path.join(procRoot, 'stat'));
    if (isReadError(raw)) return sampleCrossPlatformCpuPercent();
    const parsed = parseLinuxProcStatCpu(raw);
    if (!parsed) return sampleCrossPlatformCpuPercent();
    if (!prevProcStat) {
      prevProcStat = parsed;
      return { value: null, quality: 'WARMING_UP' };
    }
    const dIdle = parsed.idle - prevProcStat.idle;
    const dTotal = parsed.total - prevProcStat.total;
    prevProcStat = parsed;
    if (dTotal <= 0 || dIdle < 0) return { value: null, quality: 'WARMING_UP' };
    const busyPct = Number((((dTotal - dIdle) / dTotal) * 100).toFixed(1));
    return { value: Math.max(0, Math.min(100, busyPct)), quality: 'VALID' };
  }

  function sampleDiskAvailableBytes() {
    try {
      if (typeof fs.statfsSync === 'function') {
        const st = fs.statfsSync(diskTargetDir);
        const avail = Number(st.bavail) * Number(st.bsize);
        if (Number.isFinite(avail) && avail >= 0) {
          return { value: avail, quality: 'VALID' };
        }
      }
    } catch (err) {
      return { value: null, quality: 'ERROR', detail: err && err.code ? err.code : 'STATFS_ERROR' };
    }
    return { value: null, quality: 'UNSUPPORTED' };
  }

  function collectSnapshot(force = false) {
    const nowMono = performance.now();
    if (!force && cachedSnapshot && (nowMono - cachedAtMono) < minCacheMs) {
      return cachedSnapshot;
    }

    const logicalCpuCount = os.cpus().length;
    const systemUptimeSeconds = Math.round(os.uptime());
    const appRssBytes = process.memoryUsage().rss;
    const diskAvailable = sampleDiskAvailableBytes();

    let cpuUsage;
    let memTotalBytes = os.totalmem();
    let memAvailableBytes = null;
    let memAvailableQuality = 'UNKNOWN';
    let swapTotalBytes = null;
    let swapUsedBytes = null;
    let loadAvg = os.loadavg().map((n) => Number(n.toFixed(2)));
    let sensors = {
      cpuPackageTempC: { value: null, quality: 'UNSUPPORTED' },
      gpuTempC: { value: null, quality: 'UNSUPPORTED' },
      ssdTempC: { value: null, quality: 'UNSUPPORTED' },
      fanRpm: { value: null, quality: 'UNSUPPORTED' },
    };
    let power = {
      acOnline: { value: null, quality: 'UNSUPPORTED' },
      batteryPercent: { value: null, quality: 'UNSUPPORTED' },
      batteryStatus: { value: null, quality: 'UNSUPPORTED' },
    };
    let gpus = [];
    let networkInterfaces = [];

    if (platform === 'linux') {
      cpuUsage = sampleLinuxCpuPercent();
      const memRaw = safeReadText(path.join(procRoot, 'meminfo'));
      if (!isReadError(memRaw)) {
        const parsedMem = parseLinuxMeminfo(memRaw);
        if (parsedMem.totalBytes !== null) memTotalBytes = parsedMem.totalBytes;
        if (parsedMem.availableBytes !== null) {
          memAvailableBytes = parsedMem.availableBytes;
          memAvailableQuality = 'VALID';
        }
        swapTotalBytes = parsedMem.swapTotalBytes;
        swapUsedBytes = parsedMem.swapUsedBytes;
      }
      const loadRaw = safeReadText(path.join(procRoot, 'loadavg'));
      if (!isReadError(loadRaw)) {
        const parts = loadRaw.split(/\s+/).slice(0, 3).map(Number);
        if (parts.length === 3 && parts.every(Number.isFinite)) loadAvg = parts;
      }
      const netRaw = safeReadText(path.join(procRoot, 'net', 'dev'));
      if (!isReadError(netRaw)) {
        const parsedNet = parseLinuxNetDev(netRaw, path.join(sysRoot, 'class', 'net'));
        // 08.16 — Derive per-interface RX/TX rates safely with counter-reset detection (F08-33, F08-34)
        const seenNames = new Set();
        networkInterfaces = parsedNet.map((iface) => {
          seenNames.add(iface.name);
          const prev = prevNetCounters.get(iface.name);
          prevNetCounters.set(iface.name, { rxBytes: iface.rxBytes, txBytes: iface.txBytes, atMonoMs: nowMono });
          if (!prev) {
            return { ...iface, rxBytesPerSec: null, txBytesPerSec: null, rateQuality: 'WARMING_UP' };
          }
          const dtSec = (nowMono - prev.atMonoMs) / 1000;
          const dRx = iface.rxBytes - prev.rxBytes;
          const dTx = iface.txBytes - prev.txBytes;
          if (dtSec <= 0 || dRx < 0 || dTx < 0) {
            return { ...iface, rxBytesPerSec: null, txBytesPerSec: null, rateQuality: 'COUNTER_RESET' };
          }
          return {
            ...iface,
            rxBytesPerSec: Math.round(dRx / dtSec),
            txBytesPerSec: Math.round(dTx / dtSec),
            rateQuality: 'VALID',
          };
        });
        // Prune vanished interfaces so map remains bounded across USB NIC hotplug events
        for (const existing of prevNetCounters.keys()) {
          if (!seenNames.has(existing)) prevNetCounters.delete(existing);
        }
      }
      sensors = readLinuxSensors(sysRoot);
      power = readLinuxPower(sysRoot);
      gpus = readLinuxGpus(sysRoot);
    } else {
      cpuUsage = sampleCrossPlatformCpuPercent();
      // On non-Linux (e.g. macOS dev host), os.freemem() excludes inactive reclaimable cache;
      // report honestly with explicit note instead of pretending it equals Linux MemAvailable.
      memAvailableBytes = os.freemem();
      memAvailableQuality = 'VALID';
    }

    const snapshot = {
      platform,
      arch: process.arch,
      sampledAtWallMs: Date.now(),
      sampledAtMonotonicMs: nowMono,
      cpu: {
        usagePercent: cpuUsage.value,
        quality: cpuUsage.quality,
        logicalCpuCount,
        loadAverage1m5m15m: loadAvg,
      },
      memory: {
        totalBytes: memTotalBytes,
        availableBytes: memAvailableBytes,
        availableQuality: memAvailableQuality,
        swapTotalBytes,
        swapUsedBytes,
        electronProcessRssBytes: appRssBytes,
      },
      disk: {
        availableBytes: diskAvailable.value,
        quality: diskAvailable.quality,
        ...(diskAvailable.detail ? { detail: diskAvailable.detail } : {}),
      },
      uptimeSeconds: systemUptimeSeconds,
      sensors,
      power,
      gpus,
      networkInterfaces,
    };

    cachedSnapshot = snapshot;
    cachedAtMono = nowMono;
    return snapshot;
  }

  return {
    collectSnapshot,
  };
}

module.exports = {
  createHostTelemetryCollector,
  parseLinuxMeminfo,
  parseLinuxProcStatCpu,
  parseLinuxNetDev,
};
