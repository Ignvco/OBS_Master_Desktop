/**
 * OBS MASTER V10 — OM-16A.3 Methodologically Hardened M1–M4 Baseline Suite (Control 4.2.0).
 *
 * Preserves OM-16A.2 comparability & seed 160421 while resolving all methodological gaps (§10):
 * - M1: Explicitly separates windowVisibility, missionControlVisibility, and obsConnectionState,
 *       merging real Electron UI cells when available and marking headless cells explicitly.
 * - M2: Explicitly labels `policySource: 'lab_simulated_policy'` vs `'real_content_studio_ui'`
 *       (when Electron UI executed), and reports BOTH `confirmedRevisionsDelta` AND directly
 *       instrumented physical atomic disk writes & fsync calls (`engineMetricsPreload.mjs`).
 * - M3: Explicitly separates memory by process: driverProcess, graphicsEngineProcess,
 *       electronMainProcess, electronRendererProcess, electronGpuProcess; and separates
 *       structuralDataParity vs domRepresentationParity vs effectiveVisualParity.
 * - M4: Maintains 100 / 1.000 / 2.000 synthetic validated catalogs, documenting exact
 *       concurrent request breakdown, process-cache vs OS page-cache caveat, event-loop delay,
 *       and instrumented disk I/O.
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  connectSseWatcher,
  createIsolatedRuntimeDir,
  createLoopbackProxy,
  diffDiskIo,
  REPO_ROOT,
  spawnIsolatedEngine,
} from '../lib/engineHarness.mjs';
import { connectLoopbackObsWs, startMockObsServer } from '../lib/mockObsServer.mjs';
import {
  buildMixedLayers,
  buildSyntheticStation,
  seedSyntheticLibraryCatalog,
} from '../lib/syntheticFixtures.mjs';
import { createSeededRng, DEFAULT_SEED, summarizeSamples } from '../lib/stats.mjs';

const require = createRequire(import.meta.url);
const { createHostTelemetryCollector } = require(path.join(REPO_ROOT, 'desktop-app', 'hostTelemetry.cjs'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function installLoopbackFetch(baseUrl) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    const headers = {
      Origin: baseUrl,
      ...(init?.headers ?? {}),
    };
    return originalFetch(url, { ...init, headers });
  };
  return () => { globalThis.fetch = originalFetch; };
}

/**
 * M1 — Engine + hostTelemetry.cjs + loopback health/SSE + Mock OBS WS v5,
 * with explicit separation of windowVisibility, missionControlVisibility, and obsConnectionState.
 */
