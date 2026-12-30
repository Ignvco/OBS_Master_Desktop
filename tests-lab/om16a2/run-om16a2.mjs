#!/usr/bin/env node
/**
 * OBS MASTER V10 — OM-16A.2 Unified Characterization Entrypoint (Base 4.2.0).
 *
 * Modes:
 *   --mode=quick      Fast verification (1 attempt H01-H03, 1 warmup + 2 runs M1-M4, 4s M1)
 *   --mode=integrity  Full H01-H03 characterization (default 3 attempts per case)
 *   --mode=perf       Full M1-M4 baseline (default 2 warmups discarded + 5 independent runs, 60s M1)
 *   --mode=all        Both integrity (H01-H03) and baseline (M1-M4)
 *
 * Options:
 *   --out=<dir>          Output directory for JSON results (default: /tmp/obs-master-om16a2-<ts>)
 *   --scenarios=M1,M2..  Subset of M1..M4 for perf/all modes (default: M1,M2,M3,M4)
 *   --m1-variant=<v>     both | obs-connected | obs-disconnected (default: both)
 *   --attempts=<n>       Integrity attempts per case (default: 3; quick: 1)
 *   --warmups=<n>        Benchmark warmups discarded (default: 2; quick: 1)
 *   --runs=<n>           Benchmark independent runs (default: 5; quick: 2)
 *   --m1-seconds=<n>     M1 duration per cadence phase in seconds (default: 60; quick: 4)
 *   --strict-product     Exit with code 2 if any product defect is reproduced
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { detectEnvironmentCapabilities, REPO_ROOT } from './lib/engineHarness.mjs';
import { runIntegrityH01 } from './suites/integrityH01.mjs';
import { runIntegrityH02 } from './suites/integrityH02.mjs';
import { runIntegrityH03 } from './suites/integrityH03.mjs';
import { runPerfBenchmarks } from './suites/perfBenchmarks.mjs';
import { DEFAULT_SEED } from './lib/stats.mjs';

register('./lib/tsBundlerResolveHook.mjs', import.meta.url);

function parseArgs(argv) {
  const args = {
    mode: 'quick',
    outDir: null,
    scenarios: ['M1', 'M2', 'M3', 'M4'],
    m1Variant: 'both',
    attempts: null,
    warmups: null,
    runs: null,
    m1Seconds: null,
    seed: DEFAULT_SEED,
    strictProduct: false,
  };
  for (const raw of argv) {
    if (raw.startsWith('--mode=')) args.mode = raw.slice('--mode='.length);
    else if (raw.startsWith('--out=')) args.outDir = path.resolve(raw.slice('--out='.length));
    else if (raw.startsWith('--scenarios=')) args.scenarios = raw.slice('--scenarios='.length).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (raw.startsWith('--m1-variant=')) args.m1Variant = raw.slice('--m1-variant='.length);
    else if (raw.startsWith('--attempts=')) args.attempts = Number(raw.slice('--attempts='.length));
    else if (raw.startsWith('--warmups=')) args.warmups = Number(raw.slice('--warmups='.length));
    else if (raw.startsWith('--runs=')) args.runs = Number(raw.slice('--runs='.length));
    else if (raw.startsWith('--m1-seconds=')) args.m1Seconds = Number(raw.slice('--m1-seconds='.length));
    else if (raw.startsWith('--seed=')) args.seed = Number(raw.slice('--seed='.length));
    else if (raw === '--strict-product') args.strictProduct = true;
  }
  if (!['quick', 'integrity', 'perf', 'all'].includes(args.mode)) {
    throw new Error(`Modo no soportado: ${args.mode}. Usa quick | integrity | perf | all.`);
  }
  const isQuick = args.mode === 'quick';
  args.attempts = args.attempts ?? (isQuick ? 1 : 3);
  args.warmups = args.warmups ?? (isQuick ? 1 : 2);
  args.runs = args.runs ?? (isQuick ? 2 : 5);
  args.m1Seconds = args.m1Seconds ?? (isQuick ? 4 : 60);
  args.outDir = args.outDir ?? path.join(os.tmpdir(), `obs-master-om16a2-${Date.now()}`);
  return args;
}

function getGitHeadSha() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const relOut = path.relative(REPO_ROOT, args.outDir);
  if (!relOut.startsWith('..') && !path.isAbsolute(relOut)) {
    throw new Error(`--out debe apuntar fuera del árbol versionado del repositorio (recibido: ${args.outDir})`);
  }
  fs.mkdirSync(args.outDir, { recursive: true });

  const caps = detectEnvironmentCapabilities();
  const startedAtUtc = new Date().toISOString();
  const headSha = getGitHeadSha();

  console.log(`[OM-16A.2] Inicio · mode=${args.mode} · seed=${args.seed} · node=${caps.nodeVersion} (esperado=${caps.expectedNodeVersion}) · gc=${caps.gcAvailable ? 'SI' : 'NO'} · electron=${caps.hasElectronBinary ? 'SI' : 'NO'}`);

  const report = {
    meta: {
      phase: 'OM-16A.2',
      mode: args.mode,
      seed: args.seed,
      startedAtUtc,
      finishedAtUtc: null,
      gitHeadSha: headSha,
      environment: caps,
      parameters: {
        scenarios: args.scenarios,
        m1Variant: args.m1Variant,
        attempts: args.attempts,
        warmups: args.warmups,
        runs: args.runs,
        m1Seconds: args.m1Seconds,
      },
      isolationGuarantee: 'Directorio temporal privado único (STDQ_DATA_DIR), puerto loopback efímero (127.0.0.1:0), identidad verificada por sha256(dataDir), cero acceso a OBS real ni red externa.',
    },
    integrity: null,
    performance: null,
    summary: {
      harnessErrors: 0,
      productReproduced: [],
      productNotReproduced: [],
      productPending: [],
      productInconclusive: [],
    },
  };

  if (args.mode === 'quick' || args.mode === 'integrity' || args.mode === 'all') {
    console.log(`[OM-16A.2] Ejecutando caracterización H01–H03 (attempts=${args.attempts})...`);
    const h01 = await runIntegrityH01({ attempts: args.attempts, seed: args.seed });
    const h02 = await runIntegrityH02({ attempts: args.attempts, seed: args.seed });
    const h03 = await runIntegrityH03({ attempts: args.attempts, seed: args.seed });
    report.integrity = { H01: h01, H02: h02, H03: h03 };
  }

  if (args.mode === 'quick' || args.mode === 'perf' || args.mode === 'all') {
    console.log(`[OM-16A.2] Ejecutando línea base ${args.scenarios.join(',')} (warmups=${args.warmups}, runs=${args.runs}, m1Seconds=${args.m1Seconds}, m1Variant=${args.m1Variant})...`);
    report.performance = await runPerfBenchmarks({
      warmups: args.warmups,
      runs: args.runs,
      m1Seconds: args.m1Seconds,
      m1Variant: args.m1Variant,
      scenarios: args.scenarios,
      seed: args.seed,
    });
  }

  if (report.integrity?.H02 && report.performance?.M4) {
    const h024 = report.integrity.H02.find((c) => c.caseId === 'V-H02.4');
    if (h024) {
      const m4_100 = report.performance.M4.byCatalogSize['100'].aggregate;
      const m4_1000 = report.performance.M4.byCatalogSize['1000'].aggregate;
      const m4_2000 = report.performance.M4.byCatalogSize['2000'].aggregate;
      h024.observed =
        `Medido en M4 (${args.runs} corridas): apertura fría 100→${m4_100.coldOpenProcessCacheMs.median} ms, ` +
        `1.000→${m4_1000.coldOpenProcessCacheMs.median} ms, 2.000→${m4_2000.coldOpenProcessCacheMs.median} ms; ` +
        `apertura caliente p50 100→${m4_100.pooledWarmOpenMs.median} ms, 2.000→${m4_2000.pooledWarmOpenMs.median} ms; ` +
        `eventLoop máx med 100→${m4_100.engineEventLoopMaxMs.median} ms, 2.000→${m4_2000.engineEventLoopMaxMs.median} ms; ` +
        `PATCH /api/station/state concurrente p50 100→${m4_100.pooledConcurrentStatePatchMs.median} ms, 2.000→${m4_2000.pooledConcurrentStatePatchMs.median} ms; ` +
        `errores concurrentes=${m4_2000.totalConcurrentErrors}.`;
      h024.productStatus = (m4_2000.coldOpenProcessCacheMs.median ?? 0) > (m4_100.coldOpenProcessCacheMs.median ?? 0) * 2
        ? 'reproducido'
        : 'no reproducido bajo estas condiciones';
      h024.productStatusReason = 'Crecimiento cuantificado de latencia de libraryStore y event loop al escalar de 100 a 2.000 recursos en Graphics Engine real.';
      h024.reproFrequency = `${args.runs}/${args.runs} corridas M4`;
      h024.evidence = { m4Summary: { '100': m4_100, '1000': m4_1000, '2000': m4_2000 } };
    }
  }

  if (report.integrity) {
    const allCases = [...report.integrity.H01, ...report.integrity.H02, ...report.integrity.H03];
    for (const c of allCases) {
      if (c.harnessStatus !== 'PASS') report.summary.harnessErrors += 1;
      if (c.productStatus === 'reproducido') report.summary.productReproduced.push(c.caseId);
      else if (c.productStatus === 'no reproducido bajo estas condiciones') report.summary.productNotReproduced.push(c.caseId);
      else if (c.productStatus === 'pendiente') report.summary.productPending.push(c.caseId);
      else report.summary.productInconclusive.push(c.caseId);
    }
  }

  report.meta.finishedAtUtc = new Date().toISOString();

  const outFile = path.join(args.outDir, 'om16a2-results.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log('\n=== RESUMEN OM-16A.2 ===');
  console.log(`JSON estructurado: ${outFile}`);
  if (report.integrity) {
    for (const group of ['H01', 'H02', 'H03']) {
      for (const c of report.integrity[group]) {
        console.log(`  [${c.harnessStatus}] ${c.caseId} (${c.productStatus}) · ${c.reproFrequency} — ${c.title}`);
      }
    }
  }
  if (report.performance?.M1) {
    for (const [vk, vv] of Object.entries(report.performance.M1.variants)) {
      console.log(`  [M1:${vk}] Engine RSS pico med=${vv.aggregate.enginePeakRssMb.median} MB · health p50=${vv.aggregate.pooledHealthRttMs.median} ms · hostTelemetry sync p50=${vv.aggregate.pooledHostTelemetrySyncMs.median} ms (n=${vv.aggregate.pooledHostTelemetrySyncMs.sampleCount})`);
    }
  }
  if (report.performance?.M2) {
    const m2s = report.performance.M2.variants.standardLowerThird.aggregate;
    const m2c = report.performance.M2.variants.customLowerThird.aggregate;
    console.log(`  [M2] Standard PATCH=${m2s.httpPatchRequests.median} vs Custom PATCH=${m2c.httpPatchRequests.median} · SSE=0 (${m2s.allZeroSseDuringEdit && m2c.allZeroSseDuringEdit}) · OBS writes=0 (${m2s.allZeroObsWritesDuringEdit && m2c.allZeroObsWritesDuringEdit})`);
  }
  if (report.performance?.M3) {
    for (const [lc, lv] of Object.entries(report.performance.M3.byLayerCount)) {
      console.log(`  [M3:${lc} capas] ciclo p50=${lv.aggregate.pooledCycleLatencyMs.median} ms (p95=${lv.aggregate.pooledCycleLatencyMs.p95} ms) · heap delta med=${lv.aggregate.driverHeapDeltaMb.median} MB · parityFails=${lv.aggregate.totalParityFailures}`);
    }
  }
  if (report.performance?.M4) {
    for (const sz of ['100', '1000', '2000']) {
      const a = report.performance.M4.byCatalogSize[sz].aggregate;
      console.log(`  [M4:${sz}] cold=${a.coldOpenProcessCacheMs.median} ms · warm p50=${a.pooledWarmOpenMs.median} ms · search p50=${a.pooledExploreAssetsSearchMs.median} ms · statePATCH p50=${a.pooledConcurrentStatePatchMs.median} ms · elLoopMax=${a.engineEventLoopMaxMs.median} ms`);
    }
  }

  if (report.summary.harnessErrors > 0) process.exit(1);
  if (args.strictProduct && report.summary.productReproduced.length > 0) process.exit(2);
  process.exit(0);
}

main().catch((err) => {
  console.error('[OM-16A.2] ERROR DEL LABORATORIO:', err);
  process.exit(1);
});
