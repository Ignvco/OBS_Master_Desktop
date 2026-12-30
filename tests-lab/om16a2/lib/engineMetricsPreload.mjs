/**
 * OBS MASTER V10 — OM-16A.2 Read-Only Engine Metrics Preload.
 * Loaded via Node `--import` strictly inside lab child processes to record
 * event-loop delay (perf_hooks.monitorEventLoopDelay), RSS/heap memory, and CPU usage
 * without modifying any production file.
 */
import fs from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const outFile = process.env.OM16A2_ENGINE_METRICS_FILE;
if (outFile) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();

  const cpuStart = process.cpuUsage();
  const hrStart = process.hrtime.bigint();
  const samples = [];

  const captureSample = () => {
    const mem = process.memoryUsage();
    const elapsedSec = Number(process.hrtime.bigint() - hrStart) / 1e9;
    const cpu = process.cpuUsage(cpuStart);
    samples.push({
      tSec: Number(elapsedSec.toFixed(3)),
      rssMb: Number((mem.rss / (1024 * 1024)).toFixed(3)),
      heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(3)),
      heapTotalMb: Number((mem.heapTotal / (1024 * 1024)).toFixed(3)),
      externalMb: Number((mem.external / (1024 * 1024)).toFixed(3)),
      cpuUserMs: Number((cpu.user / 1000).toFixed(3)),
      cpuSystemMs: Number((cpu.system / 1000).toFixed(3)),
    });
  };

  captureSample();
  const intervalMs = Math.max(100, Number(process.env.OM16A2_METRICS_SAMPLE_MS || 500));
  const timer = setInterval(captureSample, intervalMs);
  timer.unref();

  let flushed = false;
  const flush = () => {
    if (flushed) return;
    flushed = true;
    clearInterval(timer);
    captureSample();
    histogram.disable();
    const elapsedMs = Number(process.hrtime.bigint() - hrStart) / 1e6;
    const cpuTotal = process.cpuUsage(cpuStart);
    const totalCpuMs = (cpuTotal.user + cpuTotal.system) / 1000;
    const nsToMs = (ns) => (Number.isFinite(ns) && ns >= 0 ? Number((ns / 1e6).toFixed(3)) : null);
    const summary = {
      pid: process.pid,
      elapsedMs: Number(elapsedMs.toFixed(3)),
      cpuUserMs: Number((cpuTotal.user / 1000).toFixed(3)),
      cpuSystemMs: Number((cpuTotal.system / 1000).toFixed(3)),
      cpuAvgPercent: elapsedMs > 0 ? Number(((totalCpuMs / elapsedMs) * 100).toFixed(2)) : null,
      eventLoopDelayMs: {
        min: nsToMs(histogram.min),
        mean: nsToMs(histogram.mean),
        p50: nsToMs(histogram.percentile(50)),
        p95: nsToMs(histogram.percentile(95)),
        p99: nsToMs(histogram.percentile(99)),
        max: nsToMs(histogram.max),
      },
      memoryEndMb: samples[samples.length - 1] ?? null,
      memoryPeakRssMb: samples.length ? Math.max(...samples.map((s) => s.rssMb)) : null,
      memoryPeakHeapMb: samples.length ? Math.max(...samples.map((s) => s.heapUsedMb)) : null,
      sampleCount: samples.length,
      samples,
    };
    try {
      fs.writeFileSync(outFile, JSON.stringify(summary, null, 2), 'utf8');
    } catch {
      /* ignore write error on abrupt teardown */
    }
  };

  process.on('exit', flush);
  process.prependListener('SIGTERM', flush);
  process.prependListener('SIGINT', flush);
}