export async function runM1({
  warmups = 2,
  runs = 5,
  phaseSeconds = 60,
  variant = 'both',
  seed = DEFAULT_SEED,
  buildRoot = null,
  electronResults = null,
} = {}) {
  const variantsToRun = variant === 'both'
    ? [
        {
          key: 'obs_simulated_2s_cadence',
          withMockObs: true,
          pollEverySec: 2,
          axes: {
            windowVisibility: 'N/D_headless_engine_only',
            missionControlVisibility: 'simulated_2s_visible_cadence',
            obsConnectionState: 'connected_simulated',
          },
        },
        {
          key: 'obs_disconnected_4s_cadence',
          withMockObs: false,
          pollEverySec: 4,
          axes: {
            windowVisibility: 'N/D_headless_engine_only',
            missionControlVisibility: 'simulated_4s_hidden_cadence',
            obsConnectionState: 'disconnected',
          },
        },
      ]
    : variant === 'obs-connected'
      ? [{
          key: 'obs_simulated_2s_cadence',
          withMockObs: true,
          pollEverySec: 2,
          axes: {
            windowVisibility: 'N/D_headless_engine_only',
            missionControlVisibility: 'simulated_2s_visible_cadence',
            obsConnectionState: 'connected_simulated',
          },
        }]
      : [{
          key: 'obs_disconnected_4s_cadence',
          withMockObs: false,
          pollEverySec: 4,
          axes: {
            windowVisibility: 'N/D_headless_engine_only',
            missionControlVisibility: 'simulated_4s_hidden_cadence',
            obsConnectionState: 'disconnected',
          },
        }];

  const variantOutputs = {};

  for (const v of variantsToRun) {
    const totalIter = warmups + runs;
    const keptRuns = [];
    const pooledHealthRtts = [];
    const pooledHostMs = [];
    const pooledObsRpcMs = [];

    for (let iter = 0; iter < totalIter; iter += 1) {
      const isWarmup = iter < warmups;
      const dirs = createIsolatedRuntimeDir(`om16a3-m1-${v.key}-`);
      let engine = null;
      let proxy = null;
      let sse = null;
      let mockObs = null;
      let obsWs = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, metricsSampleMs: 1000, buildRoot });
        const bootMs = engine.bootMs;
        proxy = await createLoopbackProxy(engine.baseUrl);
        const stationSeed = await buildSyntheticStation(seed + iter, { customCount: 5 });
        await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stationSeed),
        });
        sse = connectSseWatcher(engine.baseUrl);
        await sse.ready;

        if (v.withMockObs) {
          mockObs = await startMockObsServer(engine.port);
          obsWs = await connectLoopbackObsWs(mockObs.port);
          await obsWs.request('GetSceneList');
        }

        const hostCollector = createHostTelemetryCollector({ diskTargetDir: dirs.dataDir, minCacheMs: 0 });
        hostCollector.collectSnapshot(true);

        proxy.resetRequests();
        const obsMark = mockObs ? mockObs.getRpcMark() : 0;
        const healthRtts = [];
        const hostCollectMs = [];
        const obsStatsRtts = [];
        const tPhase0 = performance.now();

        for (let sec = 0; sec < phaseSeconds; sec += 1) {
          const target = tPhase0 + sec * 1000;
          const wait = target - performance.now();
          if (wait > 1) await sleep(wait);

          if (sec % v.pollEverySec === 0) {
            const tH = performance.now();
            const r = await fetch(`${proxy.baseUrl}/api/station/health`, { cache: 'no-store' });
            await r.json();
            healthRtts.push(performance.now() - tH);

            const tHost = performance.now();
            hostCollector.collectSnapshot(true);
            hostCollectMs.push(performance.now() - tHost);

            if (obsWs) {
              const tObs = performance.now();
              await obsWs.request('GetStats');
              obsStatsRtts.push(performance.now() - tObs);
            }
          }
        }

        const elapsedSec = (performance.now() - tPhase0) / 1000;
        const reqs = proxy.getRequests();
        const totalBytes = reqs.reduce((a, r) => a + r.reqBytes + r.resBytes, 0);
        const sseSnap = sse.getSnapshot();
        const endHealth = (await engine.health()).body;
        const obsWriteRpcs = mockObs ? mockObs.getWriteRpcsSince(obsMark).length : 0;
        const obsTotalRpcs = mockObs ? mockObs.getRpcsSince(obsMark).length : 0;

        obsWs?.close();
        obsWs = null;
        sse.close();
        sse = null;
        const stopRes = await engine.stop();
        engine = null;
        if (mockObs) {
          await mockObs.close();
          mockObs = null;
        }

        if (!isWarmup) {
          pooledHealthRtts.push(...healthRtts);
          pooledHostMs.push(...hostCollectMs);
          pooledObsRpcMs.push(...obsStatsRtts);
          keptRuns.push({
            run: iter - warmups + 1,
            durationSec: Number(elapsedSec.toFixed(2)),
            engineBootMs: bootMs,
            engineMetrics: stopRes.metrics
              ? {
                  cpuAvgPercent: stopRes.metrics.cpuAvgPercent,
                  eventLoopDelayMs: stopRes.metrics.eventLoopDelayMs,
                  memoryPeakRssMb: stopRes.metrics.memoryPeakRssMb,
                  memoryPeakHeapMb: stopRes.metrics.memoryPeakHeapMb,
                  memoryEndMb: stopRes.metrics.memoryEndMb,
                }
              : null,
            sseClients: endHealth.sseClients,
            sseHeartbeatsObserved: sseSnap.heartbeats,
            sseUnexpectedUpdates: sseSnap.updateEventCount,
            loopbackReqCount: reqs.length,
            loopbackReqPerSec: Number((reqs.length / Math.max(0.1, elapsedSec)).toFixed(3)),
            loopbackKbPerSec: Number(((totalBytes / 1024) / Math.max(0.1, elapsedSec)).toFixed(3)),
            obsReadRpcs: obsTotalRpcs - obsWriteRpcs,
            obsWriteRpcs,
            healthRttMs: summarizeSamples(healthRtts, { unit: 'ms' }),
            hostTelemetrySyncCallMs: summarizeSamples(hostCollectMs, { unit: 'ms' }),
            ...(obsStatsRtts.length ? { obsGetStatsRttMs: summarizeSamples(obsStatsRtts, { unit: 'ms' }) } : {}),
          });
        }
      } finally {
        obsWs?.close();
        sse?.close();
        if (mockObs) await mockObs.close();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    variantOutputs[v.key] = {
      axes: v.axes,
      runsExecuted: keptRuns.length,
      phaseDurationSec: phaseSeconds,
      pollEverySec: v.pollEverySec,
      withMockObs: v.withMockObs,
      aggregate: {
        engineCpuAvgPercent: summarizeSamples(keptRuns.map((r) => r.engineMetrics?.cpuAvgPercent), { unit: '%' }),
        enginePeakRssMb: summarizeSamples(keptRuns.map((r) => r.engineMetrics?.memoryPeakRssMb), { unit: 'MB' }),
        enginePeakHeapMb: summarizeSamples(keptRuns.map((r) => r.engineMetrics?.memoryPeakHeapMb), { unit: 'MB' }),
        engineEventLoopP95Ms: summarizeSamples(keptRuns.map((r) => r.engineMetrics?.eventLoopDelayMs?.p95), { unit: 'ms' }),
        pooledHealthRttMs: summarizeSamples(pooledHealthRtts, { unit: 'ms' }),
        pooledHostTelemetrySyncMs: summarizeSamples(pooledHostMs, { unit: 'ms' }),
        ...(pooledObsRpcMs.length ? { pooledObsGetStatsRttMs: summarizeSamples(pooledObsRpcMs, { unit: 'ms' }) } : {}),
        totalObsWriteRpcs: keptRuns.reduce((a, r) => a + r.obsWriteRpcs, 0),
        totalUnexpectedSseUpdates: keptRuns.reduce((a, r) => a + r.sseUnexpectedUpdates, 0),
      },
      runs: keptRuns,
    };
  }

  const electronUiM1 = electronResults?.cases?.uiPerfM1 ?? null;
  return {
    id: 'M1',
    scope: 'Graphics Engine real + hostTelemetry.cjs + loopback + Mock OBS WS v5; ejes de visibilidad de ventana y Mission Control medidos separadamente cuando Electron UI se ejecuta.',
    warmupsDiscarded: warmups,
    phaseDurationSec: phaseSeconds,
    electronUiCells: electronUiM1 ?? 'N/D (Electron UI no ejecutado en esta corrida)',
    unavailableMetrics: {
      realObsStudioTraffic: 'N/D (OBS Studio real excluido del laboratorio)',
      lenovoThermalOrFanNoise: 'N/D (entorno remoto, nunca atribuible al Lenovo ni a BROADCAST-01)',
      ...(!electronUiM1 ? {
        electronMainRendererGpuMetrics: 'N/D (Electron UI no ejecutado)',
        windowVisibleVsHiddenTray: 'N/D (Electron UI no ejecutado)',
      } : {}),
    },
    variants: variantOutputs,
  };
}

