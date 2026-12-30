#!/usr/bin/env node
/**
 * OBS MASTER V10 — OM-16A.3 Unified Characterization & Strict Regression Entrypoint.
 *
 * Modes:
 *   --mode=quick      Fast verification (OBS controls, 1 attempt H01-H03, 1 warmup + 2 runs M1-M4, 4s M1)
 *   --mode=integrity  Full H01-H03 suite (default 3 attempts per case) + Electron UI if available
 *   --mode=strict     Strict regression mode over H01-H03 (+ M4 linkage if requested); exits non-zero on
 *                     ANY violated mandatory property (1), harness/infra error (2), or incomplete evidence (3).
 *   --mode=perf       Full M1-M4 baseline (default 2 warmups discarded + 5 independent runs, 60s M1)
 *   --mode=all        OBS controls + Electron UI (when available) + H01-H03 + M1-M4
 *
 * Options:
 *   --out=<dir>            Output directory for JSON results (MUST be outside git repository)
 *   --build-root=<dir>     Optional disposable compiled repo path (`dist/`, `desktop-app/compiled/`, Electron binary)
 *   --electron=auto|on|off Controls Electron UI execution (default: auto)
 *   --scenarios=M1,M2..    Subset of M1..M4 for perf/all modes (default: M1,M2,M3,M4)
 *   --m1-variant=<v>       both | obs-connected | obs-disconnected (default: both)
 *   --attempts=<n>         Integrity attempts per case (default: 3; quick: 1)
 *   --warmups=<n>          Benchmark warmups discarded (default: 2; quick: 1)
 *   --runs=<n>             Benchmark independent runs (default: 5; quick: 2)
 *   --m1-seconds=<n>       M1 duration per cadence phase in seconds (default: 60; quick: 4)
 *   --m1-ui-seconds=<n>    Electron M1 UI sampling seconds per cell (default: 3)
 *   --strict-product       Enable strict exit codes on any mode (`1` violation, `3` incomplete)
 *
 * Exit codes (documented in statusModel.mjs):
 *   0 = OK (clean characterization, OR in strict mode ALL mandatory properties verified)
 *   1 = STRICT_PRODUCT_VIOLATION (one or more mandatory product properties failed)
 *   2 = HARNESS_OR_INFRA_ERROR (lab exception, simulator control failure, or fatal Electron driver error)
 *   3 = STRICT_INCOMPLETE_EVIDENCE (missing mandatory evidence: PENDING / INCONCLUSIVE / INFRA_BLOCKED)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { detectEnvironmentCapabilities, REPO_ROOT } from './lib/engineHarness.mjs';
import { runObsSimulatorControls } from './suites/obsSimulatorControls.mjs';
import { runElectronUiSuite } from './lib/electronRunner.mjs';
import { runIntegrityH01 } from './suites/integrityH01.mjs';
import { runIntegrityH02 } from './suites/integrityH02.mjs';
import { runIntegrityH03 } from './suites/integrityH03.mjs';
import { runPerfBenchmarks } from './suites/perfBenchmarks.mjs';
import { DEFAULT_SEED } from './lib/stats.mjs';
import {
  EXECUTION_STATUS,
  EXIT_CODES,
  makeAssertion,
  PRODUCT_RESULT,
  summarizeRunResults,
  evaluateStrictVerdict,
  productResultToSpanishLabel,
} from './lib/statusModel.mjs';

register('./lib/tsBundlerResolveHook.mjs', import.meta.url);

function parseArgs(argv) {
  const args = {
    mode: 'quick',
    outDir: null,
    buildRoot: null,
    electron: 'auto',
    scenarios: ['M1', 'M2', 'M3', 'M4'],
    m1Variant: 'both',
    attempts: null,
    warmups: null,
    runs: null,
    m1Seconds: null,
    m1UiSeconds: 3,
    seed: DEFAULT_SEED,
    strictProduct: false,
  };
  for (const raw of argv) {
    if (raw.startsWith('--mode=')) args.mode = raw.slice('--mode='.length);
    else if (raw.startsWith('--out=')) args.outDir = path.resolve(raw.slice('--out='.length));
    else if (raw.startsWith('--build-root=')) args.buildRoot = path.resolve(raw.slice('--build-root='.length));
    else if (raw.startsWith('--electron=')) args.electron = raw.slice('--electron='.length);
    else if (raw.startsWith('--scenarios=')) args.scenarios = raw.slice('--scenarios='.length).split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    else if (raw.startsWith('--m1-variant=')) args.m1Variant = raw.slice('--m1-variant='.length);
    else if (raw.startsWith('--attempts=')) args.attempts = Number(raw.slice('--attempts='.length));
    else if (raw.startsWith('--warmups=')) args.warmups = Number(raw.slice('--warmups='.length));
    else if (raw.startsWith('--runs=')) args.runs = Number(raw.slice('--runs='.length));
    else if (raw.startsWith('--m1-seconds=')) args.m1Seconds = Number(raw.slice('--m1-seconds='.length));
    else if (raw.startsWith('--m1-ui-seconds=')) args.m1UiSeconds = Number(raw.slice('--m1-ui-seconds='.length));
    else if (raw.startsWith('--seed=')) args.seed = Number(raw.slice('--seed='.length));
    else if (raw === '--strict-product') args.strictProduct = true;
  }
  if (!['quick', 'integrity', 'strict', 'perf', 'all'].includes(args.mode)) {
    throw new Error(`Modo no soportado: ${args.mode}. Usa quick | integrity | strict | perf | all.`);
  }
  if (!['auto', 'on', 'off'].includes(args.electron)) {
    throw new Error(`--electron no soportado: ${args.electron}. Usa auto | on | off.`);
  }
  if (args.mode === 'strict') args.strictProduct = true;
  const isQuick = args.mode === 'quick';
  args.attempts = args.attempts ?? (isQuick ? 1 : 3);
  args.warmups = args.warmups ?? (isQuick ? 1 : 2);
  args.runs = args.runs ?? (isQuick ? 2 : 5);
  args.m1Seconds = args.m1Seconds ?? (isQuick ? 4 : 60);
  args.outDir = args.outDir ?? path.join(os.tmpdir(), `obs-master-om16a3-${Date.now()}`);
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

  const caps = detectEnvironmentCapabilities({ buildRoot: args.buildRoot });
  const startedAtUtc = new Date().toISOString();
  const headSha = getGitHeadSha();
  const runIntegrity = ['quick', 'integrity', 'strict', 'all'].includes(args.mode);
  const runPerf = ['quick', 'perf', 'all'].includes(args.mode);

  console.log(
    `[OM-16A.3] Inicio · mode=${args.mode} · strict=${args.strictProduct ? 'SI' : 'NO'} · seed=${args.seed} · node=${caps.nodeVersion} (esperado=${caps.expectedNodeVersion}) · gc=${caps.gcAvailable ? 'SI' : 'NO'} · electronUiCapable=${caps.canLaunchElectronUi ? 'SI' : 'NO'}`,
  );

  // 1. Mandatory OBS Simulator & SSE positive/negative control gate (§09)
  console.log('[OM-16A.3] Validando controles positivos y negativos del simulador OBS y canal SSE...');
  const obsControls = await runObsSimulatorControls({ seed: args.seed, buildRoot: args.buildRoot });
  if (!obsControls.allControlsPassed) {
    console.error('[OM-16A.3] FALLO EN CONTROLES DEL SIMULADOR OBS/SSE — abortando confianza en evidencia de cero actividad.');
  }

  // 2. Optional / Automatic Electron UI execution (§08)
  let electronResults = null;
  const shouldRunElectron = args.electron === 'on' || (args.electron === 'auto' && caps.canLaunchElectronUi);
  if (shouldRunElectron) {
    const uiScenarios = [];
    if (runIntegrity) uiScenarios.push('H01.1', 'H01.2', 'H01.3', 'H01.4', 'H01.5');
    if (runPerf) {
      if (args.scenarios.includes('M1')) uiScenarios.push('M1');
      if (args.scenarios.includes('M2')) uiScenarios.push('M2');
      if (args.scenarios.includes('M3')) uiScenarios.push('M3');
    }
    console.log(`[OM-16A.3] Ejecutando Electron 45.8.1 sandboxed UI driver (${uiScenarios.join(',')})...`);
    electronResults = await runElectronUiSuite({
      buildRoot: args.buildRoot,
      seed: args.seed,
      scenarios: uiScenarios,
      m1UiSeconds: args.m1UiSeconds,
    });
    if (!electronResults.ok) {
      console.error(`[OM-16A.3] Electron driver fallo/bloqueo: ${electronResults.blockedReason || JSON.stringify(electronResults.fatalError)}`);
    }
  } else {
    electronResults = {
      executed: false,
      ok: false,
      blockedReason: args.electron === 'off'
        ? 'Desactivado explícitamente mediante --electron=off.'
        : 'Binario Electron / dist/ / pantalla gráfica no disponibles en este entorno.',
      cases: {},
    };
  }

  const report = {
    meta: {
      phase: 'OM-16A.3',
      mode: args.mode,
      strictMode: args.strictProduct,
      seed: args.seed,
      startedAtUtc,
      finishedAtUtc: null,
      gitHeadSha: headSha,
      exitCodesReference: EXIT_CODES,
      environment: {
        ...caps,
        // Sanitize paths in report metadata
        distDirPath: caps.hasDistBuild ? '<build-root>/dist' : null,
        electronBinaryPath: caps.hasElectronBinary ? '<build-root>/desktop-app/node_modules/.bin/electron' : null,
        compiledEnginePath: caps.hasCompiledEngine ? '<build-root>/desktop-app/compiled/desktop-app/graphicsEngine.js' : null,
        sourceEnginePath: 'desktop-app/graphicsEngine.ts',
      },
      parameters: {
        scenarios: args.scenarios,
        m1Variant: args.m1Variant,
        attempts: args.attempts,
        warmups: args.warmups,
        runs: args.runs,
        m1Seconds: args.m1Seconds,
        m1UiSeconds: args.m1UiSeconds,
        electronOption: args.electron,
      },
      isolationGuarantee: 'Directorio temporal privado único (STDQ_DATA_DIR/OBS_MASTER_USER_DATA), puertos loopback efímeros (127.0.0.1:0), identidad verificada por sha256(dataDir), firewall Electron bloqueando puertos ajenos y puerto 4455, cero acceso a OBS real ni red externa.',
    },
    obsSimulatorControls: obsControls,
    electronUiSession: electronResults,
    integrity: null,
    performance: null,
    summary: null,
  };

  // 3. Integrity suites H01-H03
  if (runIntegrity) {
    console.log(`[OM-16A.3] Ejecutando suites H01–H03 (attempts=${args.attempts})...`);
    const h01 = await runIntegrityH01({
      attempts: args.attempts,
      seed: args.seed,
      buildRoot: args.buildRoot,
      electronResults: electronResults?.ok ? electronResults : null,
    });
    const h02 = await runIntegrityH02({ attempts: args.attempts, seed: args.seed, buildRoot: args.buildRoot });
    const h03 = await runIntegrityH03({ attempts: args.attempts, seed: args.seed, buildRoot: args.buildRoot });
    report.integrity = { H01: h01, H02: h02, H03: h03 };
  }

  // 4. Performance benchmarks M1-M4
  if (runPerf) {
    console.log(`[OM-16A.3] Ejecutando M1–M4 (${args.scenarios.join(',')}, warmups=${args.warmups}, runs=${args.runs}, m1Seconds=${args.m1Seconds})...`);
    report.performance = await runPerfBenchmarks({
      warmups: args.warmups,
      runs: args.runs,
      m1Seconds: args.m1Seconds,
      m1Variant: args.m1Variant,
      scenarios: args.scenarios,
      seed: args.seed,
      buildRoot: args.buildRoot,
      electronResults: electronResults?.ok ? electronResults : null,
    });
  }

  // Link M4 results into V-H02.4 when both ran
  if (report.integrity?.H02 && report.performance?.M4) {
    const h024 = report.integrity.H02.find((c) => c.caseId === 'V-H02.4');
    if (h024) {
      const m4_100 = report.performance.M4.byCatalogSize['100'].aggregate;
      const m4_1000 = report.performance.M4.byCatalogSize['1000'].aggregate;
      const m4_2000 = report.performance.M4.byCatalogSize['2000'].aggregate;
      const zeroConcErrors = m4_100.totalConcurrentErrors === 0 && m4_1000.totalConcurrentErrors === 0 && m4_2000.totalConcurrentErrors === 0;
      const coldRatio = (m4_2000.coldOpenProcessCacheMs.median ?? 0) / Math.max(0.001, m4_100.coldOpenProcessCacheMs.median ?? 1);
      const eventLoopAcceptable = (m4_2000.engineEventLoopMaxMs.median ?? 999) <= 50;

      h024.observed =
        `Medido en M4 (${args.runs} corridas): primera consulta 100→${m4_100.coldOpenProcessCacheMs.median} ms, ` +
        `1.000→${m4_1000.coldOpenProcessCacheMs.median} ms, 2.000→${m4_2000.coldOpenProcessCacheMs.median} ms (×${coldRatio.toFixed(1)}); ` +
        `caliente p50 100→${m4_100.pooledWarmOpenMs.median} ms, 2.000→${m4_2000.pooledWarmOpenMs.median} ms; ` +
        `eventLoop máx med 100→${m4_100.engineEventLoopMaxMs.median} ms, 2.000→${m4_2000.engineEventLoopMaxMs.median} ms; ` +
        `PATCH /api/station/state concurrente p50 100→${m4_100.pooledConcurrentStatePatchMs.median} ms, 2.000→${m4_2000.pooledConcurrentStatePatchMs.median} ms; ` +
        `errores concurrentes=${m4_2000.totalConcurrentErrors}.`;
      h024.executionStatus = EXECUTION_STATUS.EXECUTED;
      h024.assertions = [
        makeAssertion({
          id: 'H02.4-A1-ZERO-CONCURRENT-ERRORS',
          description: 'M4: 0 errores en concurrencia para 100, 1.000 y 2.000 recursos',
          expected: '0 errores',
          actual: `100:${m4_100.totalConcurrentErrors}, 1000:${m4_1000.totalConcurrentErrors}, 2000:${m4_2000.totalConcurrentErrors}`,
          status: zeroConcErrors ? 'PASS' : 'FAIL',
          level: 'benchmark-m4',
        }),
        makeAssertion({
          id: 'H02.4-A2-EVENT-LOOP-BOUNDED-2000',
          description: 'M4 (2.000 recursos): mediana de demora máxima del bucle de eventos <= 50 ms',
          expected: '<= 50 ms',
          actual: `${m4_2000.engineEventLoopMaxMs.median} ms`,
          status: eventLoopAcceptable ? 'PASS' : 'FAIL',
          level: 'benchmark-m4',
        }),
      ];
      h024.strictRegression = evaluateStrictVerdict(h024.assertions, h024.harnessStatus);
      h024.productResult = h024.strictRegression.strictPassed ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED;
      h024.productStatus = productResultToSpanishLabel(h024.productResult);
      h024.productStatusReason = eventLoopAcceptable
        ? 'Demora del bucle de eventos acotada con 0 errores concurrentes.'
        : `Demora máxima del bucle de eventos (${m4_2000.engineEventLoopMaxMs.median} ms) supera el umbral de 50 ms con 2.000 recursos.`;
      h024.reproFrequency = `${args.runs}/${args.runs} corridas M4`;
      h024.evidence = { m4Summary: { '100': m4_100, '1000': m4_1000, '2000': m4_2000 } };
    }
  }

  // 5. Final summary & differentiated exit code
  const allCases = report.integrity
    ? [...report.integrity.H01, ...report.integrity.H02, ...report.integrity.H03]
    : [];
  report.summary = summarizeRunResults({
    allCases,
    obsControlsReport: obsControls,
    strictMode: args.strictProduct,
  });

  // If Electron was explicitly requested (--electron=on) or ran and crashed fatally, surface as harness error (exit 2)
  if ((args.electron === 'on' && !electronResults?.ok) || (electronResults?.executed && !electronResults?.ok)) {
    report.summary.harnessErrors += 1;
    report.summary.infraErrors.push('ELECTRON_UI_DRIVER_FAILED');
    report.summary.exitCode = EXIT_CODES.HARNESS_OR_INFRA_ERROR;
    report.summary.exitCodeMeaning = 'HARNESS_OR_INFRA_ERROR (fallo fatal en controlador Electron UI)';
  }

  report.meta.finishedAtUtc = new Date().toISOString();

  const outFile = path.join(args.outDir, 'om16a2-results.json');
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2) + '\n', 'utf8');

  console.log('\n=== RESUMEN OM-16A.3 ===');
  console.log(`JSON estructurado: ${outFile}`);
  console.log(`Controles OBS/SSE: ${obsControls.allControlsPassed ? 'VALIDADOS (5/5)' : 'FALLIDOS'}`);
  console.log(`Electron UI:       ${electronResults?.ok ? `EJECUTADO OK (Electron ${electronResults.electronVersion}, sandbox=${electronResults.securityAudit?.allWindowsSandboxed}, blockedForeign=${electronResults.securityAudit?.blockedConnections?.length})` : (electronResults?.blockedReason || 'FALLO')}`);
  if (report.integrity) {
    for (const group of ['H01', 'H02', 'H03']) {
      for (const c of report.integrity[group]) {
        const sTag = c.strictRegression.strictPassed ? 'STRICT:PASS' : `STRICT:${c.strictRegression.strictVerdict}`;
        console.log(`  [${c.harnessStatus}|${sTag}|${c.executionStatus}] ${c.caseId} (${c.productStatus}) · ${c.reproFrequency} — ${c.title}`);
      }
    }
  }
  console.log(`Resumen: verified=${report.summary.productVerified.length}, reproduced=${report.summary.productReproduced.length}, pending=${report.summary.productPending.length}, inconclusive=${report.summary.productInconclusive.length}, harnessErrors=${report.summary.harnessErrors}`);
  console.log(`Exit code: ${report.summary.exitCode} — ${report.summary.exitCodeMeaning}`);

  process.exit(report.summary.exitCode);
}

main().catch((err) => {
  console.error('[OM-16A.3] ERROR TÉCNICO DEL LABORATORIO:', err);
  process.exit(EXIT_CODES.HARNESS_OR_INFRA_ERROR);
});
