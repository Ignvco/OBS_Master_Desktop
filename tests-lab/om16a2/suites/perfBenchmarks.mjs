/**
 * OBS MASTER V10 — OM-16A.2 Reproducible M1–M4 Baseline Characterization Suite (Control 4.2.0).
 *
 * Protocol:
 * - Deterministic seed 160421
 * - 2 warm-ups discarded + N=5 independent runs per variant (configurable via options)
 * - Preserves per-run results alongside pooled sample summaries (reporting p95 only when n>=20, p99 when n>=100)
 * - Marks inaccessible UI/Electron/GPU metrics explicitly as "N/D" (never substitutes 0)
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  connectSseWatcher,
  createIsolatedRuntimeDir,
  createLoopbackProxy,
  REPO_ROOT,
  spawnIsolatedEngine,
} from '../lib/engineHarness.mjs';
import { startMockObsServer } from '../lib/mockObsServer.mjs';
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

async function connectLoopbackObsWs(port) {
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let reqCounter = 0;
    const pending = new Map();
    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('Mock OBS WS handshake timeout'));
    }, 5000);

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (msg.op === 0) {
          ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1 } }));
        } else if (msg.op === 2) {
          clearTimeout(timer);
          resolve({
            request(requestType, requestData = {}) {
              const requestId = `om16a2-${++reqCounter}`;
              return new Promise((resReq, rejReq) => {
                const t = setTimeout(() => {
                  pending.delete(requestId);
                  rejReq(new Error(`OBS WS RPC timeout: ${requestType}`));
                }, 3000);
                pending.set(requestId, { resReq, t });
                ws.send(JSON.stringify({ op: 6, d: { requestType, requestId, requestData } }));
              });
            },
            close() {
              try { ws.close(); } catch { /* ignore */ }
            },
          });
        } else if (msg.op === 7 && msg.d?.requestId) {
          const entry = pending.get(msg.d.requestId);
          if (entry) {
            clearTimeout(entry.t);
            pending.delete(msg.d.requestId);
            entry.resReq(msg.d.responseData);
          }
        }
      } catch { /* ignore */ }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error('Mock OBS WS error'));
    };
  });
}

/**
 * M1 — Graphics Engine + hostTelemetry.cjs + loopback health/SSE + optional Mock OBS WebSocket v5 baseline.
 * Supports variants: 'obs-connected' (2s visible cadence + GetStats WS), 'obs-disconnected' (4s hidden cadence), or 'both'.
 */
export async function runM1({ warmups = 2, runs = 5, phaseSeconds = 60, variant = 'both', seed = DEFAULT_SEED } = {}) {
  const variantsToRun = variant === 'both'
    ? [
        { key: 'obs_simulated_2s_cadence', withMockObs: true, pollEverySec: 2 },
        { key: 'obs_disconnected_4s_cadence', withMockObs: false, pollEverySec: 4 },
      ]
    : variant === 'obs-connected'
      ? [{ key: 'obs_simulated_2s_cadence', withMockObs: true, pollEverySec: 2 }]
      : [{ key: 'obs_disconnected_4s_cadence', withMockObs: false, pollEverySec: 4 }];

  const variantOutputs = {};

  for (const v of variantsToRun) {
    const totalIter = warmups + runs;
    const keptRuns = [];
    const pooledHealthRtts = [];
    const pooledHostMs = [];
    const pooledObsRpcMs = [];

    for (let iter = 0; iter < totalIter; iter += 1) {
      const isWarmup = iter < warmups;
      const dirs = createIsolatedRuntimeDir(`om16a2-m1-${v.key}-`);
      let engine = null;
      let proxy = null;
      let sse = null;
      let mockObs = null;
      let obsWs = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, metricsSampleMs: 1000 });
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
        hostCollector.collectSnapshot(true); // prime CPU delta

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

  return {
    id: 'M1',
    scope: 'Graphics Engine real + hostTelemetry.cjs síncrono + tráfico loopback + Mock OBS WS v5 (sin procesos Chromium/Electron/GPU)',
    warmupsDiscarded: warmups,
    phaseDurationSec: phaseSeconds,
    unavailableMetrics: {
      electronMainCpuAndRss: 'N/D (sin binario Electron 45.8.1)',
      chromiumRendererCpuAndRss: 'N/D (sin binario Electron 45.8.1)',
      chromiumGpuUtilityCpuAndRss: 'N/D (sin binario Electron 45.8.1)',
      trayHiddenWindowMetrics: 'N/D (requiere Electron + bandeja gráfica)',
      realObsStudioTraffic: 'N/D (OBS Studio real excluido del laboratorio)',
    },
    variants: variantOutputs,
  };
}