/**
 * M2 — Lower Third standard vs custom:
 * Explicitly distinguishes `lab_simulated_policy` (SharedStation calls with direct fs/fsync instrumentation)
 * from `real_content_studio_ui` (Electron Content Studio input -> next rAF approximation).
 */
export async function runM2({
  warmups = 2,
  runs = 5,
  seed = DEFAULT_SEED,
  buildRoot = null,
  electronResults = null,
} = {}) {
  const { SharedStation } = await import('../../../src/services/sharedStation.ts');
  const { createHistory, pushHistory, stepHistory } = await import('../../../src/utils/editorHistory.ts');

  const runVariant = async (variant) => {
    const totalIter = warmups + runs;
    const keptRuns = [];
    const pooledPatchRtts = [];
    const pooledHistoryPushMs = [];

    for (let iter = 0; iter < totalIter; iter += 1) {
      const isWarmup = iter < warmups;
      const dirs = createIsolatedRuntimeDir(`om16a3-m2-${variant}-`);
      let engine = null;
      let proxy = null;
      let sse = null;
      let mockObs = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        sse = connectSseWatcher(engine.baseUrl);
        await sse.ready;
        mockObs = await startMockObsServer(engine.port);

        const stationSeed = await buildSyntheticStation(seed + 2000 + iter, { customCount: 2 });
        const customId = Object.keys(stationSeed.draftCustomComponents)[0];
        restoreFetch = installLoopbackFetch(proxy.baseUrl);
        SharedStation.resetRevision();
        await SharedStation.publish(stationSeed);
        await SharedStation.read();

        const revBefore = (await engine.health()).body.publishedRevision ?? 0;
        const ioBefore = await engine.readDiskIoSnapshot();
        const sseMark = sse.markUpdates();
        const obsMark = mockObs.getRpcMark();
        proxy.resetRequests();

        let currentDoc = variant === 'standard'
          ? structuredClone(stationSeed.draftComponents['lower-third'])
          : structuredClone(stationSeed.draftCustomComponents[customId]);
        const drafts = structuredClone(stationSeed.draftComponents);
        const customDrafts = structuredClone(stationSeed.draftCustomComponents);

        let history = createHistory(currentDoc);
        const historyPushTimesMs = [];
        const publishPromises = [];
        let debounceTimer = null;
        let clientInFlight = 0;
        let maxClientQueue = 0;

        const flushStandard = () => {
          debounceTimer = null;
          clientInFlight += 1;
          if (clientInFlight > maxClientQueue) maxClientQueue = clientInFlight;
          const p = SharedStation.publish({ draftComponents: structuredClone(drafts) })
            .finally(() => { clientInFlight -= 1; });
          publishPromises.push(p);
        };

        const emitEdit = (nextDoc, group) => {
          currentDoc = nextDoc;
          const tH0 = performance.now();
          history = pushHistory(history, nextDoc, group);
          historyPushTimesMs.push(performance.now() - tH0);

          if (variant === 'standard') {
            drafts['lower-third'] = nextDoc;
            if (debounceTimer) clearTimeout(debounceTimer);
            debounceTimer = setTimeout(flushStandard, 350);
          } else {
            customDrafts[customId] = nextDoc;
            clientInFlight += 1;
            if (clientInFlight > maxClientQueue) maxClientQueue = clientInFlight;
            const p = SharedStation.publish({ draftCustomComponents: structuredClone(customDrafts) })
              .finally(() => { clientInFlight -= 1; });
            publishPromises.push(p);
          }
        };

        const tScript0 = performance.now();

        for (let k = 1; k <= 40; k += 1) {
          const target = tScript0 + k * 100;
          const wait = target - performance.now();
          if (wait > 1) await sleep(wait);
          emitEdit({
            ...currentDoc,
            content: { ...currentDoc.content, name: `Titular M2 ${'X'.repeat(k % 20)} #${k}` },
            updatedAt: new Date().toISOString(),
          }, 'property:content');
        }

        const tDrag0 = performance.now();
        for (let d = 1; d <= 60; d += 1) {
          const target = tDrag0 + d * 16;
          const wait = target - performance.now();
          if (wait > 1) await sleep(wait);
          emitEdit({
            ...currentDoc,
            geometry: { ...currentDoc.geometry, x: 120 + d * 3, y: 820 - d },
            updatedAt: new Date().toISOString(),
          }, 'drag:m2');
        }

        for (let u = 0; u < 10; u += 1) {
          const undone = stepHistory(history, -1);
          if (undone.value) {
            history = undone.state;
            emitEdit({ ...undone.value, updatedAt: new Date().toISOString() }, null);
          }
          const redone = stepHistory(history, 1);
          if (redone.value) {
            history = redone.state;
            emitEdit({ ...redone.value, updatedAt: new Date().toISOString() }, null);
          }
        }

        await sleep(500);
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          flushStandard();
        }
        await Promise.all(publishPromises);
        const totalElapsedMs = Number((performance.now() - tScript0).toFixed(3));

        const reqs = proxy.getRequests().filter((r) => r.route === '/api/station/state' && r.method === 'PATCH');
        const revAfter = (await engine.health()).body.publishedRevision ?? 0;
        const ioAfter = await engine.readDiskIoSnapshot();
        const ioDelta = diffDiskIo(ioBefore, ioAfter);
        const sseDuringEdit = sse.updatesSince(sseMark);
        const obsWritesDuringEdit = mockObs.getWriteRpcsSince(obsMark).length;

        const sseCtrlMark = sse.markUpdates();
        await SharedStation.publishGraphic(variant === 'standard' ? 'lower-third' : customId);
        await sleep(100);
        const sseControlCount = sse.updatesSince(sseCtrlMark).length;

        sse.close();
        sse = null;
        const stopRes = await engine.stop();
        engine = null;
        await mockObs.close();
        mockObs = null;

        if (!isWarmup) {
          pooledPatchRtts.push(...reqs.map((r) => r.rttMs));
          pooledHistoryPushMs.push(...historyPushTimesMs);
          keptRuns.push({
            run: iter - warmups + 1,
            policySource: 'lab_simulated_policy',
            totalElapsedMs,
            httpPatchRequests: reqs.length,
            totalRequestBytes: reqs.reduce((a, r) => a + r.reqBytes, 0),
            confirmedRevisionsDelta: revAfter - revBefore,
            instrumentedPhysicalWrites: ioDelta.physicalAtomicWrites,
            instrumentedFsyncTotalOps: ioDelta.totalFsyncCalls,
            instrumentedFileFsyncOps: ioDelta.fileFsyncCalls,
            instrumentedDirFsyncOps: ioDelta.dirFsyncCalls,
            maxClientQueueDepth: maxClientQueue,
            patchRttMs: summarizeSamples(reqs.map((r) => r.rttMs), { unit: 'ms' }),
            editorHistoryPushMs: summarizeSamples(historyPushTimesMs, { unit: 'ms' }),
            sseUpdatesDuringPureEdit: sseDuringEdit.length,
            obsWriteRpcsDuringPureEdit: obsWritesDuringEdit,
            sseControlPublishDetected: sseControlCount === 1,
            engineEventLoopP95Ms: stopRes.metrics?.eventLoopDelayMs?.p95 ?? null,
          });
        }
      } finally {
        sse?.close();
        restoreFetch?.();
        if (mockObs) await mockObs.close();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    return {
      variant,
      policySource: 'lab_simulated_policy',
      runsExecuted: keptRuns.length,
      aggregate: {
        httpPatchRequests: summarizeSamples(keptRuns.map((r) => r.httpPatchRequests), { unit: 'count', decimals: 1 }),
        confirmedRevisionsDelta: summarizeSamples(keptRuns.map((r) => r.confirmedRevisionsDelta), { unit: 'count', decimals: 1 }),
        instrumentedPhysicalWrites: summarizeSamples(keptRuns.map((r) => r.instrumentedPhysicalWrites), { unit: 'count', decimals: 1 }),
        instrumentedFsyncTotalOps: summarizeSamples(keptRuns.map((r) => r.instrumentedFsyncTotalOps), { unit: 'count', decimals: 1 }),
        totalRequestBytes: summarizeSamples(keptRuns.map((r) => r.totalRequestBytes), { unit: 'bytes', decimals: 0 }),
        maxClientQueueDepth: summarizeSamples(keptRuns.map((r) => r.maxClientQueueDepth), { unit: 'count', decimals: 1 }),
        totalElapsedMs: summarizeSamples(keptRuns.map((r) => r.totalElapsedMs), { unit: 'ms' }),
        pooledPatchRttMs: summarizeSamples(pooledPatchRtts, { unit: 'ms' }),
        pooledEditorHistoryPushMs: summarizeSamples(pooledHistoryPushMs, { unit: 'ms' }),
        allZeroSseDuringEdit: keptRuns.every((r) => r.sseUpdatesDuringPureEdit === 0),
        allZeroObsWritesDuringEdit: keptRuns.every((r) => r.obsWriteRpcsDuringPureEdit === 0),
        allControlPublishDetected: keptRuns.every((r) => r.sseControlPublishDetected === true),
      },
      runs: keptRuns,
    };
  };

  const electronUiM2 = electronResults?.cases?.uiPerfM2 ?? null;
  return {
    id: 'M2',
    scope: 'Separa explícitamente políticas simuladas en laboratorio (lab_simulated_policy con instrumentación directa fs/fsync) del recorrido real en Content Studio (real_content_studio_ui en Electron).',
    warmupsDiscarded: warmups,
    realContentStudioUi: electronUiM2 ?? 'N/D (Electron UI no ejecutado)',
    unavailableMetrics: {
      physicalDisplayPresentationMs: 'N/D (requestAnimationFrame aproxima siguiente cuadro de composición, nunca presentación física)',
      obsRealWrites: 'N/D (OBS Studio real excluido)',
      ...(!electronUiM2 ? { inputToNextRafMs: 'N/D (Electron UI no ejecutado)' } : {}),
    },
    variants: {
      standardLowerThird: await runVariant('standard'),
      customLowerThird: await runVariant('custom'),
    },
  };
}

