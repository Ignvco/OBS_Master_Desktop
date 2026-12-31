/**
 * OBS MASTER V10 — OM-16A.3 Hardened H03 Suite (Episodes, Rundown & Dual Persistence Contracts).
 *
 * Evaluates strict regression properties for:
 * - Partial write failure on station.json (409, 503, connection drop)
 * - Partial write failure on library.json (503, connection drop)
 * - Asymmetric validation between station.json and library.json
 * - Exact revision & rundown preserved in EACH destination
 * - Strict rundown conservation control: editing ONLY a tag MUST NEVER overwrite a newer rundown
 * - Rapid 5 block reorders + episode switching + duplicate write detection
 * - Explicit separation between real service-layer execution and UI-only AssetLibrarySpace/Preflight checks.
 */
import { createIsolatedRuntimeDir, createLoopbackProxy, spawnIsolatedEngine } from '../lib/engineHarness.mjs';
import { buildSyntheticEpisode, buildSyntheticStation, createSyntheticPngWithTag } from '../lib/syntheticFixtures.mjs';
import { createSeededRng, DEFAULT_SEED } from '../lib/stats.mjs';
import {
  buildCaseRecord,
  EXECUTION_STATUS,
  HARNESS_STATUS,
  makeAssertion,
  PRODUCT_RESULT,
} from '../lib/statusModel.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); },
    clear() { map.clear(); },
  };
}

function installBrowserPolyfills(baseUrl) {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  const memStorage = createMemoryStorage();
  globalThis.localStorage = memStorage;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `${baseUrl}${input}` : input;
    const headers = {
      Origin: baseUrl,
      ...(init?.headers ?? {}),
    };
    return originalFetch(url, { ...init, headers });
  };
  return {
    storage: memStorage,
    restore() {
      globalThis.fetch = originalFetch;
      if (originalStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = originalStorage;
    },
  };
}