/**
 * M2 — Lower Third standard (debounced 350 ms) vs custom gfx-* (un-debounced per event):
 * 40 keystrokes @ 10 Hz, 60 drag steps @ 16 ms, 10 undo/redo cycles, pause, zero SSE/OBS write check.
 */
export async function runM2({ warmups = 2, runs = 5, seed = DEFAULT_SEED } = {}) {
  const { SharedStation } = await import('../../../src/services/sharedStation.ts');
  const { createHistory, pushHistory, stepHistory } = await import('../../../src/utils/editorHistory.ts');

  const runVariant = async (variant) => {
    const totalIter = warmups + runs;
    const keptRuns = [];
    const pooledPatchRtts = [];
    const pooledHistoryPushMs = [];

    for (let iter = 0; iter < totalIter; iter += 1) {
      const isWarmup = iter < warmups;
      const dirs = createIsolatedRuntimeDir(`om16a2-m2-${variant}-`);
      let engine = null;
      let proxy = null;
      let sse = null;
      let mockObs = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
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

        // 1. 40 keystrokes @ 10 Hz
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

        // 2. 60 drag steps @ 16 ms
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

        // 3. 10 undo/redo cycles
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
        const sseDuringEdit = sse.updatesSince(sseMark);
        const obsWritesDuringEdit = mockObs.getWriteRpcsSince(obsMark).length;

        // Positive control: intentional publication emits 1 SSE update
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
            totalElapsedMs,
            httpPatchRequests: reqs.length,
            totalRequestBytes: reqs.reduce((a, r) => a + r.reqBytes, 0),
            diskWritesDelta: revAfter - revBefore,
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
      runsExecuted: keptRuns.length,
      aggregate: {
        httpPatchRequests: summarizeSamples(keptRuns.map((r) => r.httpPatchRequests), { unit: 'count', decimals: 1 }),
        diskWritesDelta: summarizeSamples(keptRuns.map((r) => r.diskWritesDelta), { unit: 'count', decimals: 1 }),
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

  return {
    id: 'M2',
    scope: 'SharedStation real + editorHistory real + proxy loopback + Graphics Engine real + SSE real + Mock OBS WS (tiempo hasta pintura rAF requiere Electron UI)',
    warmupsDiscarded: warmups,
    unavailableMetrics: {
      inputToNextRafMs: 'N/D (sin navegador/Electron; un callback rAF aproximaría siguiente cuadro, no presentación física)',
      headlineFitCloneDomMs: 'N/D (requiere DOM en Electron UI)',
      obsRealWrites: 'N/D (OBS Studio real excluido; 0 emisiones SSE y 0 escrituras en OBS simulado verificados con control positivo)',
    },
    variants: {
      standardLowerThird: await runVariant('standard'),
      customLowerThird: await runVariant('custom'),
    },
  };
}

/**
 * M3 — 5, 15, and 30 mixed layers across 20 cycles of overlay lifecycle + SSE connect/disconnect
 * + structural parity between editor layer model and overlay slice evaluation.
 */
export async function runM3({ warmups = 2, runs = 5, seed = DEFAULT_SEED } = {}) {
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
      const dirs = createIsolatedRuntimeDir(`om16a2-m3-${layerCount}-`);
      let engine = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, metricsSampleMs: 200 });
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
        let parityFailures = 0;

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
                parityFailures += 1;
              }
            }
            const pEditor = templateLayerProps(editorComp, 'headline', null);
            const pOverlay = templateLayerProps(overlayComp, 'headline', null);
            if (JSON.stringify(pEditor.style) !== JSON.stringify(pOverlay.style)) {
              parityFailures += 1;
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
            driverHeapCycle2Mb: heapCycle2Mb,
            driverHeapCycle20Mb: heapCycle20Mb,
            driverHeapDeltaMb: Number((heapCycle20Mb - heapCycle2Mb).toFixed(3)),
            driverRssCycle2Mb: rssCycle2Mb,
            driverRssCycle20Mb: rssCycle20Mb,
            engineEndSseClients: endHealth.sseClients,
            enginePeakRssMb: stopRes.metrics?.memoryPeakRssMb ?? null,
            engineEventLoopP95Ms: stopRes.metrics?.eventLoopDelayMs?.p95 ?? null,
            structuralParityFailures: parityFailures,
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
        totalParityFailures: keptRuns.reduce((a, r) => a + r.structuralParityFailures, 0),
      },
      runs: keptRuns,
    };
  }

  return {
    id: 'M3',
    scope: 'Graphics Engine real + SSE 20 ciclos + AnimationLifecycleController + paridad estructural layerStack/graphicLayers (DOM/React/ResizeObserver/GPU requieren Electron UI)',
    gcAvailable: typeof globalThis.gc === 'function',
    warmupsDiscarded: warmups,
    unavailableMetrics: {
      chromiumDomHeapRetentionMb: 'N/D (sin binario Electron 45.8.1)',
      resizeAndMutationObserverCounts: 'N/D (requiere montaje React en Electron UI)',
      obsCefVisualParity: 'N/D (OBS Studio real excluido)',
    },
    byLayerCount,
  };
}