/**
 * M3 — 5, 15, and 30 mixed layers across 20 cycles, explicitly separating:
 * - Memory across 5 process roles (driver, graphicsEngine, electronMain, electronRenderer, electronGpu)
 * - Parity across 3 levels (structuralDataParity, domRepresentationParity, effectiveVisualParity).
 */
export async function runM3({
  warmups = 2,
  runs = 5,
  seed = DEFAULT_SEED,
  buildRoot = null,
  electronResults = null,
} = {}) {
  const {
    AnimationLifecycleController,
    createOverlaySliceCursor,
    evaluateOverlayUpdate,
  } = await import('../../../src/utils/animationLifecycle.ts');
  const { layerStackZ } = await import('../../../src/utils/layerStack.ts');
  const { templateLayerProps } = await import('../../../src/utils/graphicLayers.ts');

  const layerCounts = [5, 15, 30];
  const byLayerCount = {};

  for (const layerCount of layerCounts) {
    const totalIter = warmups + runs;
    const keptRuns = [];
    const pooledCycleLatencies = [];

    for (let iter = 0; iter < totalIter; iter += 1) {
      const isWarmup = iter < warmups;
      const dirs = createIsolatedRuntimeDir(`om16a3-m3-${layerCount}-`);
      let engine = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, metricsSampleMs: 200, buildRoot });
        const rng = createSeededRng(seed + 3000 + layerCount * 100 + iter);
        const stationSeed = await buildSyntheticStation(seed + 3000 + iter, { customCount: 1 });
        const layers = buildMixedLayers(rng, layerCount);
        const baseOrder = ['accent', 'badge', 'headline', 'subtitle', ...layers.map((l) => l.id)];

        stationSeed.components['lower-third'].layers = structuredClone(layers);
        stationSeed.components['lower-third'].layerOrder = [...baseOrder];
        stationSeed.draftComponents['lower-third'].layers = structuredClone(layers);
        stationSeed.draftComponents['lower-third'].layerOrder = [...baseOrder];

        await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stationSeed),
        });

        let heapCycle2Mb = null;
        let heapCycle20Mb = null;
        let rssCycle2Mb = null;
        let rssCycle20Mb = null;
        const cycleLatenciesMs = [];
        let structuralParityFailures = 0;

        for (let cycle = 1; cycle <= 20; cycle += 1) {
          const tC0 = performance.now();
          const sse = connectSseWatcher(engine.baseUrl);
          await sse.ready;

          const ctrl = new AnimationLifecycleController();
          ctrl.transition('READY');
          let cursor = createOverlaySliceCursor();

          for (const vis of [true, false]) {
            stationSeed.components['lower-third'] = {
              ...stationSeed.components['lower-third'],
              visibleInOBS: vis,
              updatedAt: new Date().toISOString(),
            };
            const patchRes = await engine.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ components: stationSeed.components }),
            });
            const rev = patchRes.json?.revision ?? cycle;
            const epoch = patchRes.json?.epoch ?? 'e1';
            const decision = evaluateOverlayUpdate(
              cursor,
              { _epoch: epoch, _revision: rev, components: stationSeed.components },
              'lower-third',
            );
            cursor = decision.nextCursor;
            ctrl.onVisibilityChange(vis, 20, 20);

            const editorComp = stationSeed.draftComponents['lower-third'];
            const overlayComp = stationSeed.components['lower-third'];
            for (const l of layers) {
              if (layerStackZ(editorComp, l.id) !== layerStackZ(overlayComp, l.id)) {
                structuralParityFailures += 1;
              }
            }
            const pEditor = templateLayerProps(editorComp, 'headline', null);
            const pOverlay = templateLayerProps(overlayComp, 'headline', null);
            if (JSON.stringify(pEditor.style) !== JSON.stringify(pOverlay.style)) {
              structuralParityFailures += 1;
            }
          }

          ctrl.dispose();
          sse.close();
          cycleLatenciesMs.push(performance.now() - tC0);

          if (cycle === 2 || cycle === 20) {
            if (typeof globalThis.gc === 'function') globalThis.gc();
            const mem = process.memoryUsage();
            const heapMb = Number((mem.heapUsed / (1024 * 1024)).toFixed(3));
            const rssMb = Number((mem.rss / (1024 * 1024)).toFixed(3));
            if (cycle === 2) { heapCycle2Mb = heapMb; rssCycle2Mb = rssMb; }
            if (cycle === 20) { heapCycle20Mb = heapMb; rssCycle20Mb = rssMb; }
          }
        }

        await sleep(100);
        const endHealth = (await engine.health()).body;
        const stopRes = await engine.stop();
        engine = null;

        if (!isWarmup) {
          pooledCycleLatencies.push(...cycleLatenciesMs);
          keptRuns.push({
            run: iter - warmups + 1,
            cycles: 20,
            cycleLatencyMs: summarizeSamples(cycleLatenciesMs, { unit: 'ms' }),
            memoryByProcess: {
              driverProcess: {
                heapCycle2Mb,
                heapCycle20Mb,
                heapDeltaMb: Number((heapCycle20Mb - heapCycle2Mb).toFixed(3)),
                rssCycle2Mb,
                rssCycle20Mb,
              },
              graphicsEngineProcess: {
                peakRssMb: stopRes.metrics?.memoryPeakRssMb ?? null,
                peakHeapMb: stopRes.metrics?.memoryPeakHeapMb ?? null,
                endRssMb: stopRes.metrics?.memoryEndMb?.rssMb ?? null,
              },
              electronMainProcess: 'Ver bloque electronUiM3 (separado por proceso)',
              electronRendererProcess: 'Ver bloque electronUiM3 (separado por proceso)',
              electronGpuProcess: 'Ver bloque electronUiM3 (separado por proceso)',
            },
            driverHeapDeltaMb: Number((heapCycle20Mb - heapCycle2Mb).toFixed(3)),
            engineEndSseClients: endHealth.sseClients,
            enginePeakRssMb: stopRes.metrics?.memoryPeakRssMb ?? null,
            engineEventLoopP95Ms: stopRes.metrics?.eventLoopDelayMs?.p95 ?? null,
            parityChecks: {
              structuralDataParityFailures: structuralParityFailures,
              domRepresentationParity: 'Ver bloque electronUiM3',
              effectiveVisualParity: 'N/D (paridad visual en píxeles bajo OBS CEF físico fuera del alcance remoto)',
            },
            structuralParityFailures,
          });
        }
      } finally {
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    byLayerCount[String(layerCount)] = {
      layerCount,
      runsExecuted: keptRuns.length,
      aggregate: {
        pooledCycleLatencyMs: summarizeSamples(pooledCycleLatencies, { unit: 'ms' }),
        driverHeapDeltaMb: summarizeSamples(keptRuns.map((r) => r.driverHeapDeltaMb), { unit: 'MB' }),
        enginePeakRssMb: summarizeSamples(keptRuns.map((r) => r.enginePeakRssMb), { unit: 'MB' }),
        allZeroResidualSseClients: keptRuns.every((r) => r.engineEndSseClients === 0),
        totalStructuralParityFailures: keptRuns.reduce((a, r) => a + r.structuralParityFailures, 0),
      },
      runs: keptRuns,
    };
  }

  const electronUiM3 = electronResults?.cases?.uiPerfM3 ?? null;
  return {
    id: 'M3',
    scope: 'Diferencia memoria del ejecutor, motor gráfico, Electron Main, Renderer y GPU; distingue paridad estructural de datos, representación DOM y paridad visual efectiva.',
    gcAvailable: typeof globalThis.gc === 'function',
    warmupsDiscarded: warmups,
    electronUiM3: electronUiM3 ?? 'N/D (Electron UI no ejecutado)',
    unavailableMetrics: {
      effectiveVisualPixelParityObsCef: 'N/D (OBS Studio CEF real excluido)',
      ...(!electronUiM3 ? {
        electronMainRendererGpuMemory: 'N/D (Electron UI no ejecutado)',
        domRepresentationParity: 'N/D (Electron UI no ejecutado)',
      } : {}),
    },
    byLayerCount,
  };
}

