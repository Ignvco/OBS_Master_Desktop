/**
 * OBS MASTER V10 — OM-16A.3 Hardened H01 Suite (Content Studio, Drafts, Lifecycle & Conflicts).
 *
 * Dual-purpose design:
 * - Preserves full characterization reporting (repro frequency, granular metrics)
 * - Evaluates strict expected product properties (`assertions` + `strictRegression`)
 * - Integrates real Electron UI results when `electronResults` is provided, and marks
 *   UI assertions explicitly as PENDING (never PASS) when Electron UI did not execute.
 * - Uses direct physical disk I/O & fsync instrumentation (`engineMetricsPreload.mjs`),
 *   NEVER treating `publishedRevision` as a direct disk-write counter.
 */
import fs from 'node:fs';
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
import { buildSyntheticStation } from '../lib/syntheticFixtures.mjs';
import { DEFAULT_SEED, summarizeSamples } from '../lib/stats.mjs';
import {
  buildCaseRecord,
  EXECUTION_STATUS,
  HARNESS_STATUS,
  makeAssertion,
  PRODUCT_RESULT,
} from '../lib/statusModel.mjs';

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

export async function runIntegrityH01({ attempts = 3, seed = DEFAULT_SEED, buildRoot = null, electronResults = null } = {}) {
  const { SharedStation, RevisionConflictError } = await import('../../../src/services/sharedStation.ts');
  const { createHistory, pushHistory, stepHistory, historyFlags } = await import('../../../src/utils/editorHistory.ts');
  const results = [];
  const uiCases = electronResults?.cases ?? null;

  // =========================================================================
  // V-H01.1 — Draft conservation (<350 ms publish B & history ops) + SSE Program boundary
  // =========================================================================
  {
    let validAttempts = 0;
    let sseCleanCount = 0;
    let controlPublicationDetectedCount = 0;
    let onlyBChangedCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h01-1-');
      let engine = null;
      let sse = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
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

        // Confirmed (>350ms flush) control on server
        const editedA = structuredClone(stationSeed.draftComponents);
        editedA['lower-third'].content.name = `A-CONFIRMADA-${i}`;
        const editedB = structuredClone(stationSeed.draftCustomComponents);
        editedB[customB].content.name = `B-PUBLICABLE-${i}`;

        await SharedStation.publish({ draftComponents: editedA });
        await SharedStation.publish({ draftCustomComponents: editedB });
        await sleep(100);
        const sseDuringDraftEdit = sse.updatesSince(markBeforeEdit);

        // Positive control: publish B explicitly
        const markBeforePub = sse.markUpdates();
        const pubRes = await SharedStation.publishGraphic(customB);
        await sleep(120);
        const sseOnPublishB = sse.updatesSince(markBeforePub);

        // Revision management on B (save + pin + rename)
        const markBeforeRev = sse.markUpdates();
        await SharedStation.manageGraphicRevision(customB, 'save', undefined, `Snap-${i}`);
        await SharedStation.manageGraphicRevision(customB, 'pin', 1);
        await SharedStation.manageGraphicRevision(customB, 'rename', 1, `SnapRen-${i}`);
        await sleep(100);
        const sseOnRevisionMgmt = sse.updatesSince(markBeforeRev);

        sse.close();
        sse = null;
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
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

    const ui = uiCases?.V_H01_1 ?? null;
    const uiExecuted = Boolean(ui && ui.executed);
    const uiRaceLostDraftOnPublish = Boolean(uiExecuted && ui.racePublishB?.draftAPersistedAfterReload === false);
    const uiRaceLostDraftOnHistory = Boolean(uiExecuted && ui.raceHistoryOp?.draftAPersistedAfterReload === false);
    const uiControlConfirmedPreserved = Boolean(uiExecuted && ui.controlWaitConfirm?.draftAPersistedAfterReload === true);
    const uiOnlyBPublished = Boolean(uiExecuted && ui.racePublishB?.onlyBPublished === true);
    const uiDefectReproduced = uiExecuted && (uiRaceLostDraftOnPublish || uiRaceLostDraftOnHistory);

    const assertions = [
      makeAssertion({
        id: 'H01.1-A1-SSE-ISOLATION',
        description: 'Edición pura de borradores emite 0 actualizaciones SSE y 0 fugas de borradores',
        expected: 'sseCleanCount === attempts',
        actual: `${sseCleanCount}/${validAttempts}`,
        status: sseCleanCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http-sse',
      }),
      makeAssertion({
        id: 'H01.1-A2-ONLY-B-PUBLISHED',
        description: 'Publicación intencional de B detectada por SSE y solo cambia B',
        expected: 'controlPublicationDetectedCount === attempts && onlyBChangedCount === attempts',
        actual: `detected=${controlPublicationDetectedCount}/${validAttempts}, onlyB=${onlyBChangedCount}/${validAttempts}`,
        status: (controlPublicationDetectedCount === validAttempts && onlyBChangedCount === validAttempts) ? 'PASS' : 'FAIL',
        level: 'integration-http-sse',
      }),
      makeAssertion({
        id: 'H01.1-A3-UI-RACE-PUBLISH-CONSERVES-A',
        description: 'UI Content Studio: editar plantilla A y publicar personalizada B antes de 350 ms debe conservar A tras reapertura',
        expected: 'draftAPersistedAfterReload === true && onlyBPublished === true',
        actual: uiExecuted
          ? `draftAPersisted=${ui.racePublishB?.draftAPersistedAfterReload}, onlyB=${uiOnlyBPublished}, draftAValue="${ui.racePublishB?.draftANameAfterReload}"`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted ? 'PENDING' : (ui.racePublishB?.draftAPersistedAfterReload && uiOnlyBPublished ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
      makeAssertion({
        id: 'H01.1-A4-UI-RACE-HISTORY-CONSERVES-A',
        description: 'UI Content Studio: editar plantilla A y gestionar historial (fijar/renombrar) antes de 350 ms debe conservar A tras reapertura',
        expected: 'draftAPersistedAfterReload === true',
        actual: uiExecuted
          ? `draftAPersisted=${ui.raceHistoryOp?.draftAPersistedAfterReload}, draftAValue="${ui.raceHistoryOp?.draftANameAfterReload}"`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted ? 'PENDING' : (ui.raceHistoryOp?.draftAPersistedAfterReload ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
      makeAssertion({
        id: 'H01.1-A5-UI-CONFIRMED-CONTROL',
        description: 'UI Content Studio (control >350 ms): esperar confirmación de guardado conserva A tras reapertura',
        expected: 'controlWaitConfirm.draftAPersistedAfterReload === true',
        actual: uiExecuted
          ? `draftAPersisted=${uiControlConfirmedPreserved}, saveIndicator="${ui.controlWaitConfirm?.saveStatusBeforeReload}"`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted ? 'PENDING' : (uiControlConfirmedPreserved ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
    ];

    const productResult = !uiExecuted
      ? PRODUCT_RESULT.PENDING
      : uiDefectReproduced
        ? PRODUCT_RESULT.DEFECT_REPRODUCED
        : (assertions.every((a) => a.status === 'PASS') ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.INCONCLUSIVE);

    results.push(buildCaseRecord({
      caseId: 'V-H01.1',
      title: 'Conservación de borradores al publicar otra gráfica o gestionar historial antes de 350 ms',
      testLevel: uiExecuted
        ? 'integración HTTP/SSE + motor real + Electron UI real (Content Studio)'
        : 'integración HTTP/SSE + motor real (recorrido UI React/saveTimer pendiente de Electron)',
      scopeBoundary: uiExecuted
        ? 'Cubre extremo a extremo: edición real en Content Studio (Electron 45.8.1 sandboxed), publicación de B <350 ms, historial <350 ms, control >350 ms, reapertura completa y SSE real.'
        : 'Cubre servidor/SSE real; el recorrido React saveTimer (<350 ms) requiere Electron UI.',
      precondition: 'Estación sintética con 15 plantillas y 2 gráficas personalizadas elegibles; watcher SSE y Mock OBS activos.',
      stimulus: 'Editar plantilla A, publicar personalizada B antes de 350 ms, repetir con operación de historial, reabrir y comparar con control esperando confirmación (>350 ms).',
      expected: 'Edición pura emite 0 SSE; solo B se publica; el borrador de A debe persistir tras reapertura tanto en <350 ms como en control >350 ms.',
      observed: uiExecuted
        ? `Servidor/SSE limpio (${sseCleanCount}/${validAttempts}, solo B=${onlyBChangedCount}/${validAttempts}). En Electron UI real: publicar B antes de 350 ms dejó A persistido=${ui.racePublishB?.draftAPersistedAfterReload} (esperado "${ui.racePublishB?.expectedName}", tras reapertura "${ui.racePublishB?.draftANameAfterReload}", solo B publicado=${uiOnlyBPublished}); historial antes de 350 ms dejó A persistido=${ui.raceHistoryOp?.draftAPersistedAfterReload} (tras reapertura "${ui.raceHistoryOp?.draftANameAfterReload}"); control >350 ms dejó A persistido=${uiControlConfirmedPreserved}.`
        : `Nivel servidor/SSE verificado (${sseCleanCount}/${validAttempts}); carrera UI <350 ms pendiente de Electron.`,
      harnessStatus: ui?.error ? HARNESS_STATUS.FAIL : HARNESS_STATUS.PASS,
      executionStatus: uiExecuted ? EXECUTION_STATUS.EXECUTED : EXECUTION_STATUS.PENDING_EXECUTION,
      productResult,
      productStatusReason: !uiExecuted
        ? 'Servidor/SSE validado; falta ejecutar Electron UI para verificar la carrera saveTimer <350 ms.'
        : uiDefectReproduced
          ? 'Reproducida pérdida de borrador de plantilla A en Electron UI real al cancelar saveTimer (<350 ms) durante publicación de B u operación de historial (App.tsx:825,862), mientras el control >350 ms sí persiste A.'
          : 'Todas las propiedades de conservación de borrador verificadas en servidor y Electron UI.',
      reproFrequency: uiExecuted
        ? `${validAttempts}/${attempts} (servidor/SSE); UI racePublishB=${uiRaceLostDraftOnPublish ? 'reproducido' : 'conservado'}, UI raceHistory=${uiRaceLostDraftOnHistory ? 'reproducido' : 'conservado'}`
        : `${validAttempts}/${attempts} (servidor/SSE); 0/0 UI (pendiente)`,
      assertions,
      uiCoverage: { executed: uiExecuted, data: ui },
      evidence: { serverRuns: runEvidence, electronUi: ui },
    }));
  }

  // =========================================================================
  // V-H01.2 — Lifecycle: navigation, tray hide/reopen, UI-only close, engine stop & restart
  // =========================================================================
  {
    let validAttempts = 0;
    let engineSurvivedClientDrop = 0;
    let explicitShutdownConfirmed = 0;
    let restartPersistedConfirmed = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h01-2-');
      let engine = null;
      let sse = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const stationSeed = await buildSyntheticStation(seed + 100 + i, { customCount: 1 });
        sse = connectSseWatcher(engine.baseUrl);
        await sse.ready;

        const tWrite = performance.now();
        const writeRes = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: stationSeed.draftComponents, episode: stationSeed.episode }),
        });
        const writeConfirmedMs = Number((performance.now() - tWrite).toFixed(3));
        const expectedRev = writeRes.json?.revision;

        // Close SSE watcher (client disconnect only; engine MUST remain alive)
        sse.close();
        sse = null;
        await sleep(100);
        const aliveAfterClientClose = engine.proc.exitCode === null && (await engine.health()).status === 200;

        // Explicit authenticated shutdown of Graphics Engine
        const tClickStop = performance.now();
        const shutdownRes = await requestEngineShutdown({ port: engine.port, dataDir: dirs.dataDir, timeoutMs: 5000 });
        const effectiveExitMs = Number((performance.now() - tClickStop).toFixed(3));
        const processActuallyExited = engine.proc.exitCode !== null || engine.proc.signalCode !== null || shutdownRes.stopped;
        const lockExistsAfterStop = fs.existsSync(path.join(dirs.dataDir, '.writer.lock'));
        const tokenExistsAfterStop = fs.existsSync(path.join(dirs.dataDir, '.engine-control.token'));
        const diskStation = JSON.parse(fs.readFileSync(path.join(dirs.dataDir, 'station.json'), 'utf8'));
        const diskPersistedOk = diskStation?._persistence?.revision === expectedRev;
        await engine.stop();
        engine = null;

        // Subsequent restart on same dataDir
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const afterRestartState = (await engine.request('/api/station/state')).json?.state;
        const restartPreserved = afterRestartState?.episode?.id === stationSeed.episode.id
          && afterRestartState?.draftComponents?.['lower-third']?.content?.name === stationSeed.draftComponents['lower-third'].content.name;

        validAttempts += 1;
        if (aliveAfterClientClose) engineSurvivedClientDrop += 1;
        if (shutdownRes.stopped && processActuallyExited && !lockExistsAfterStop && !tokenExistsAfterStop && diskPersistedOk) {
          explicitShutdownConfirmed += 1;
        }
        if (restartPreserved) restartPersistedConfirmed += 1;

        runEvidence.push({
          attempt: i + 1,
          writeConfirmedMs,
          aliveAfterClientClose,
          shutdownStopped: shutdownRes.stopped,
          processActuallyExited,
          effectiveExitMs,
          lockExistsAfterStop,
          tokenExistsAfterStop,
          diskPersistedOk,
          restartPreserved,
        });
      } finally {
        sse?.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const ui = uiCases?.V_H01_2 ?? null;
    const uiExecuted = Boolean(ui && ui.executed);
    const uiPendingDraftLostOnClose = Boolean(uiExecuted && ui.uiCloseWithPendingDraft?.pendingEditPersistedInEngine === false);

    const assertions = [
      makeAssertion({
        id: 'H01.2-A1-ENGINE-SURVIVES-UI-DISCONNECT',
        description: 'Cerrar clientes/interfaz mantiene vivo el proceso Graphics Engine',
        expected: 'engineSurvivedClientDrop === attempts',
        actual: `${engineSurvivedClientDrop}/${validAttempts}`,
        status: engineSurvivedClientDrop === validAttempts ? 'PASS' : 'FAIL',
        level: 'process-lifecycle',
      }),
      makeAssertion({
        id: 'H01.2-A2-EXPLICIT-ENGINE-SHUTDOWN-AND-RESTART',
        description: 'Detención explícita del motor termina el proceso OS, limpia lock/token y reinicio posterior conserva datos confirmados',
        expected: 'explicitShutdownConfirmed === attempts && restartPersistedConfirmed === attempts',
        actual: `shutdown=${explicitShutdownConfirmed}/${validAttempts}, restart=${restartPersistedConfirmed}/${validAttempts}`,
        status: (explicitShutdownConfirmed === validAttempts && restartPersistedConfirmed === validAttempts) ? 'PASS' : 'FAIL',
        level: 'process-lifecycle',
      }),
      makeAssertion({
        id: 'H01.2-A3-UI-NAV-AND-TRAY-HIDE-REOPEN',
        description: 'UI Electron: navegación entre espacios, ocultación en bandeja (sin terminar proceso) y reapertura conservan borrador',
        expected: 'navigationOk && hiddenWithoutProcessExit && reopenedVisible && draftPreservedAfterTray',
        actual: uiExecuted
          ? `nav=${ui.navigation?.ok}, hiddenNotExited=${ui.trayHideAndReopen?.hiddenWithoutExit}, reopened=${ui.trayHideAndReopen?.reopenedVisible}, preserved=${ui.trayHideAndReopen?.draftPreserved}`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted
          ? 'PENDING'
          : (ui.navigation?.ok && ui.trayHideAndReopen?.hiddenWithoutExit && ui.trayHideAndReopen?.reopenedVisible && ui.trayHideAndReopen?.draftPreserved ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
      makeAssertion({
        id: 'H01.2-A4-UI-CLOSE-PENDING-VS-CONFIRMED',
        description: 'UI Electron: cerrar interfaz con cambio pendiente (<350 ms) no debe perder el borrador en station.json',
        expected: 'uiCloseWithConfirmedDraft.persisted === true && uiCloseWithPendingDraft.pendingEditPersistedInEngine === true',
        actual: uiExecuted
          ? `confirmedPersisted=${ui.uiCloseWithConfirmedDraft?.confirmedEditPersistedInEngine}, pendingPersisted=${ui.uiCloseWithPendingDraft?.pendingEditPersistedInEngine}, engineAliveAfterUiClose=${ui.uiCloseWithPendingDraft?.engineAliveAfterUiClose}`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted
          ? 'PENDING'
          : (ui.uiCloseWithConfirmedDraft?.confirmedEditPersistedInEngine && ui.uiCloseWithPendingDraft?.pendingEditPersistedInEngine ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
    ];

    const productResult = !uiExecuted
      ? PRODUCT_RESULT.PENDING
      : uiPendingDraftLostOnClose
        ? PRODUCT_RESULT.DEFECT_REPRODUCED
        : (assertions.every((a) => a.status === 'PASS') ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.INCONCLUSIVE);

    results.push(buildCaseRecord({
      caseId: 'V-H01.2',
      title: 'Ciclo de vida: navegación, bandeja, cierre exclusivo de interfaz, parada del motor y reinicio',
      testLevel: uiExecuted
        ? 'proceso real Graphics Engine + engineClient.cjs + Electron UI real'
        : 'proceso real Graphics Engine + engineClient.cjs (bandeja/cierre UI pendiente de Electron)',
      scopeBoundary: uiExecuted
        ? 'Evalúa por separado navegación entre espacios, hide/show de BrowserWindow sin matar el proceso, cierre de UI con cambio confirmado vs pendiente (<350 ms), parada real de PID del motor y reinicio posterior.'
        : 'Verifica proceso real del motor y reinicio; bandeja y cierre UI requieren Electron.',
      precondition: 'Motor gráfico aislado en puerto efímero y ventana Electron sandboxed.',
      stimulus: 'Navegar espacios, ocultar y reabrir ventana, cerrar interfaz con cambio confirmado y con cambio pendiente (<350 ms), detener motor y reiniciar.',
      expected: 'Ocultar ventana mantiene vivo el proceso; cerrar interfaz mantiene vivo el motor y conserva cambios; detener motor termina el PID limpiamente y el reinicio preserva datos.',
      observed: uiExecuted
        ? `Motor sobrevivió desconexión (${engineSurvivedClientDrop}/${validAttempts}), parada limpia (${explicitShutdownConfirmed}/${validAttempts}) y reinicio (${restartPersistedConfirmed}/${validAttempts}). En Electron UI: navegación=${ui.navigation?.ok}, bandeja hide/reopen sin terminar proceso=${ui.trayHideAndReopen?.hiddenWithoutExit && ui.trayHideAndReopen?.reopenedVisible}, cierre UI con cambio confirmado persistido=${ui.uiCloseWithConfirmedDraft?.confirmedEditPersistedInEngine}, cierre UI con cambio pendiente (<350 ms) persistido en motor=${ui.uiCloseWithPendingDraft?.pendingEditPersistedInEngine} (motor vivo tras cierre UI=${ui.uiCloseWithPendingDraft?.engineAliveAfterUiClose}).`
        : `Motor verificado (${explicitShutdownConfirmed}/${validAttempts}); pruebas de navegación, bandeja y cierre UI <350 ms pendientes de Electron.`,
      harnessStatus: ui?.error ? HARNESS_STATUS.FAIL : HARNESS_STATUS.PASS,
      executionStatus: uiExecuted ? EXECUTION_STATUS.EXECUTED : EXECUTION_STATUS.PENDING_EXECUTION,
      productResult,
      productStatusReason: !uiExecuted
        ? 'Ciclo de vida del motor verificado; falta Electron UI para navegación, bandeja y cierre con cambio pendiente.'
        : uiPendingDraftLostOnClose
          ? 'Reproducida pérdida del borrador pendiente (<350 ms) al cerrar solo la interfaz antes del vencimiento de saveTimer; el cambio confirmado, la bandeja y la supervivencia del motor sí funcionaron.'
          : 'Todas las fases del ciclo de vida verificadas sin pérdida de cambios.',
      reproFrequency: uiExecuted
        ? `${explicitShutdownConfirmed}/${validAttempts} (motor); UI pendingCloseLost=${uiPendingDraftLostOnClose ? '1/1' : '0/1'}`
        : `${explicitShutdownConfirmed}/${validAttempts} (motor); 0/0 UI (pendiente)`,
      assertions,
      uiCoverage: { executed: uiExecuted, data: ui },
      evidence: { serverRuns: runEvidence, electronUi: ui },
    }));
  }

  // =========================================================================
  // V-H01.3 — Rapid edits on custom graphic with DIRECT disk write & fsync instrumentation
  // =========================================================================
  {
    let validAttempts = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h01-3-');
      let engine = null;
      let proxy = null;
      let sse = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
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
        const diskIoBefore = await engine.readDiskIoSnapshot();
        proxy.resetRequests();
        const sseMark = sse.markUpdates();

        const gestures = 180;
        const targetSpacingMs = 3000 / gestures;
        let clientInFlightDepth = 0;
        let maxClientQueueDepth = 0;
        let maxServerPendingWrites = 0;
        const promises = [];
        const tStart = performance.now();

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

        const diskIoAfter = await engine.readDiskIoSnapshot();
        const diskIoDelta = diffDiskIo(diskIoBefore, diskIoAfter);

        const okCount = settled.filter((s) => s.status === 'fulfilled').length;
        const failCount = settled.length - okCount;
        const reqs = proxy.getRequests().filter((r) => r.route === '/api/station/state' && r.method === 'PATCH');
        const totalReqBytes = reqs.reduce((a, r) => a + r.reqBytes, 0);
        const rttSummary = summarizeSamples(reqs.map((r) => r.rttMs), { unit: 'ms' });
        const endHealth = (await engine.health()).body;
        const confirmedRevisionsDelta = (endHealth.publishedRevision ?? 0) - (startRev ?? 0);
        const sseUpdatesDuringDrag = sse.updatesSince(sseMark);
        const finalState = await SharedStation.read();
        const finalX = finalState?.draftCustomComponents?.[customId]?.geometry?.x;

        validAttempts += 1;
        runEvidence.push({
          attempt: i + 1,
          // Explicit 8-metric separation per OM-16A.3 §05
          pointerEventsGenerated: 'N/D (headless: 180 llamadas directas a SharedStation.publish)',
          pointerEventsProcessedByApp: 'N/D (requiere Electron UI)',
          apiCallsDispatched: gestures,
          httpRequestsSent: reqs.length,
          confirmedSaves: okCount,
          failedSaves: failCount,
          http503QueueOverloadedCount: reqs.filter((r) => r.status === 503).length,
          confirmedRevisionsDelta,
          instrumentedPhysicalWrites: diskIoDelta.physicalAtomicWrites,
          instrumentedFsyncTotalOps: diskIoDelta.totalFsyncCalls,
          instrumentedFileFsyncOps: diskIoDelta.fileFsyncCalls,
          instrumentedDirFsyncOps: diskIoDelta.dirFsyncCalls,
          instrumentedBytesWrittenToDisk: diskIoDelta.bytesWritten,
          clientQueueMaxDepth: maxClientQueueDepth,
          serverQueueMaxDepth: maxServerPendingWrites,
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

    const ui = uiCases?.V_H01_3 ?? null;
    const uiExecuted = Boolean(ui && ui.executed);

    const totalPatches = runEvidence.map((r) => r.httpRequestsSent);
    const totalPhysWrites = runEvidence.map((r) => r.instrumentedPhysicalWrites);
    const totalFsyncs = runEvidence.map((r) => r.instrumentedFsyncTotalOps);
    const totalRevs = runEvidence.map((r) => r.confirmedRevisionsDelta);
    const maxClientQ = runEvidence.map((r) => r.clientQueueMaxDepth);
    const maxServerQ = runEvidence.map((r) => r.serverQueueMaxDepth);
    const allZeroSse = runEvidence.every((r) => r.sseUpdatesEmitted === 0);
    const allZero503 = runEvidence.every((r) => r.http503QueueOverloadedCount === 0);
    const allFinalConverged = runEvidence.every((r) => r.finalPositionConverged);
    const reproduced1to1Api = runEvidence.every((r) => r.httpRequestsSent === 180 && r.confirmedRevisionsDelta === 180);
    const uiBurstAmplified = Boolean(uiExecuted && (ui.httpPatchRequests ?? 0) > 20);

    const assertions = [
      makeAssertion({
        id: 'H01.3-A1-ZERO-SSE-AND-CONVERGENCE',
        description: 'Durante edición continua: 0 emisiones SSE, 0 HTTP 503 y posición final convergente',
        expected: 'allZeroSse && allZero503 && allFinalConverged',
        actual: `zeroSse=${allZeroSse}, zero503=${allZero503}, converged=${allFinalConverged}`,
        status: (allZeroSse && allZero503 && allFinalConverged) ? 'PASS' : 'FAIL',
        level: 'integration-http-sse',
      }),
      makeAssertion({
        id: 'H01.3-A2-PHYSICAL-IO-INSTRUMENTED',
        description: 'Instrumentación directa de escrituras físicas y fsync disponible (sin usar publishedRevision como sustituto)',
        expected: 'instrumentedPhysicalWrites > 0 && instrumentedFsyncTotalOps > 0',
        actual: `revs=[${totalRevs.join(',')}], physWrites=[${totalPhysWrites.join(',')}], fsyncs=[${totalFsyncs.join(',')}]`,
        status: runEvidence.every((r) => typeof r.instrumentedPhysicalWrites === 'number' && r.instrumentedPhysicalWrites > 0 && r.instrumentedFsyncTotalOps > 0) ? 'PASS' : 'INCONCLUSIVE',
        level: 'engine-instrumentation',
      }),
      makeAssertion({
        id: 'H01.3-A3-UI-REAL-DRAG-COALESCED',
        description: 'UI Content Studio: arrastre real de 180 pointermove en 3 s sobre gráfica personalizada debe coalescer solicitudes HTTP (<= 20 PATCH, no 1:1)',
        expected: 'ui.httpPatchRequests <= 20',
        actual: uiExecuted
          ? `pointerGenerated=${ui.pointerEventsGenerated}, pointerProcessed=${ui.pointerEventsProcessedByApp}, httpPatch=${ui.httpPatchRequests}, confirmedRevs=${ui.confirmedRevisionsDelta}, physWrites=${ui.instrumentedPhysicalWrites}, fsyncs=${ui.instrumentedFsyncTotalOps}`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted ? 'PENDING' : ((ui.httpPatchRequests ?? 999) <= 20 ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
    ];

    const productResult = (uiExecuted && uiBurstAmplified) || reproduced1to1Api
      ? PRODUCT_RESULT.DEFECT_REPRODUCED
      : (!uiExecuted ? PRODUCT_RESULT.PENDING : PRODUCT_RESULT.PROPERTY_VERIFIED);

    results.push(buildCaseRecord({
      caseId: 'V-H01.3',
      title: 'Escrituras físicas, fsync y solicitudes HTTP durante arrastre continuo de gráfica personalizada',
      testLevel: uiExecuted
        ? 'integración SharedStation + instrumentación fs/fsync real + Electron UI real (180 pointermove)'
        : 'integración SharedStation + instrumentación fs/fsync real (eventos de puntero reales pendientes de Electron)',
      scopeBoundary: uiExecuted
        ? 'Mide tanto el arrastre real de puntero en Content Studio (180 pointermove en 3 s) como la ráfaga controlada de SharedStation, con instrumentación directa de atomic rename y fsync en el motor.'
        : 'Mide ráfaga directa de SharedStation con instrumentación real fs/fsync; pointermove real en Chromium requiere Electron UI.',
      precondition: 'Gráfica personalizada gfx-* en estación sintética con instrumentación fs/fsync activa en el subproceso motor.',
      stimulus: '180 movimientos en 3 s (en Electron UI mediante pointerdown/pointermove/pointerup reales, y en integración mediante SharedStation.publish).',
      expected: 'Coalescing/debounce de escrituras durante el arrastre, 0 SSE hacia OBS y convergencia final.',
      observed: `Integración API (3 s, 180 llamadas): HTTP PATCH=[${totalPatches.join(', ')}], revisiones confirmadas=[${totalRevs.join(', ')}], escrituras físicas instrumentadas=[${totalPhysWrites.join(', ')}], fsync totales instrumentados=[${totalFsyncs.join(', ')}], cola cliente máx=[${maxClientQ.join(', ')}], cola servidor máx=[${maxServerQ.join(', ')}], 0 SSE (${allZeroSse}), 0 HTTP 503 (${allZero503}).`
        + (uiExecuted
          ? ` Electron UI real: pointerEventsGenerated=${ui.pointerEventsGenerated}, pointerEventsProcessedByApp=${ui.pointerEventsProcessedByApp}, httpPatchRequests=${ui.httpPatchRequests}, confirmedRevisionsDelta=${ui.confirmedRevisionsDelta}, instrumentedPhysicalWrites=${ui.instrumentedPhysicalWrites}, instrumentedFsyncTotalOps=${ui.instrumentedFsyncTotalOps}.`
          : ' Eventos reales de puntero pendientes de Electron UI.'),
      harnessStatus: ui?.error ? HARNESS_STATUS.FAIL : HARNESS_STATUS.PASS,
      executionStatus: uiExecuted ? EXECUTION_STATUS.EXECUTED : EXECUTION_STATUS.PENDING_EXECUTION,
      productResult,
      productStatusReason: uiExecuted && uiBurstAmplified
        ? `Confirmado en Electron UI real (${ui.httpPatchRequests} PATCH por ${ui.pointerEventsProcessedByApp} eventos procesados) y en integración API (180 PATCH / ${totalPhysWrites[0]} escrituras físicas / ${totalFsyncs[0]} fsync) sin debounce en persistCustomRegistry.`
        : 'Confirmada relación 1:1 en integración SharedStation con instrumentación directa fs/fsync.',
      reproFrequency: uiExecuted
        ? `${runEvidence.filter((r) => r.httpRequestsSent === 180).length}/${validAttempts} (API); UI=${uiBurstAmplified ? '1/1' : '0/1'}`
        : `${runEvidence.filter((r) => r.httpRequestsSent === 180).length}/${validAttempts} (API); UI pendiente`,
      assertions,
      uiCoverage: { executed: uiExecuted, data: ui },
      evidence: { apiRuns: runEvidence, electronUi: ui },
    }));
  }

  // =========================================================================
  // V-H01.4 — Independent undo/redo across 2 custom graphics of the same type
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

    const flagsBEmpty = map.get(idB) ? historyFlags(map.get(idB)) : { canUndo: false, canRedo: false };
    const hB0 = createHistory(compB);
    const compB1 = { ...compB, content: { ...compB.content, headline: 'B-EDIT-1' } };
    const hB1 = pushHistory(hB0, compB1, 'property:content', 2000);
    map.set(idB, hB1);
    const undoB = stepHistory(map.get(idB), -1);
    const redoB = stepHistory(undoB.state, 1);
    const moduleIsolated = Boolean(
      !flagsBEmpty.canUndo
      && !flagsBEmpty.canRedo
      && undoB.value?.content?.headline !== 'B-EDIT-1'
      && redoB.value?.content?.headline === 'B-EDIT-1'
      && map.get(idA)?.snapshots[map.get(idA).index]?.content?.headline === 'A-EDIT-1',
    );

    const ui = uiCases?.V_H01_4 ?? null;
    const uiExecuted = Boolean(ui && ui.executed);
    const uiKeyboardBugReproduced = Boolean(uiExecuted && ui.keyboardCtrlZOnBEmpty?.mutatedInstanceA === true);
    const uiButtonsIsolated = Boolean(uiExecuted && ui.buttonsUndoRedoOnB?.isolatedProperly === true);

    const assertions = [
      makeAssertion({
        id: 'H01.4-A1-MODULE-PURE-ISOLATION',
        description: 'Módulo puro editorHistory.ts aísla dos instancias del mismo tipo',
        expected: 'moduleIsolated === true',
        actual: String(moduleIsolated),
        status: moduleIsolated ? 'PASS' : 'FAIL',
        level: 'unit-module',
      }),
      makeAssertion({
        id: 'H01.4-A2-UI-CTRL-Z-NO-CROSS-MUTATION',
        description: 'UI Content Studio: pulsar Ctrl+Z en instancia B (sin historial) tras editar A del mismo tipo NO debe modificar A',
        expected: 'keyboardCtrlZOnBEmpty.mutatedInstanceA === false',
        actual: uiExecuted
          ? `mutatedA=${ui.keyboardCtrlZOnBEmpty?.mutatedInstanceA}, aBefore="${ui.keyboardCtrlZOnBEmpty?.aHeadlineBefore}", aAfter="${ui.keyboardCtrlZOnBEmpty?.aHeadlineAfter}"`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted ? 'PENDING' : (ui.keyboardCtrlZOnBEmpty?.mutatedInstanceA === false ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
      makeAssertion({
        id: 'H01.4-A3-UI-BUTTONS-AND-CTRL-Y',
        description: 'UI Content Studio: botones Deshacer/Rehacer y Ctrl+Z/Ctrl+Y sobre B con historial propio no afectan a A',
        expected: 'buttonsUndoRedoOnB.isolatedProperly === true && keyboardUndoRedoOnB.isolatedProperly === true',
        actual: uiExecuted
          ? `buttonsIsolated=${uiButtonsIsolated}, keyboardOnB=${ui.keyboardUndoRedoOnB?.isolatedProperly}`
          : 'PENDIENTE (Electron UI no ejecutado)',
        status: !uiExecuted ? 'PENDING' : (uiButtonsIsolated && ui.keyboardUndoRedoOnB?.isolatedProperly ? 'PASS' : 'FAIL'),
        level: 'electron-ui',
      }),
    ];

    const productResult = !uiExecuted
      ? PRODUCT_RESULT.PENDING
      : uiKeyboardBugReproduced || !uiButtonsIsolated
        ? PRODUCT_RESULT.DEFECT_REPRODUCED
        : (assertions.every((a) => a.status === 'PASS') ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.INCONCLUSIVE);

    results.push(buildCaseRecord({
      caseId: 'V-H01.4',
      title: 'Historial independiente (Ctrl+Z / Ctrl+Y y botones) entre dos instancias personalizadas del mismo tipo',
      testLevel: uiExecuted
        ? 'módulo puro editorHistory.ts + Electron UI real (ContentStudioSpace teclado y botones)'
        : 'módulo puro editorHistory.ts (interacción UI teclado y botones pendiente de Electron)',
      scopeBoundary: uiExecuted
        ? 'Verifica el módulo puro y el recorrido completo en Electron UI: crear dos instancias del mismo tipo, editar A, seleccionar B, disparar Ctrl+Z/Ctrl+Y y botones Deshacer/Rehacer.'
        : 'Módulo puro verificado; el listener keydown de ContentStudioSpace.tsx:796-807 requiere Electron UI.',
      precondition: 'Dos instancias personalizadas gfx-A y gfx-B del mismo type.',
      stimulus: 'Editar A, seleccionar B sin historial, ejecutar Ctrl+Z/Ctrl+Y, luego editar B y probar botones Deshacer/Rehacer y teclado.',
      expected: 'B sin historial no debe deshacer A; deshacer/rehacer en B debe afectar únicamente a B.',
      observed: uiExecuted
        ? `Módulo puro sano (${moduleIsolated}). En Electron UI real: al seleccionar B sin editar y pulsar Ctrl+Z, instancia A fue mutada=${ui.keyboardCtrlZOnBEmpty?.mutatedInstanceA} (A antes="${ui.keyboardCtrlZOnBEmpty?.aHeadlineBefore}", A después="${ui.keyboardCtrlZOnBEmpty?.aHeadlineAfter}"); botones Deshacer/Rehacer en B aislados=${uiButtonsIsolated}; Ctrl+Z/Ctrl+Y con historial propio en B aislados=${ui.keyboardUndoRedoOnB?.isolatedProperly}.`
        : `Módulo puro sano (${moduleIsolated}); recorrido UI de teclado y botones pendiente de Electron.`,
      harnessStatus: ui?.error ? HARNESS_STATUS.FAIL : HARNESS_STATUS.PASS,
      executionStatus: uiExecuted ? EXECUTION_STATUS.EXECUTED : EXECUTION_STATUS.PENDING_EXECUTION,
      productResult,
      productStatusReason: !uiExecuted
        ? 'Módulo puro sano; falta Electron UI para verificar clausura Ctrl+Z de ContentStudioSpace.tsx:796-807.'
        : uiKeyboardBugReproduced
          ? 'Reproducida en Electron UI real la clausura obsoleta de Ctrl+Z (ContentStudioSpace.tsx:796-807): pulsar Ctrl+Z estando en B revierte la instancia A del mismo tipo.'
          : 'Aislamiento verificado en módulo puro y Electron UI.',
      reproFrequency: uiExecuted
        ? `1/1 módulo; UI Ctrl+Z cross-mutation=${uiKeyboardBugReproduced ? '1/1' : '0/1'}`
        : '1/1 módulo; 0/0 UI (pendiente)',
      assertions,
      uiCoverage: { executed: uiExecuted, data: ui },
      evidence: {
        module: {
          idA,
          idB,
          sameType: compA.type === compB.type,
          flagsBEmpty,
          undoBHeadline: undoB.value?.content?.headline ?? null,
          redoBHeadline: redoB.value?.content?.headline ?? null,
          aStillAtEdit1: map.get(idA)?.snapshots[map.get(idA).index]?.content?.headline === 'A-EDIT-1',
        },
        electronUi: ui,
      },
    }));
  }

  // =========================================================================
  // V-H01.5 — 409 REVISION_CONFLICT from second client, UI Retry, protection & reconciliation
  // =========================================================================
  {
    let validAttempts = 0;
    let conflictProtectedOverwriteCount = 0;
    let blindRetryLockedCount = 0;
    let recoveryPreservedBothCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h01-5-');
      let engine = null;
      let proxy = null;
      let restoreFetch = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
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

        // Client 2 updates a distinct field (countdown) advancing server revision
        const client2Res = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            countdown: { ...stationSeed.countdown, remainingSeconds: 111 + i },
          }),
        });
        const revClient2 = client2Res.json?.revision;

        // Client 1 saves local draft change -> expects real 409 protecting against silent overwrite
        const editedDraft = structuredClone(stationSeed.draftComponents);
        editedDraft['lower-third'].content.name = `LOCAL-CONFLICTO-${i}`;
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

        // Check server state was NOT overwritten by rejected 409
        const remoteAfter409 = (await engine.request('/api/station/state')).json?.state;
        const remoteProtected = remoteAfter409?.countdown?.remainingSeconds === 111 + i
          && remoteAfter409?.draftComponents?.['lower-third']?.content?.name !== `LOCAL-CONFLICTO-${i}`;

        // Blind retry without reconciliation (exact pattern of App.tsx:1280-1286 onRetrySave)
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

        // Explicit reconciliation: SharedStation.read() + merge preserving remote countdown AND local draft
        const reloaded = await SharedStation.read();
        const hasConflictAfterRead = SharedStation.hasConflict();
        const revAfterRead = SharedStation.getRevision();
        await SharedStation.publish({ draftComponents: editedDraft });
        const afterReconcileState = (await engine.request('/api/station/state')).json?.state;
        const bothPreserved = Boolean(
          !hasConflictAfterRead
          && revAfterRead === revClient2
          && afterReconcileState?.countdown?.remainingSeconds === 111 + i
          && afterReconcileState?.draftComponents?.['lower-third']?.content?.name === `LOCAL-CONFLICTO-${i}`,
        );

        validAttempts += 1;
        if (firstError?.isRevisionConflict && remoteProtected) conflictProtectedOverwriteCount += 1;
        if (hasConflictAfter409 && retryError?.isRevisionConflict && httpCallsDuringBlindRetry === 0) blindRetryLockedCount += 1;
        if (bothPreserved) recoveryPreservedBothCount += 1;

        runEvidence.push({
          attempt: i + 1,
          revClient1,
          revClient2,
          firstError,
          remoteProtected,
          hasConflictAfter409,
          retryError,
          httpCallsDuringBlindRetry,
          hasConflictAfterRead,
          revAfterRead,
          revAfterRecoveredSave: SharedStation.getRevision(),
          bothLocalAndRemotePreservedAfterReconcile: bothPreserved,
        });
      } finally {
        restoreFetch?.();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const ui = uiCases?.V_H01_5 ?? null;
    const uiExecuted = Boolean(ui && ui.executed);
    const uiRetryFailedToRecover = Boolean(uiExecuted && ui.uiRetryButtonRecovered === false);

    const assertions = [
      makeAssertion({
        id: 'H01.5-A1-409-PROTECTS-OVERWRITE',
        description: 'HTTP 409 impide sobrescritura silenciosa cuando un segundo cliente avanzó la revisión',
        expected: 'conflictProtectedOverwriteCount === attempts',
        actual: `${conflictProtectedOverwriteCount}/${validAttempts}`,
        status: conflictProtectedOverwriteCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http',
      }),
      makeAssertion({
        id: 'H01.5-A2-RECONCILIATION-PRESERVES-BOTH',
        description: 'Reconciliación mediante SharedStation.read() limpia el bloqueo y conserva cambios remotos y locales',
        expected: 'recoveryPreservedBothCount === attempts',
        actual: `${recoveryPreservedBothCount}/${validAttempts}`,
        status: recoveryPreservedBothCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http',
      }),
      makeAssertion({
        id: 'H01.5-A3-RETRY-PATTERN-MUST-RECOVER',
        description: 'El flujo de «Reintentar» tras 409 debe reconciliar y recuperar el guardado (sin quedar bloqueado con 0 peticiones HTTP)',
        expected: 'blindRetryLockedCount === 0 (y en UI, botón Reintentar recupera sin perder cambios)',
        actual: uiExecuted
          ? `serviceBlindRetryLocked=${blindRetryLockedCount}/${validAttempts}, uiRetryButtonFound=${ui.retryButtonFound}, uiRetryRecovered=${ui.uiRetryButtonRecovered}, uiHttpCallsOnRetry=${ui.httpCallsOnUiRetry}`
          : `serviceBlindRetryLocked=${blindRetryLockedCount}/${validAttempts} (botón UI pendiente de Electron)`,
        status: (blindRetryLockedCount > 0 || uiRetryFailedToRecover) ? 'FAIL' : (!uiExecuted ? 'PENDING' : 'PASS'),
        level: uiExecuted ? 'electron-ui' : 'integration-http',
      }),
    ];

    const productResult = (blindRetryLockedCount === validAttempts || uiRetryFailedToRecover)
      ? PRODUCT_RESULT.DEFECT_REPRODUCED
      : (!uiExecuted ? PRODUCT_RESULT.PENDING : PRODUCT_RESULT.PROPERTY_VERIFIED);

    results.push(buildCaseRecord({
      caseId: 'V-H01.5',
      title: 'Conflicto 409, protección contra sobrescritura, botón «Reintentar» y reconciliación local/remota',
      testLevel: uiExecuted
        ? 'integración SharedStation + 2.º cliente + Electron UI real (botón «Reintentar»)'
        : 'integración SharedStation + 2.º cliente + Graphics Engine real (botón UI pendiente de Electron)',
      scopeBoundary: uiExecuted
        ? 'Valida 409 real, protección de sobrescritura, clic real sobre botón «Reintentar» en Content Studio, y reconciliación conservando cambios locales y remotos.'
        : 'Valida 409, protección y patrón exacto de reintento en SharedStation; el clic en el botón UI requiere Electron.',
      precondition: 'Cliente 1 y cliente sintético 2 sincronizados en la misma revisión.',
      stimulus: 'Cliente 2 modifica un campo remoto avanzando revisión; Cliente 1 edita y guarda (409), pulsa Reintentar y luego reconcilia.',
      expected: '409 protege contra sobrescritura; «Reintentar» debe permitir reconciliar y conservar cambios locales y remotos.',
      observed: `Protección 409 confirmada (${conflictProtectedOverwriteCount}/${validAttempts}); reconciliación explícita conservó cambios locales y remotos (${recoveryPreservedBothCount}/${validAttempts}); reintento sin read() quedó bloqueado localmente con 0 llamadas HTTP (${blindRetryLockedCount}/${validAttempts}).`
        + (uiExecuted
          ? ` En Electron UI real: botón «Reintentar» visible=${ui.retryButtonFound}, tras clic envió ${ui.httpCallsOnUiRetry} llamadas HTTP y recuperó=${ui.uiRetryButtonRecovered}, estado tras recarga=${ui.stateAfterReloadRecovered}.`
          : ' Clic UI en «Reintentar» pendiente de Electron.'),
      harnessStatus: ui?.error ? HARNESS_STATUS.FAIL : HARNESS_STATUS.PASS,
      executionStatus: uiExecuted ? EXECUTION_STATUS.EXECUTED : EXECUTION_STATUS.PENDING_EXECUTION,
      productResult,
      productStatusReason: '409 protege contra sobrescritura, pero el botón/patrón «Reintentar» de App.tsx:1280-1286 no reconcilia y queda bloqueado con 0 peticiones HTTP hasta recargar.',
      reproFrequency: uiExecuted
        ? `${blindRetryLockedCount}/${validAttempts} (servicio); UI retryLocked=${uiRetryFailedToRecover ? '1/1' : '0/1'}`
        : `${blindRetryLockedCount}/${validAttempts} (servicio); UI pendiente`,
      assertions,
      uiCoverage: { executed: uiExecuted, data: ui },
      evidence: { serverRuns: runEvidence, electronUi: ui },
    }));
  }

  return results;
}