/**
 * M4 — 100, 1.000, and 2.000 synthetic validated resources.
 */
export async function runM4({ warmups = 2, runs = 5, seed = DEFAULT_SEED } = {}) {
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
      const dirs = createIsolatedRuntimeDir(`om16a2-m4-${size}-`);
      let engine = null;
      try {
        const seeded = await seedSyntheticLibraryCatalog(dirs.dataDir, size, seed + iter);
        const stationSeed = await buildSyntheticStation(seed + 4000 + iter, { customCount: 2 });

        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, metricsSampleMs: 200 });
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
              errors: concurrentErrors,
              statePatchMs: summarizeSamples(concurrentStateLatencies, { unit: 'ms' }),
              healthGetMs: summarizeSamples(concurrentHealthLatencies, { unit: 'ms' }),
              libraryGetMs: summarizeSamples(concurrentLibGetLatencies, { unit: 'ms' }),
              libraryPostSyncWriteMs: summarizeSamples(concurrentLibPostLatencies, { unit: 'ms' }),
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
      coldDefinitionNote: 'Apertura fría = proceso Graphics Engine recién arrancado (caché de libraryStore y mediaStatCache vacías); la caché física del kernel (page cache) no se purga sin privilegios root.',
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
    scope: 'Graphics Engine real + libraryStore.ts + mediaStore.ts + libraryExplorer.ts (100, 1.000 y 2.000 recursos validados; renderizado de miniaturas en DOM/GPU requiere Electron UI)',
    warmupsDiscarded: warmups,
    unavailableMetrics: {
      rendererThumbnailDecodeAndDomMemoryMb: 'N/D (sin binario Electron 45.8.1)',
      osColdDiskCachePurge: 'N/D (requiere privilegios root; prohibido alterar el sistema)',
    },
    byCatalogSize,
  };
}

export async function runPerfBenchmarks(options = {}) {
  const warmups = options.warmups ?? 2;
  const runs = options.runs ?? 5;
  const m1Seconds = options.m1Seconds ?? 60;
  const m1Variant = options.m1Variant ?? 'both';
  const seed = options.seed ?? DEFAULT_SEED;
  const selected = new Set(options.scenarios ?? ['M1', 'M2', 'M3', 'M4']);

  const out = {};
  if (selected.has('M1')) out.M1 = await runM1({ warmups, runs, phaseSeconds: m1Seconds, variant: m1Variant, seed });
  if (selected.has('M2')) out.M2 = await runM2({ warmups, runs, seed });
  if (selected.has('M3')) out.M3 = await runM3({ warmups, runs, seed });
  if (selected.has('M4')) out.M4 = await runM4({ warmups, runs, seed });
  return out;
}
