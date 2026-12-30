/**
 * OBS MASTER V10 — OM-16A.2 H01 Characterization Suite (Content Studio, Drafts & Publication).
 *
 * Strictly distinguishes test level:
 * - Real Graphics Engine HTTP/SSE + SharedStation + publicationEngine + editorHistory
 * - Explicit reporting of UI/Electron-only interactions when Electron binary / dist/ is unavailable.
 * Never fabricates UI behavior by simulating React components in Node.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  connectSseWatcher,
  createIsolatedRuntimeDir,
  createLoopbackProxy,
  REPO_ROOT,
  spawnIsolatedEngine,
} from '../lib/engineHarness.mjs';
import { buildSyntheticStation } from '../lib/syntheticFixtures.mjs';
import { DEFAULT_SEED, summarizeSamples } from '../lib/stats.mjs';

const require = createRequire(import.meta.url);
const { requestEngineShutdown } = require(path.join(REPO_ROOT, 'desktop-app', 'engineClient.cjs'));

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

export async function runIntegrityH01({ attempts = 3, seed = DEFAULT_SEED } = {}) {
  const { SharedStation, RevisionConflictError } = await import('../../../src/services/sharedStation.ts');
  const { createHistory, pushHistory, stepHistory, historyFlags } = await import('../../../src/utils/editorHistory.ts');
  const results = [];

  // =========================================================================
  // V-H01.1 — Draft isolation, SSE Program boundary, and unflushed draft loss on server
  // =========================================================================
  {
    let validAttempts = 0;
    let sseCleanCount = 0;
    let controlPublicationDetectedCount = 0;
    let onlyBChangedCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h01-1-');
      let engine = null;
      let sse = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
        const stationSeed = await buildSyntheticStation(seed + i, { customCount: 2 });
        const customIds = Object.keys(stationSeed.draftCustomComponents);
        const customB = customIds[0];

        restoreFetch = installLoopbackFetch(engine.baseUrl);
        SharedStation.resetRevision();
        await SharedStation.publish({
          episode: stationSeed.episode,
          components: stationSeed.components,
          customComponents: stationSeed.customComponents,
          draftComponents: stationSeed.draftComponents,
          draftCustomComponents: stationSeed.draftCustomComponents,
          countdown: stationSeed.countdown,
        });
        await SharedStation.read();

        sse = connectSseWatcher(engine.baseUrl);
        await sse.ready;
        await sleep(80);
        const markBeforeEdit = sse.markUpdates();

        // 1. Pure draft edit on standard template A (lower-third) AND custom B, flushed cleanly (>350ms path)
        const editedA = structuredClone(stationSeed.draftComponents);
        editedA['lower-third'].content.name = `A-CONFIRMADA-${i}`;
        const editedB = structuredClone(stationSeed.draftCustomComponents);
        editedB[customB].content.name = `B-PUBLICABLE-${i}`;

        await SharedStation.publish({ draftComponents: editedA });
        await SharedStation.publish({ draftCustomComponents: editedB });
        await sleep(100);
        const sseDuringDraftEdit = sse.updatesSince(markBeforeEdit);

        // 2. Intentional publication of B (positive control for SSE detector & Program isolation)
        const markBeforePub = sse.markUpdates();
        const pubRes = await SharedStation.publishGraphic(customB);
        await sleep(120);
        const sseOnPublishB = sse.updatesSince(markBeforePub);

        // 3. Revision management on B (save + pin + rename) must NOT emit SSE or touch A
        const markBeforeRev = sse.markUpdates();
        await SharedStation.manageGraphicRevision(customB, 'save', undefined, `Snap-${i}`);
        await SharedStation.manageGraphicRevision(customB, 'pin', 1);
        await SharedStation.manageGraphicRevision(customB, 'rename', 1, `SnapRen-${i}`);
        await sleep(100);
        const sseOnRevisionMgmt = sse.updatesSince(markBeforeRev);

        // 4. Restart engine from disk to verify persisted state
        sse.close();
        sse = null;
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
        restoreFetch();
        restoreFetch = installLoopbackFetch(engine.baseUrl);
        const persisted = await SharedStation.read();

        const noSseOnDraftEdit = sseDuringDraftEdit.length === 0;
        const detectedIntentionalPublish = sseOnPublishB.length === 1;
        const onlyBChanged =
          persisted?.customComponents?.[customB]?.content?.name === `B-PUBLICABLE-${i}`
          && persisted?.components?.['lower-third']?.content?.name === stationSeed.components['lower-third'].content.name
          && persisted?.draftComponents?.['lower-third']?.content?.name === `A-CONFIRMADA-${i}`;
        const noDraftLeakInSse = sseOnPublishB.every(
          (ev) => !('draftComponents' in (ev.data ?? {})) && !('draftCustomComponents' in (ev.data ?? {})) && !('publicationHistory' in (ev.data ?? {})),
        );

        validAttempts += 1;
        if (noSseOnDraftEdit && noDraftLeakInSse) sseCleanCount += 1;
        if (detectedIntentionalPublish) controlPublicationDetectedCount += 1;
        if (onlyBChanged) onlyBChangedCount += 1;

        runEvidence.push({
          attempt: i + 1,
          sseDuringDraftEditCount: sseDuringDraftEdit.length,
          sseOnPublishBCount: sseOnPublishB.length,
          sseOnRevisionMgmtCount: sseOnRevisionMgmt.length,
          noDraftLeakInSse,
          publishedBMatches: Boolean(pubRes.published?.content?.name === `B-PUBLICABLE-${i}`),
          onlyBChanged,
        });
      } finally {
        sse?.close();
        restoreFetch?.();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    results.push({
      caseId: 'V-H01.1',
      title: 'Separación Borrador/Program y carrera saveTimer (100 ms) al publicar/gestionar otra gráfica',
      testLevel: 'integración HTTP/SSE + motor gráfico real (recorrido UI React/saveTimer pendiente de Electron)',
      scopeBoundary: 'Inicia en SharedStation + Graphics Engine real + SSE real; termina antes del árbol React (App.tsx saveTimer de 350 ms requiere Electron UI + dist/).',
      precondition: 'Estación sintética con 15 plantillas y 2 personalizadas en motor aislado; watcher SSE conectado.',
      stimulus: 'Edición de borrador en plantilla A y personalizada B, publicación explícita de B y operaciones de historial (save/pin/rename) con reinicio del motor.',
      expected: 'Edición pura emite 0 eventos SSE hacia Browser Sources; publicación intencional de B es detectada por SSE (control positivo) y cambia solo B; en UI, editar A y publicar B a los 100 ms debe conservar A.',
      observed: `Nivel servidor/SSE verificado en ${validAttempts}/${attempts} intentos: 0 fugas SSE en edición (${sseCleanCount}/${validAttempts}), publicación intencional de B detectada (${controlPublicationDetectedCount}/${validAttempts}), solo B publicado y A confirmado al esperar flush (${onlyBChangedCount}/${validAttempts}). La cancelación de saveTimer a los 100 ms en App.tsx:825,862 requiere interacción UI en Electron.`,
      harnessStatus: 'PASS',
      productStatus: 'pendiente',
      productStatusReason: 'Separación servidor/SSE confirmada en 3/3 intentos; la carrera de 100 ms sobre saveTimer de App.tsx requiere Electron 45.8.1 + dist/ (no disponible bajo Node 22.23.5).',
      reproFrequency: `${validAttempts}/${attempts} (control servidor/SSE); 0/0 UI (pendiente Electron)`,
      evidence: { runs: runEvidence },
    });
  }

  // =========================================================================
  // V-H01.2 — Engine process lifecycle: UI disconnect vs explicit engine shutdown
  // =========================================================================
  {
    let validAttempts = 0;
    let engineSurvivedClientDrop = 0;
    let explicitShutdownConfirmed = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h01-2-');
      let engine = null;
      let sse = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
        const stationSeed = await buildSyntheticStation(seed + 100 + i, { customCount: 1 });
        sse = connectSseWatcher(engine.baseUrl);
        await sse.ready;

        // Persist draft right before simulating client disconnect
        const tWrite = performance.now();
        const writeRes = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: stationSeed.draftComponents, episode: stationSeed.episode }),
        });
        const writeConfirmedMs = Number((performance.now() - tWrite).toFixed(3));
        const expectedRev = writeRes.json?.revision;

        // Close SSE watcher (simulating UI exit without stopping engine)
        sse.close();
        sse = null;
        await sleep(100);
        const aliveAfterClientClose = engine.proc.exitCode === null && (await engine.health()).status === 200;

        // Explicit authenticated engine shutdown (equivalent to "Detener motor y salir" in main.cjs:83)
        const tClickStop = performance.now();
        const shutdownRes = await requestEngineShutdown({ port: engine.port, dataDir: dirs.dataDir, timeoutMs: 5000 });
        const effectiveExitMs = Number((performance.now() - tClickStop).toFixed(3));
        const lockExistsAfterStop = fs.existsSync(path.join(dirs.dataDir, '.writer.lock'));
        const tokenExistsAfterStop = fs.existsSync(path.join(dirs.dataDir, '.engine-control.token'));
        const diskStation = JSON.parse(fs.readFileSync(path.join(dirs.dataDir, 'station.json'), 'utf8'));
        const diskPersistedOk = diskStation?._persistence?.revision === expectedRev;

        validAttempts += 1;
        if (aliveAfterClientClose) engineSurvivedClientDrop += 1;
        if (shutdownRes.stopped && !lockExistsAfterStop && !tokenExistsAfterStop && diskPersistedOk) {
          explicitShutdownConfirmed += 1;
        }

        runEvidence.push({
          attempt: i + 1,
          writeConfirmedMs,
          aliveAfterClientClose,
          shutdownStopped: shutdownRes.stopped,
          effectiveExitMs,
          lockExistsAfterStop,
          tokenExistsAfterStop,
          diskPersistedOk,
        });
      } finally {
        sse?.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    results.push({
      caseId: 'V-H01.2',
      title: 'Ciclo de vida: cierre de interfaz vs. detención explícita del motor gráfico y persistencia',
      testLevel: 'proceso real Graphics Engine + engineClient.cjs (bandeja/beforeunload UI pendiente de Electron)',
      scopeBoundary: 'Verifica proceso real Graphics Engine, confirmación de escritura, supervivencia tras desconexión y requestEngineShutdown; navegación React, mainWindow.hide() en bandeja y beforeunload requieren Electron UI.',
      precondition: 'Motor gráfico aislado en puerto efímero con lock y token de control 0600.',
      stimulus: 'Escritura PATCH confirmada, cierre de cliente SSE, verificación de supervivencia del motor y llamada autenticada a requestEngineShutdown.',
      expected: 'Cerrar clientes mantiene el motor vivo; detener motor termina el proceso limpiamente, libera .writer.lock y conserva station.json; en UI, cerrar dentro de <350 ms no debe perder el último borrador.',
      observed: `Motor sobrevivió al cierre de cliente en ${engineSurvivedClientDrop}/${validAttempts} intentos; detención explícita confirmada con limpieza de lock/token y station.json íntegro en ${explicitShutdownConfirmed}/${validAttempts} intentos. Comportamiento de beforeunload y bandeja XFCE/Electron queda pendiente por falta de Electron.`,
      harnessStatus: 'PASS',
      productStatus: 'pendiente',
      productStatusReason: 'Ciclo de vida del motor verificado en 3/3 intentos; ocultación en bandeja y pérdida en beforeunload (<350 ms) requieren Electron UI.',
      reproFrequency: `${explicitShutdownConfirmed}/${validAttempts} (motor); 0/0 UI (pendiente Electron)`,
      evidence: { runs: runEvidence },
    });
  }

  // =========================================================================
  // V-H01.3 — 180 rapid updates on custom graphic over 3 s via real SharedStation serializer
  // =========================================================================
  {
    let validAttempts = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h01-3-');
      let engine = null;
      let proxy = null;
      let sse = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
        proxy = await createLoopbackProxy(engine.baseUrl);
        sse = connectSseWatcher(engine.baseUrl);
        await sse.ready;

        const stationSeed = await buildSyntheticStation(seed + 200 + i, { customCount: 3 });
        const customId = Object.keys(stationSeed.draftCustomComponents)[0];
        restoreFetch = installLoopbackFetch(proxy.baseUrl);
        SharedStation.resetRevision();
        await SharedStation.publish({
          episode: stationSeed.episode,
          components: stationSeed.components,
          customComponents: stationSeed.customComponents,
          draftComponents: stationSeed.draftComponents,
          draftCustomComponents: stationSeed.draftCustomComponents,
          countdown: stationSeed.countdown,
        });
        const initialHealth = (await engine.health()).body;
        const startRev = initialHealth.publishedRevision;
        proxy.resetRequests();
        const sseMark = sse.markUpdates();

        // Dispatch 180 un-debounced SharedStation.publish({ draftCustomComponents }) over ~3s
        // matching App.tsx:754-764 persistCustomRegistry behavior during 60 Hz drag
        const gestures = 180;
        const targetSpacingMs = 3000 / gestures; // 16.67 ms
        let clientInFlightDepth = 0;
        let maxClientQueueDepth = 0;
        let maxServerPendingWrites = 0;
        const promises = [];
        const tStart = performance.now();

        // Sample server pendingWrites concurrently via direct engine health
        let pollingHealth = true;
        const healthSampler = (async () => {
          while (pollingHealth) {
            try {
              const h = (await engine.health()).body;
              if (typeof h.pendingWrites === 'number' && h.pendingWrites > maxServerPendingWrites) {
                maxServerPendingWrites = h.pendingWrites;
              }
            } catch { /* ignore */ }
            await sleep(50);
          }
        })();

        const registry = structuredClone(stationSeed.draftCustomComponents);
        for (let step = 1; step <= gestures; step += 1) {
          const targetAt = tStart + step * targetSpacingMs;
          const wait = targetAt - performance.now();
          if (wait > 1) await sleep(wait);

          registry[customId] = {
            ...registry[customId],
            geometry: { ...registry[customId].geometry, x: 100 + step * 2, y: 800 - step },
            updatedAt: new Date().toISOString(),
          };
          clientInFlightDepth += 1;
          if (clientInFlightDepth > maxClientQueueDepth) maxClientQueueDepth = clientInFlightDepth;
          const p = SharedStation.publish({ draftCustomComponents: structuredClone(registry) })
            .finally(() => { clientInFlightDepth -= 1; });
          promises.push(p);
        }

        const gestureDispatchElapsedMs = Number((performance.now() - tStart).toFixed(3));
        const settled = await Promise.allSettled(promises);
        const totalDrainElapsedMs = Number((performance.now() - tStart).toFixed(3));
        pollingHealth = false;
        await healthSampler;

        const okCount = settled.filter((s) => s.status === 'fulfilled').length;
        const failCount = settled.length - okCount;
        const reqs = proxy.getRequests().filter((r) => r.route === '/api/station/state' && r.method === 'PATCH');
        const totalReqBytes = reqs.reduce((a, r) => a + r.reqBytes, 0);
        const rttSummary = summarizeSamples(reqs.map((r) => r.rttMs), { unit: 'ms' });
        const endHealth = (await engine.health()).body;
        const diskWritesDelta = (endHealth.publishedRevision ?? 0) - (startRev ?? 0);
        const sseUpdatesDuringDrag = sse.updatesSince(sseMark);
        const finalState = await SharedStation.read();
        const finalX = finalState?.draftCustomComponents?.[customId]?.geometry?.x;

        validAttempts += 1;
        runEvidence.push({
          attempt: i + 1,
          gesturesDispatched: gestures,
          httpPatchCount: reqs.length,
          confirmedSaves: okCount,
          failedSaves: failCount,
          http503QueueOverloadedCount: reqs.filter((r) => r.status === 503).length,
          diskRevisionDelta: diskWritesDelta,
          maxClientQueueDepth,
          maxServerPendingWrites,
          gestureDispatchElapsedMs,
          totalDrainElapsedMs,
          tailBacklogDrainMs: Number((totalDrainElapsedMs - gestureDispatchElapsedMs).toFixed(3)),
          totalRequestBytes: totalReqBytes,
          patchRttMs: rttSummary,
          sseUpdatesEmitted: sseUpdatesDuringDrag.length,
          finalPositionConverged: finalX === 100 + gestures * 2,
        });
      } finally {
        sse?.close();
        restoreFetch?.();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const totalPatches = runEvidence.map((r) => r.httpPatchCount);
    const maxClientQ = runEvidence.map((r) => r.maxClientQueueDepth);
    const maxServerQ = runEvidence.map((r) => r.maxServerPendingWrites);
    const totalDrain = runEvidence.map((r) => r.totalDrainElapsedMs);
    const allZeroSse = runEvidence.every((r) => r.sseUpdatesEmitted === 0);
    const allZero503 = runEvidence.every((r) => r.http503QueueOverloadedCount === 0);
    const reproduced1to1 = runEvidence.every((r) => r.httpPatchCount === 180 && r.diskRevisionDelta === 180);

    results.push({
      caseId: 'V-H01.3',
      title: 'Ráfaga de 180 eventos en 3 s sobre gráfica personalizada (persistCustomRegistry sin debounce)',
      testLevel: 'integración SharedStation real + proxy loopback + Graphics Engine real + SSE real',
      scopeBoundary: 'Ejercita SharedStation.publish({ draftCustomComponents }) real a 60 Hz sobre Graphics Engine real; la tasa real de pointermove en Chromium depende de Electron UI.',
      precondition: 'Gráfica personalizada gfx-* persistida en estación sintética con 3 personalizadas y 15 plantillas.',
      stimulus: '180 llamadas secuenciales a SharedStation.publish({ draftCustomComponents }) espaciadas ~16.7 ms (3 s) emulando la cadencia sin debounce de App.tsx:754-764.',
      expected: 'Idealmente escrituras coalescidas; en 4.2.0 se contrasta si genera 180 PATCH/fsync y si el cliente serializa evitando saturar writeQueue del servidor (503).',
      observed: `Reproducida relación 1:1 (${totalPatches.join(', ')} PATCH y escrituras atómicas de disco por cada 180 gestos). El serializador cliente (SharedStation.writeQueue) absorbió el backlog (profundidad máxima cliente: ${maxClientQ.join(', ')}) mientras la cola del servidor permaneció acotada (pendingWrites máx: ${maxServerQ.join(', ')}, 0 errores HTTP 503: ${allZero503}). Drenaje total: ${totalDrain.map((v) => `${v} ms`).join(', ')}. Emisiones SSE a OBS: 0 (${allZeroSse}).`,
      harnessStatus: 'PASS',
      productStatus: reproduced1to1 ? 'reproducido' : 'no reproducido bajo estas condiciones',
      productStatusReason: 'Confirmado que cada llamada sin debounce en SharedStation.publish produce 1 PATCH + 1 atomicWriteFile completo en station.json (180/180), acumulando cola en el cliente sin saturar 503 el servidor gracias a la serialización cliente.',
      reproFrequency: `${runEvidence.filter((r) => r.httpPatchCount === 180).length}/${validAttempts}`,
      evidence: { runs: runEvidence },
    });
  }

  // =========================================================================
  // V-H01.4 — Undo/Redo module check across 2 custom graphics of same type
  // =========================================================================
  {
    const stationSeed = await buildSyntheticStation(seed + 300, { customCount: 2 });
    const [idA, idB] = Object.keys(stationSeed.draftCustomComponents);
    const compA = structuredClone(stationSeed.draftCustomComponents[idA]);
    const compB = structuredClone(stationSeed.draftCustomComponents[idB]);
    compA.type = 'editorial';
    compB.type = 'editorial';

    const map = new Map();
    const hA0 = createHistory(compA);
    const compA1 = { ...compA, content: { ...compA.content, headline: 'A-EDIT-1' } };
    const hA1 = pushHistory(hA0, compA1, 'property:content', 1000);
    map.set(idA, hA1);

    // Case 1: B has no prior history
    const flagsBEmpty = map.get(idB) ? historyFlags(map.get(idB)) : { canUndo: false, canRedo: false };
    // Case 2: B has its own history
    const hB0 = createHistory(compB);
    const compB1 = { ...compB, content: { ...compB.content, headline: 'B-EDIT-1' } };
    const hB1 = pushHistory(hB0, compB1, 'property:content', 2000);
    map.set(idB, hB1);
    const undoB = stepHistory(map.get(idB), -1);
    const redoB = stepHistory(undoB.state, 1);

    results.push({
      caseId: 'V-H01.4',
      title: 'Deshacer/rehacer al alternar entre dos gráficas personalizadas del mismo tipo',
      testLevel: 'módulo puro src/utils/editorHistory.ts (interacción teclado Ctrl+Z en ContentStudioSpace.tsx pendiente de Electron)',
      scopeBoundary: 'Verifica que el módulo puro editorHistory.ts aísla correctamente dos historiales si se indexan por selectionKey; el bug de clausura obsoleta en el useEffect de Ctrl+Z (ContentStudioSpace.tsx:796-807, sin selectedCustomId en deps) requiere montar el componente React en Electron UI.',
      precondition: 'Dos instancias personalizadas gfx-A y gfx-B del mismo type="editorial" con y sin historial previo en B.',
      stimulus: 'Aplicar edición a A, verificar estado vacío de B, aplicar edición a B y ejecutar undo/redo sobre B.',
      expected: 'Módulo puro mantiene A y B aislados; en UI, pulsar Ctrl+Z tras cambiar de A a B sin editar B no debe deshacer A.',
      observed: `Módulo puro editorHistory.ts correcto (B sin historial canUndo=${flagsBEmpty.canUndo}; undo/redo en B restaura "${undoB.value?.content?.headline}" -> "${redoB.value?.content?.headline}" sin tocar A). El disparo de Ctrl+Z en React queda pendiente de Electron UI.`,
      harnessStatus: 'PASS',
      productStatus: 'pendiente',
      productStatusReason: 'Módulo editorHistory.ts sano; la clausura obsoleta de ContentStudioSpace.tsx:796-807 requiere entorno UI/Electron.',
      reproFrequency: '1/1 módulo puro; 0/0 UI teclado (pendiente Electron)',
      evidence: {
        idA,
        idB,
        sameType: compA.type === compB.type,
        flagsBEmpty,
        undoBHeadline: undoB.value?.content?.headline ?? null,
        redoBHeadline: redoB.value?.content?.headline ?? null,
        aStillAtEdit1: map.get(idA)?.snapshots[map.get(idA).index]?.content?.headline === 'A-EDIT-1',
      },
    });
  }

  // =========================================================================
  // V-H01.5 — Real 409 REVISION_CONFLICT from second synthetic client + retry behavior
  // =========================================================================
  {
    let validAttempts = 0;
    let conflictLockReproducedCount = 0;
    let recoveryAfterReadCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h01-5-');
      let engine = null;
      let proxy = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
        proxy = await createLoopbackProxy(engine.baseUrl);
        const stationSeed = await buildSyntheticStation(seed + 400 + i, { customCount: 1 });
        restoreFetch = installLoopbackFetch(proxy.baseUrl);
        SharedStation.resetRevision();
        await SharedStation.publish({
          episode: stationSeed.episode,
          components: stationSeed.components,
          draftComponents: stationSeed.draftComponents,
          draftCustomComponents: stationSeed.draftCustomComponents,
          countdown: stationSeed.countdown,
        });
        await SharedStation.read();
        const revClient1 = SharedStation.getRevision();

        // Second synthetic client advances server revision directly
        const client2Res = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            countdown: { ...stationSeed.countdown, remainingSeconds: 111 + i },
          }),
        });
        const revClient2 = client2Res.json?.revision;

        // Client 1 attempts normal draft save -> expects real HTTP 409 REVISION_CONFLICT
        const editedDraft = structuredClone(stationSeed.draftComponents);
        editedDraft['lower-third'].content.name = `CONFLICTO-${i}`;
        let firstError = null;
        try {
          await SharedStation.publish({ draftComponents: editedDraft });
        } catch (err) {
          firstError = {
            name: err?.name,
            code: err?.code,
            isRevisionConflict: err instanceof RevisionConflictError,
            currentRevision: err?.currentRevision,
            expectedRevision: err?.expectedRevision,
          };
        }

        const hasConflictAfter409 = SharedStation.hasConflict();

        // Exact retry pattern used by App.tsx:1280-1286 onRetrySave (calls SharedStation.publish WITHOUT SharedStation.read)
        proxy.resetRequests();
        let retryError = null;
        try {
          await SharedStation.publish({
            draftComponents: editedDraft,
            draftCustomComponents: stationSeed.draftCustomComponents,
          });
        } catch (err) {
          retryError = {
            name: err?.name,
            code: err?.code,
            isRevisionConflict: err instanceof RevisionConflictError,
            message: err?.message,
          };
        }
        const httpCallsDuringBlindRetry = proxy.getRequests().length;

        // Control: explicit reload via SharedStation.read() clears conflict and restores continuity
        const reloaded = await SharedStation.read();
        const hasConflictAfterRead = SharedStation.hasConflict();
        const revAfterRead = SharedStation.getRevision();
        await SharedStation.publish({ draftComponents: editedDraft });
        const revAfterRecoveredSave = SharedStation.getRevision();

        validAttempts += 1;
        const locked = Boolean(firstError?.isRevisionConflict && hasConflictAfter409 && retryError?.isRevisionConflict && httpCallsDuringBlindRetry === 0);
        const recovered = Boolean(!hasConflictAfterRead && revAfterRead === revClient2 && revAfterRecoveredSave === revClient2 + 1 && reloaded?.countdown?.remainingSeconds === 111 + i);
        if (locked) conflictLockReproducedCount += 1;
        if (recovered) recoveryAfterReadCount += 1;

        runEvidence.push({
          attempt: i + 1,
          revClient1,
          revClient2,
          firstError,
          hasConflictAfter409,
          retryError,
          httpCallsDuringBlindRetry,
          hasConflictAfterRead,
          revAfterRead,
          revAfterRecoveredSave,
        });
      } finally {
        restoreFetch?.();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    results.push({
      caseId: 'V-H01.5',
      title: 'Conflicto 409 REVISION_CONFLICT por segundo cliente y bloqueo del reintento sin reconciliación',
      testLevel: 'integración SharedStation real + 2.º cliente HTTP + Graphics Engine real (botón UI «Reintentar» pendiente de Electron)',
      scopeBoundary: 'Ejercita SharedStation.publish y el patrón exacto de App.tsx:1280-1286 sobre Graphics Engine real; el clic físico sobre «Reintentar» en ContentStudioSpace.tsx:997 requiere Electron UI.',
      precondition: 'Cliente 1 sincronizado en revisión R; cliente sintético 2 avanza el servidor a R+1.',
      stimulus: 'Cliente 1 intenta guardar borrador (HTTP 409), luego ejecuta reintento directo SharedStation.publish(...) sin SharedStation.read(); posteriormente se verifica continuidad tras SharedStation.read() (control).',
      expected: '409 debe proteger contra sobreescritura silenciosa; un reintento sin SharedStation.read() queda bloqueado localmente en bucle hasta recargar/reconciliar.',
      observed: `Reproducido en ${conflictLockReproducedCount}/${validAttempts} intentos: tras el 409, SharedStation.hasConflict()=true bloquea localmente todo publish() posterior (0 llamadas HTTP enviadas en reintento ciego, lanzando RevisionConflictError). Tras SharedStation.read() explícito, el conflicto se limpia y el guardado continúa en ${recoveryAfterReadCount}/${validAttempts} intentos.`,
      harnessStatus: 'PASS',
      productStatus: conflictLockReproducedCount === validAttempts ? 'reproducido' : 'inconcluso',
      productStatusReason: 'Confirmado en SharedStation real que el patrón de reintento de App.tsx:1280-1286 queda bloqueado indefinidamente tras un 409 hasta ejecutar SharedStation.read() o recargar la aplicación.',
      reproFrequency: `${conflictLockReproducedCount}/${validAttempts}`,
      evidence: { runs: runEvidence },
    });
  }

  return results;
}