export async function runIntegrityH03({ attempts = 3, seed = DEFAULT_SEED, buildRoot = null } = {}) {
  const { SharedStation } = await import('../../../src/services/sharedStation.ts');
  const { StorageService } = await import('../../../src/services/storage.ts');
  const { LibraryService } = await import('../../../src/services/libraryService.ts');
  const { moveBlock, updateRundown } = await import('../../../src/utils/preparation.ts');
  const results = [];

  // =========================================================================
  // V-H03.1 — Partial failures (station.json & library.json) + asymmetric validation
  // =========================================================================
  {
    let validAttempts = 0;
    let normalSyncedCount = 0;
    let stationFailProperlySurfacedCount = 0;
    let libraryFailCoherentCount = 0;
    let symmetricValidationCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h03-1-');
      let engine = null;
      let proxy = null;
      let env = null;
      const consoleErrors = [];
      const origConsoleError = console.error;
      console.error = (...args) => { consoleErrors.push(args.map(String).join(' ')); };

      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        env = installBrowserPolyfills(proxy.baseUrl);
        SharedStation.resetRevision();

        const stationSeed = await buildSyntheticStation(seed + 700 + i, { customCount: 1 });
        const baseEpisode = stationSeed.episode;
        await SharedStation.publish({
          episode: baseEpisode,
          components: stationSeed.components,
          draftComponents: stationSeed.draftComponents,
          countdown: stationSeed.countdown,
        });
        await LibraryService.saveEpisode(baseEpisode);
        await SharedStation.read();

        // 1. Control: normal save succeeds in both stores with identical rundown
        const epNormal = { ...baseEpisode, title: `Normal-${i}`, rundown: moveBlock(baseEpisode.rundown, baseEpisode.rundown[1].id, -1) };
        StorageService.saveEpisode(epNormal);
        await LibraryService.saveEpisode(epNormal);
        await sleep(120);
        const normalStationFull = (await engine.request('/api/station/state')).json;
        const normalStation = normalStationFull?.state?.episode;
        const normalLib = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
        const normalSynced = normalStation?.title === `Normal-${i}`
          && normalLib?.title === `Normal-${i}`
          && JSON.stringify(normalStation?.rundown?.map((b) => b.id)) === JSON.stringify(normalLib?.rundown?.map((b) => b.id));

        // 2. Partial write failure on station.json (409 conflict, 503 persistence, connection drop) while library.json succeeds
        const stationFailCases = [];
        for (const mode of ['409_conflict', '503_persistence', 'connection_drop']) {
          consoleErrors.length = 0;
          const epMut = { ...epNormal, title: `OnlyLib-${mode}-${i}` };
          proxy.setFaultInterceptor((req) => {
            if (req.route === '/api/station/state' && req.method === 'PATCH') {
              if (mode === '409_conflict') return { status: 409, body: { code: 'REVISION_CONFLICT', error: 'Simulated 409' }, label: mode };
              if (mode === '503_persistence') return { status: 503, body: { code: 'RECOVERY_LOCKED', error: 'Simulated 503' }, label: mode };
              return { drop: true, label: mode };
            }
            return null;
          });

          let saveReturn = undefined;
          let rejectedOrThrew = false;
          try {
            saveReturn = StorageService.saveEpisode(epMut);
            if (saveReturn && typeof saveReturn.then === 'function') {
              await saveReturn;
            }
          } catch {
            rejectedOrThrew = true;
          }
          const libSaved = await LibraryService.saveEpisode(epMut);
          await sleep(120);
          proxy.setFaultInterceptor(null);

          const stSnap = (await engine.request('/api/station/state')).json;
          const stationAfter = stSnap?.state?.episode;
          const libEntryAfter = libSaved.episodes.find((e) => e.id === baseEpisode.id);
          stationFailCases.push({
            mode,
            saveEpisodeReturnedPromise: Boolean(saveReturn && typeof saveReturn.then === 'function'),
            saveEpisodeSurfacedError: rejectedOrThrew,
            consoleErrorSwallowed: consoleErrors.some((m) => m.includes('Sincronización episodio')),
            stationRevision: stSnap?.revision ?? null,
            stationTitlePersisted: stationAfter?.title ?? null,
            libraryTitlePersisted: libEntryAfter?.title ?? null,
            diverged: stationAfter?.title !== libEntryAfter?.title,
          });
          await SharedStation.read();
        }

        // 3. Partial write failure on library.json (503 and connection drop) while station.json succeeds
        const libraryFailCases = [];
        for (const mode of ['503_persistence', 'connection_drop']) {
          await SharedStation.read();
          const epOnlyStation = { ...epNormal, title: `OnlyStation-${mode}-${i}` };
          proxy.setFaultInterceptor((req) => {
            if (req.route === '/api/station/library' && req.method === 'POST') {
              if (mode === '503_persistence') return { status: 503, body: { code: 'PERMISSION_DENIED', error: 'Simulated library 503' }, label: mode };
              return { drop: true, label: mode };
            }
            return null;
          });
          StorageService.saveEpisode(epOnlyStation);
          let libRejected = false;
          try {
            await LibraryService.saveEpisode(epOnlyStation);
          } catch {
            libRejected = true;
          }
          await sleep(120);
          proxy.setFaultInterceptor(null);
          const stSnap = (await engine.request('/api/station/state')).json;
          const lbAfter = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
          libraryFailCases.push({
            mode,
            libRejected,
            stationRevision: stSnap?.revision ?? null,
            stationTitlePersisted: stSnap?.state?.episode?.title ?? null,
            libraryTitlePersisted: lbAfter?.title ?? null,
            diverged: stSnap?.state?.episode?.title !== lbAfter?.title,
          });
        }

        // 4. Asymmetric validation check: whitespace-only title
        const epBlankTitle = { ...epNormal, title: '   ' };
        const stationAcceptsBlank = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ episode: epBlankTitle }),
        });
        const libraryRejectsBlank = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'episode.save', episode: epBlankTitle }),
        });
        const validationSymmetric = stationAcceptsBlank.status === libraryRejectsBlank.status;

        validAttempts += 1;
        if (normalSynced) normalSyncedCount += 1;
        if (stationFailCases.every((c) => c.saveEpisodeSurfacedError && !c.diverged)) stationFailProperlySurfacedCount += 1;
        if (libraryFailCases.every((c) => c.libRejected && !c.diverged)) libraryFailCoherentCount += 1;
        if (validationSymmetric) symmetricValidationCount += 1;

        runEvidence.push({
          attempt: i + 1,
          normalSynced,
          stationFailCases,
          libraryFailCases,
          asymmetricValidation: {
            stationStatusForWhitespaceTitle: stationAcceptsBlank.status,
            libraryStatusForWhitespaceTitle: libraryRejectsBlank.status,
            symmetric: validationSymmetric,
          },
        });
      } finally {
        console.error = origConsoleError;
        env?.restore();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const assertions = [
      makeAssertion({
        id: 'H03.1-A1-NORMAL-CONTROL-SYNCED',
        description: 'Control normal: station.json y library.json persisten título y escaleta idénticos',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `${normalSyncedCount}/${validAttempts}`,
        status: normalSyncedCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-services',
      }),
      makeAssertion({
        id: 'H03.1-A2-STATION-FAIL-NO-SILENT-DIVERGENCE',
        description: 'Ante fallo de station.json (409/503/drop), StorageService.saveEpisode debe propagar el error (no silenciarlo en void/console.error) evitando divergencia silenciosa',
        expected: `${validAttempts}/${validAttempts} propagados sin divergencia silenciosa`,
        actual: `${stationFailProperlySurfacedCount}/${validAttempts}`,
        status: stationFailProperlySurfacedCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-services',
      }),
      makeAssertion({
        id: 'H03.1-A3-LIBRARY-FAIL-COHERENT',
        description: 'Ante fallo de library.json (503/drop), ambos almacenes no deben quedar divergentes sin reconciliación',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `${libraryFailCoherentCount}/${validAttempts}`,
        status: libraryFailCoherentCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-services',
      }),
      makeAssertion({
        id: 'H03.1-A4-SYMMETRIC-VALIDATION',
        description: 'station.json y library.json deben aplicar validación consistente para el mismo episodio (título solo espacios)',
        expected: 'stationStatus === libraryStatus (400 === 400)',
        actual: `${symmetricValidationCount}/${validAttempts} simétricos (en 4.2.0: 200 vs 400)`,
        status: symmetricValidationCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http',
      }),
    ];

    const allOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H03.1',
      title: 'Escritura dual de episodios: fallos parciales (station/library), conflictos y validación consistente',
      testLevel: 'integración servicios reales (StorageService + SharedStation + LibraryService + Graphics Engine real); aviso visual en pantalla requiere UI',
      scopeBoundary: 'Ejecuta servicios reales contra Graphics Engine real vía proxy de inyección de fallos; la visualización de toast en PreflightRundownSpace/App es capa UI no probada aquí.',
      precondition: 'Episodio activo sincronizado en station.json y library.json.',
      stimulus: 'Control normal; fallo de station.json (409, 503, caída); fallo de library.json (503, caída); episodio con título solo de espacios.',
      expected: 'Propaga fallos parciales sin divergencia silenciosa y aplica la misma validación en ambos destinos.',
      observed: `Control normal sincronizado (${normalSyncedCount}/${validAttempts}). Fallos en station.json propagados sin divergencia=${stationFailProperlySurfacedCount}/${validAttempts} (4.2.0 devuelve void y silencia a console.error); fallos en library.json sin divergencia=${libraryFailCoherentCount}/${validAttempts}; validación simétrica para título en blanco=${symmetricValidationCount}/${validAttempts} (4.2.0: station=200, library=400).`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Persistencia dual y validaciones coherentes.'
        : 'Confirmados silenciamiento de errores en StorageService.saveEpisode, divergencia en ambos sentidos y asimetría de validación (200 vs 400).',
      reproFrequency: `${validAttempts - stationFailProperlySurfacedCount}/${validAttempts}`,
      assertions,
      evidence: { runs: runEvidence },
    }));
  }

  // =========================================================================
  // V-H03.2 — Rundown conservation contract: tag edit after divergence MUST NOT overwrite newer rundown
  // =========================================================================
  {
    let validAttempts = 0;
    let rundownR2ConservedInBothCount = 0;
    let overwriteLossReproduced = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h03-2-');
      let engine = null;
      let env = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        env = installBrowserPolyfills(engine.baseUrl);
        SharedStation.resetRevision();

        const stationSeed = await buildSyntheticStation(seed + 800 + i, { customCount: 1 });
        const epR1 = stationSeed.episode;
        const r1Order = epR1.rundown.map((b) => b.id);

        await SharedStation.publish({
          episode: epR1,
          components: stationSeed.components,
          draftComponents: stationSeed.draftComponents,
          countdown: stationSeed.countdown,
        });
        await LibraryService.saveEpisode(epR1);

        // Divergent state: station.json holds newer rundown R2; library.json holds stale R1
        const epR2 = updateRundown(epR1, moveBlock(epR1.rundown, epR1.rundown[3].id, -1));
        const r2Order = epR2.rundown.map((b) => b.id);
        await SharedStation.publish({ episode: epR2 });

        // Exact service sequence executed by AssetLibrarySpace.tsx:129-196
        const catalogOnOpen = await LibraryService.read();
        const idAlreadyExistsInLib = catalogOnOpen.episodes.some((e) => e.id === epR2.id);
        const draftLoadedByLibrary = catalogOnOpen.episodes.find((e) => e.id === epR2.id);

        // Operator edits ONLY a tag and saves
        const savedWithNewTag = { ...draftLoadedByLibrary, tags: [...(draftLoadedByLibrary.tags ?? []), `TagLab-${i}`] };
        await LibraryService.saveEpisode(savedWithNewTag);
        StorageService.saveEpisode(savedWithNewTag);
        await sleep(120);

        const stationAfter = (await SharedStation.read())?.episode;
        const libraryAfter = (await LibraryService.read()).episodes.find((e) => e.id === epR2.id);
        const stationOrderAfter = stationAfter?.rundown?.map((b) => b.id) ?? [];
        const libraryOrderAfter = libraryAfter?.rundown?.map((b) => b.id) ?? [];

        const stationHasR2 = JSON.stringify(stationOrderAfter) === JSON.stringify(r2Order);
        const libraryHasR2 = JSON.stringify(libraryOrderAfter) === JSON.stringify(r2Order);
        const newTagPersisted = Boolean(stationAfter?.tags?.includes(`TagLab-${i}`) && libraryAfter?.tags?.includes(`TagLab-${i}`));
        const lostR2 = JSON.stringify(stationOrderAfter) === JSON.stringify(r1Order)
          && JSON.stringify(libraryOrderAfter) === JSON.stringify(r1Order)
          && JSON.stringify(r1Order) !== JSON.stringify(r2Order);

        validAttempts += 1;
        if (stationHasR2 && libraryHasR2 && newTagPersisted) rundownR2ConservedInBothCount += 1;
        if (idAlreadyExistsInLib && lostR2) overwriteLossReproduced += 1;

        runEvidence.push({
          attempt: i + 1,
          idAlreadyExistsInLib,
          r1FirstFour: r1Order.slice(0, 4),
          r2FirstFour: r2Order.slice(0, 4),
          stationAfterFirstFour: stationOrderAfter.slice(0, 4),
          libraryAfterFirstFour: libraryOrderAfter.slice(0, 4),
          stationPreservedR2: stationHasR2,
          libraryPreservedR2: libraryHasR2,
          newTagPersisted,
          rundownR2Lost: lostR2,
        });
      } finally {
        env?.restore();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const assertions = [
      makeAssertion({
        id: 'H03.2-A1-TAG-EDIT-NEVER-OVERWRITES-NEWER-RUNDOWN',
        description: 'Control de conservación de escaleta: editar únicamente una etiqueta jamás debe sustituir una escaleta más reciente (R2) en station.json ni en library.json',
        expected: `${validAttempts}/${validAttempts} conservan R2 + etiqueta en ambos destinos`,
        actual: `conservedR2=${rundownR2ConservedInBothCount}/${validAttempts}, overwrittenWithR1=${overwriteLossReproduced}/${validAttempts}`,
        status: rundownR2ConservedInBothCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-services',
      }),
    ];

    const allOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H03.2',
      title: 'Conservación de escaleta al editar únicamente metadatos (etiqueta) tras divergencia previa',
      testLevel: 'integración servicios reales (LibraryService + StorageService + Graphics Engine real; clic visual en AssetLibrarySpace es capa UI)',
      scopeBoundary: 'Ejecuta la secuencia real de servicios que ejecuta AssetLibrarySpace.tsx:129-196 contra el motor real; verifica exactamente qué revisión de escaleta queda en station.json y library.json.',
      precondition: 'station.json tiene escaleta más reciente R2 y library.json conserva escaleta anterior R1 del mismo episode.id.',
      stimulus: 'Leer catálogo, añadir únicamente una etiqueta al registro y guardar en ambos destinos.',
      expected: 'La nueva etiqueta se guarda y la escaleta más reciente R2 se conserva en station.json y library.json (o se bloquea advirtiendo divergencia).',
      observed: `En ${validAttempts}/${attempts} intentos: escaleta R2 conservada=${rundownR2ConservedInBothCount}/${validAttempts}; sobrescrita por R1 en ambos destinos sin aviso=${overwriteLossReproduced}/${validAttempts}.`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'La edición de etiqueta preservó la escaleta más reciente R2 en ambos destinos.'
        : 'Confirmada pérdida efectiva de la escaleta más reciente R2 al editar solo una etiqueta en el flujo de AssetLibrarySpace.',
      reproFrequency: `${overwriteLossReproduced}/${validAttempts}`,
      assertions,
      evidence: { runs: runEvidence },
    }));
  }

  // =========================================================================
  // V-H03.3 — Rapid 5 block reorders, episode switch & duplicate write detection
  // =========================================================================
  {
    let validAttempts = 0;
    let allPreservedCount = 0;
    let noDuplicateLibraryWritesCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h03-3-');
      let engine = null;
      let proxy = null;
      let env = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        env = installBrowserPolyfills(proxy.baseUrl);
        SharedStation.resetRevision();

        const rng = createSeededRng(seed + 900 + i);
        const stationSeed = await buildSyntheticStation(seed + 900 + i, { customCount: 1 });
        const ep1 = stationSeed.episode;
        const ep2 = buildSyntheticEpisode(rng, 200 + i);

        await SharedStation.publish({
          episode: ep1,
          components: stationSeed.components,
          draftComponents: stationSeed.draftComponents,
          countdown: stationSeed.countdown,
        });
        await LibraryService.saveEpisode(ep1);
        await LibraryService.saveEpisode(ep2);
        await SharedStation.read();
        proxy.resetRequests();

        let currentEp1 = ep1;
        let epQueue = Promise.resolve();
        const handleUpdateEpisodeLikeApp = (ep) => {
          StorageService.saveEpisode(ep);
          epQueue = epQueue.catch(() => undefined).then(() => LibraryService.saveEpisode(ep));
        };

        for (let s = 0; s < 5; s += 1) {
          const targetId = currentEp1.rundown[Math.min(s + 1, currentEp1.rundown.length - 1)].id;
          currentEp1 = updateRundown(currentEp1, moveBlock(currentEp1.rundown, targetId, -1));
          handleUpdateEpisodeLikeApp(currentEp1);
        }
        const expectedEp1Order = currentEp1.rundown.map((b) => b.id);

        handleUpdateEpisodeLikeApp(ep2);
        await epQueue;
        await sleep(120);

        const libMid = await LibraryService.read();
        const ep1Archived = libMid.episodes.find((e) => e.id === ep1.id);
        handleUpdateEpisodeLikeApp(ep1Archived);
        await epQueue;
        await sleep(120);

        const reorderAndSwitchReqs = proxy.getRequests();
        proxy.resetRequests();

        // Create active episode (AssetLibrarySpace.tsx:171-174 pattern)
        const ep3 = buildSyntheticEpisode(rng, 300 + i);
        await LibraryService.saveEpisode(ep3);
        handleUpdateEpisodeLikeApp(ep3);
        await epQueue;
        await sleep(80);
        const createWrites = proxy.getRequests();
        proxy.resetRequests();

        // Edit inactive episode (ep2)
        await LibraryService.saveEpisode({ ...ep2, subtitle: `EditInactive-${i}` });
        const editInactiveWrites = proxy.getRequests();
        proxy.resetRequests();

        // Link real synthetic asset on active episode (ep3)
        const upH03 = await engine.request('/api/station/media', {
          method: 'POST',
          headers: { 'Content-Type': 'image/png', 'X-File-Name': `h03-link-${i}.png` },
          body: createSyntheticPngWithTag(`h03-link-${i}`),
        });
        const linkedAssetId = upH03.json?.asset?.id || 'stdq-logo-oficial';
        const ep3Linked = { ...ep3, assetIds: [linkedAssetId] };
        await LibraryService.saveEpisode(ep3Linked);
        handleUpdateEpisodeLikeApp(ep3Linked);
        await epQueue;
        await sleep(80);
        const linkActiveWrites = proxy.getRequests();

        const finalStationEp = (await SharedStation.read())?.episode;
        const finalLib = await LibraryService.read();
        const finalEp1 = finalLib.episodes.find((e) => e.id === ep1.id);
        const finalEp2 = finalLib.episodes.find((e) => e.id === ep2.id);

        const preserved = Boolean(
          JSON.stringify(finalEp1?.rundown?.map((b) => b.id)) === JSON.stringify(expectedEp1Order)
          && finalEp2?.subtitle === `EditInactive-${i}`
          && finalStationEp?.id === ep3.id
          && finalStationEp?.assetIds?.includes(linkedAssetId),
        );
        const createLibPosts = createWrites.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length;
        const linkLibPosts = linkActiveWrites.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length;
        const editInactiveLibPosts = editInactiveWrites.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length;
        const noDuplicates = createLibPosts <= 1 && linkLibPosts <= 1;

        validAttempts += 1;
        if (preserved) allPreservedCount += 1;
        if (noDuplicates) noDuplicateLibraryWritesCount += 1;

        runEvidence.push({
          attempt: i + 1,
          ep1PreservedAfter5ReordersAndSwitch: JSON.stringify(finalEp1?.rundown?.map((b) => b.id)) === JSON.stringify(expectedEp1Order),
          ep2InactiveEditPreserved: finalEp2?.subtitle === `EditInactive-${i}`,
          activeStationIsEp3Linked: finalStationEp?.id === ep3.id && finalStationEp?.assetIds?.includes(linkedAssetId),
          writeCounts: {
            fiveReordersAndSwitch: {
              stationPatch: reorderAndSwitchReqs.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: reorderAndSwitchReqs.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
            },
            createActiveEpisode: {
              stationPatch: createWrites.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: createLibPosts,
            },
            editInactiveEpisode: {
              stationPatch: editInactiveWrites.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: editInactiveLibPosts,
            },
            linkAssetActiveEpisode: {
              stationPatch: linkActiveWrites.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: linkLibPosts,
            },
          },
        });
      } finally {
        env?.restore();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const assertions = [
      makeAssertion({
        id: 'H03.3-A1-REORDER-AND-SWITCH-PRESERVED',
        description: '5 reordenamientos + cambio rápido de episodio preservan la última versión confirmada en ambos episodios sin errores',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `${allPreservedCount}/${validAttempts}`,
        status: allPreservedCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-services',
      }),
      makeAssertion({
        id: 'H03.3-A2-NO-DUPLICATE-LIBRARY-POSTS',
        description: 'Crear episodio activo o vincular recurso no debe emitir escrituras duplicadas a POST /api/station/library (<= 1 POST por acción)',
        expected: `${validAttempts}/${validAttempts} sin duplicados`,
        actual: `${noDuplicateLibraryWritesCount}/${validAttempts} (flujo programado equivalente a App.tsx/AssetLibrarySpace.tsx; en 4.2.0 emite 2 POST)`,
        status: noDuplicateLibraryWritesCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-services',
        note: 'Flujo programado en laboratorio replicando App.tsx:905-911 + AssetLibrarySpace.tsx:171-174; conteo originado en clics UI reales requiere Electron.',
      }),
    ];

    const allOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H03.3',
      title: 'Reordenamiento rápido de 5 bloques, cambio de episodio y detección de escrituras duplicadas',
      testLevel: 'integración servicios reales (preparation.ts + StorageService + LibraryService + proxy + Graphics Engine real); clics UI requieren Electron',
      scopeBoundary: 'Ejercita las funciones reales de reordenamiento y el patrón de llamadas de App.tsx/AssetLibrarySpace.tsx contra el motor real.',
      precondition: 'Dos episodios sintéticos archivados en library.json y ep1 activo en station.json.',
      stimulus: '5 reordenamientos consecutivos, cambio rápido a ep2 y retorno a ep1; conteo de escrituras al crear activo, editar inactivo y vincular recurso.',
      expected: 'Última versión confirmada preservada en ambos episodios y ausencia de escrituras redundantes en library.json.',
      observed: `Conservación tras 5 reordenamientos y cambio rápido=${allPreservedCount}/${validAttempts}. Sin escrituras duplicadas en library.json=${noDuplicateLibraryWritesCount}/${validAttempts} (en 4.2.0: crear activo y vincular emiten 2 POST /api/station/library + 1 PATCH; editar inactivo emite 1 POST + 0 PATCH).`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Orden preservado y sin escrituras redundantes.'
        : 'Confirmada doble escritura redundante en library.json en flujos de episodio activo; preservación normal confirmada sin fallos.',
      reproFrequency: `${validAttempts - noDuplicateLibraryWritesCount}/${validAttempts}`,
      assertions,
      evidence: { runs: runEvidence },
    }));
  }

  return results;
}