/**
 * M4 — 100, 1.000, and 2.000 synthetic validated resources.
 */
export async function runM4({ warmups = 2, runs = 5, seed = DEFAULT_SEED, buildRoot = null } = {}) {
  const { exploreAssets, assetPage } = await import('../../../src/utils/libraryExplorer.ts');
  const sizes = [100, 1000, 2000];
  const byCatalogSize = {};

  const searchQueries = [
    ['edición', 'all', 'all', 'recent'],
    ['música', 'audio', 'all', 'name'],
    ['gráfica', 'image', 'linked', 'size'],
    ['apertura', 'all', 'missing', 'recent'],
    ['cámara', 'all', 'all', 'name'],
    ['', 'all', 'all', 'name'],
    ['', 'video', 'all', 'size'],
    ['', 'image', 'all', 'recent'],
    ['óptica', 'all', 'all', 'name'],
    ['lote-1', 'all', 'all', 'recent'],
  ];

  for (const size of sizes) {
    const totalIter = warmups + runs;
    const keptRuns = [];
    const pooledWarmOpens = [];
    const pooledSearches = [];
    const pooledConcurrentState = [];
    const pooledConcurrentHealth = [];
    const pooledConcurrentLibGet = [];
    const pooledConcurrentLibPost = [];

    for (let iter = 0; iter < totalIter; iter += 1) {
      const isWarmup = iter < warmups;
      const dirs = createIsolatedRuntimeDir(`om16a3-m4-${size}-`);
      let engine = null;
      try {
        const seeded = await seedSyntheticLibraryCatalog(dirs.dataDir, size, seed + iter);
        const stationSeed = await buildSyntheticStation(seed + 4000 + iter, { customCount: 2 });

        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, metricsSampleMs: 200, buildRoot });
        await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stationSeed),
        });

        const coldRes = await engine.request('/api/station/library', { timeoutMs: 20_000 });
        const coldOpenMs = coldRes.rttMs;
        const loadedCatalog = coldRes.json?.library;
        const linkedIds = seeded.activeEpisode.assetIds ?? [];

        const warmOpenSamples = [];
        for (let w = 0; w < 5; w += 1) {
          const wr = await engine.request('/api/station/library', { timeoutMs: 20_000 });
          warmOpenSamples.push(wr.rttMs);
        }

        const searchSamples = [];
        for (let q = 0; q < 30; q += 1) {
          const [term, typeF, statusF, sortF] = searchQueries[q % searchQueries.length];
          const tQ0 = performance.now();
          const filtered = exploreAssets(loadedCatalog.assets, term, typeF, statusF, sortF, linkedIds);
          assetPage(filtered, 1);
          searchSamples.push(performance.now() - tQ0);
        }

        const ioBeforeConc = await engine.readDiskIoSnapshot();
        let concurrentErrors = 0;
        const concurrentStateLatencies = [];
        const concurrentHealthLatencies = [];
        const concurrentLibGetLatencies = [];
        const concurrentLibPostLatencies = [];

        const batchPromises = [];
        for (let c = 0; c < 10; c += 1) {
          batchPromises.push(
            engine.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                countdown: { ...stationSeed.countdown, remainingSeconds: 300 - c },
              }),
              timeoutMs: 20_000,
            }).then((r) => {
              if (r.status !== 200) concurrentErrors += 1;
              concurrentStateLatencies.push(r.rttMs);
            }),
          );
          batchPromises.push(
            engine.request('/api/station/health', { timeoutMs: 20_000 }).then((r) => {
              if (r.status !== 200) concurrentErrors += 1;
              concurrentHealthLatencies.push(r.rttMs);
            }),
          );
        }
        for (let lg = 0; lg < 4; lg += 1) {
          batchPromises.push(
            engine.request('/api/station/library', { timeoutMs: 20_000 }).then((r) => {
              if (r.status !== 200) concurrentErrors += 1;
              concurrentLibGetLatencies.push(r.rttMs);
            }),
          );
        }
        for (let lp = 0; lp < 2; lp += 1) {
          batchPromises.push(
            engine.request('/api/station/library', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'settings.save',
                settings: {
                  startTab: 'assets',
                  assetView: lp % 2 === 0 ? 'grid' : 'list',
                  confirmDeletion: true,
                  backupBeforeSwitch: true,
                },
              }),
              timeoutMs: 20_000,
            }).then((r) => {
              if (r.status !== 200) concurrentErrors += 1;
              concurrentLibPostLatencies.push(r.rttMs);
            }),
          );
        }

        await Promise.all(batchPromises);
        const ioAfterConc = await engine.readDiskIoSnapshot();
        const concDiskIo = diffDiskIo(ioBeforeConc, ioAfterConc);
        const stopRes = await engine.stop();
        engine = null;

        if (!isWarmup) {
          pooledWarmOpens.push(...warmOpenSamples);
          pooledSearches.push(...searchSamples);
          pooledConcurrentState.push(...concurrentStateLatencies);
          pooledConcurrentHealth.push(...concurrentHealthLatencies);
          pooledConcurrentLibGet.push(...concurrentLibGetLatencies);
          pooledConcurrentLibPost.push(...concurrentLibPostLatencies);

          keptRuns.push({
            run: iter - warmups + 1,
            seedStats: seeded.stats,
            missingVerifiedCount: loadedCatalog?.assets?.filter((a) => a.isMissing).length ?? null,
            coldOpenProcessCacheMs: Number(coldOpenMs.toFixed(3)),
            warmOpenMs: summarizeSamples(warmOpenSamples, { unit: 'ms' }),
            exploreAssetsSearchMs: summarizeSamples(searchSamples, { unit: 'ms' }),
            concurrent: {
              composition: '10 PATCH /state + 10 GET /health + 4 GET /library + 2 POST /library (26 solicitudes simultáneas)',
              errors: concurrentErrors,
              statePatchMs: summarizeSamples(concurrentStateLatencies, { unit: 'ms' }),
              healthGetMs: summarizeSamples(concurrentHealthLatencies, { unit: 'ms' }),
              libraryGetMs: summarizeSamples(concurrentLibGetLatencies, { unit: 'ms' }),
              libraryPostSyncWriteMs: summarizeSamples(concurrentLibPostLatencies, { unit: 'ms' }),
              instrumentedDiskIo: concDiskIo,
            },
            engineEventLoopDelayMs: stopRes.metrics?.eventLoopDelayMs ?? null,
            enginePeakRssMb: stopRes.metrics?.memoryPeakRssMb ?? null,
            enginePeakHeapMb: stopRes.metrics?.memoryPeakHeapMb ?? null,
          });
        }
      } finally {
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    byCatalogSize[String(size)] = {
      catalogSize: size,
      runsExecuted: keptRuns.length,
      cacheCaveat: 'coldOpenProcessCacheMs usa un proceso Graphics Engine nuevo (caché de proceso fría), sin vaciar la caché física de páginas del SO (drop_caches prohibido sin root).',
      aggregate: {
        coldOpenProcessCacheMs: summarizeSamples(keptRuns.map((r) => r.coldOpenProcessCacheMs), { unit: 'ms' }),
        pooledWarmOpenMs: summarizeSamples(pooledWarmOpens, { unit: 'ms' }),
        pooledExploreAssetsSearchMs: summarizeSamples(pooledSearches, { unit: 'ms' }),
        pooledConcurrentStatePatchMs: summarizeSamples(pooledConcurrentState, { unit: 'ms' }),
        pooledConcurrentHealthGetMs: summarizeSamples(pooledConcurrentHealth, { unit: 'ms' }),
        pooledConcurrentLibraryGetMs: summarizeSamples(pooledConcurrentLibGet, { unit: 'ms' }),
        pooledConcurrentLibraryPostMs: summarizeSamples(pooledConcurrentLibPost, { unit: 'ms' }),
        engineEventLoopP95Ms: summarizeSamples(keptRuns.map((r) => r.engineEventLoopDelayMs?.p95), { unit: 'ms' }),
        engineEventLoopMaxMs: summarizeSamples(keptRuns.map((r) => r.engineEventLoopDelayMs?.max), { unit: 'ms' }),
        enginePeakRssMb: summarizeSamples(keptRuns.map((r) => r.enginePeakRssMb), { unit: 'MB' }),
        totalConcurrentErrors: keptRuns.reduce((a, r) => a + r.concurrent.errors, 0),
      },
      runs: keptRuns,
    };
  }

  return {
    id: 'M4',
    scope: 'Graphics Engine real + libraryStore.ts + mediaStore.ts + libraryExplorer.ts (100, 1.000 y 2.000 recursos validados; 3 puntos no definen complejidad asintótica)',
    warmupsDiscarded: warmups,
    unavailableMetrics: {
      osColdDiskPageCache: 'N/D (drop_caches requiere root; solo se aísla caché fría de proceso reiniciando el motor)',
      thumbnailDomGpuDecodeMs: 'N/D (requiere cuadrícula de miniaturas en DOM/GPU)',
    },
    byCatalogSize,
  };
}

export async function runPerfBenchmarks({
  warmups = 2,
  runs = 5,
  m1Seconds = 60,
  m1Variant = 'both',
  scenarios = ['M1', 'M2', 'M3', 'M4'],
  seed = DEFAULT_SEED,
  buildRoot = null,
  electronResults = null,
} = {}) {
  const out = {};
  if (scenarios.includes('M1')) out.M1 = await runM1({ warmups, runs, phaseSeconds: m1Seconds, variant: m1Variant, seed, buildRoot, electronResults });
  if (scenarios.includes('M2')) out.M2 = await runM2({ warmups, runs, seed, buildRoot, electronResults });
  if (scenarios.includes('M3')) out.M3 = await runM3({ warmups, runs, seed, buildRoot, electronResults });
  if (scenarios.includes('M4')) out.M4 = await runM4({ warmups, runs, seed, buildRoot });
  return out;
}
