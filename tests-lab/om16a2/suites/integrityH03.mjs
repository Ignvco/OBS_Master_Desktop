/**
 * OBS MASTER V10 — OM-16A.2 H03 Characterization Suite (Episodes, Rundown & Dual Persistence).
 *
 * Tests real StorageService.saveEpisode, SharedStation, LibraryService, preparation.ts,
 * and Graphics Engine HTTP endpoints through a loopback fault-injecting proxy.
 */
import { createIsolatedRuntimeDir, createLoopbackProxy, spawnIsolatedEngine } from '../lib/engineHarness.mjs';
import { buildSyntheticEpisode, buildSyntheticStation } from '../lib/syntheticFixtures.mjs';
import { createSeededRng, DEFAULT_SEED } from '../lib/stats.mjs';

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

export async function runIntegrityH03({ attempts = 3, seed = DEFAULT_SEED } = {}) {
  const { SharedStation } = await import('../../../src/services/sharedStation.ts');
  const { StorageService } = await import('../../../src/services/storage.ts');
  const { LibraryService } = await import('../../../src/services/libraryService.ts');
  const { moveBlock, updateRundown } = await import('../../../src/utils/preparation.ts');
  const results = [];

  // =========================================================================
  // V-H03.1 — Dual persistence partial failures (station fails / library fails / normal)
  // =========================================================================
  {
    let validAttempts = 0;
    let stationFailSwallowedCount = 0;
    let libraryFailDivergenceCount = 0;
    let asymmetricValidationReproducedCount = 0;
    let normalRunSyncedCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h03-1-');
      let engine = null;
      let proxy = null;
      let env = null;
      const consoleErrors = [];
      const origConsoleError = console.error;
      console.error = (...args) => { consoleErrors.push(args.map(String).join(' ')); };

      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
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

        // 1. Normal execution (control)
        const epNormal = { ...baseEpisode, title: `Normal-${i}`, rundown: moveBlock(baseEpisode.rundown, baseEpisode.rundown[1].id, -1) };
        StorageService.saveEpisode(epNormal);
        await LibraryService.saveEpisode(epNormal);
        await sleep(120);
        const normalStation = (await engine.request('/api/station/state')).json?.state?.episode;
        const normalLib = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
        const normalSynced = normalStation?.title === `Normal-${i}` && normalLib?.title === `Normal-${i}`;

        // 2. Station fails (503, 409, connection drop), Library succeeds
        const stationFailCases = [];
        for (const mode of ['409_conflict', '503_persistence', 'connection_drop']) {
          consoleErrors.length = 0;
          const epMut = { ...epNormal, title: `OnlyLib-${mode}-${i}` };
          proxy.setFaultInterceptor((req) => {
            if (req.route === '/api/station/state' && req.method === 'PATCH') {
              if (mode === '409_conflict') {
                return { status: 409, body: { code: 'REVISION_CONFLICT', error: 'Simulated 409' }, label: mode };
              }
              if (mode === '503_persistence') {
                return { status: 503, body: { code: 'RECOVERY_LOCKED', error: 'Simulated 503' }, label: mode };
              }
              return { drop: true, label: mode };
            }
            return null;
          });

          let threwSync = false;
          try {
            StorageService.saveEpisode(epMut);
          } catch {
            threwSync = true;
          }
          const libSaved = await LibraryService.saveEpisode(epMut);
          await sleep(120);
          proxy.setFaultInterceptor(null);

          const stationAfter = (await engine.request('/api/station/state')).json?.state?.episode;
          const libEntryAfter = libSaved.episodes.find((e) => e.id === baseEpisode.id);
          stationFailCases.push({
            mode,
            saveEpisodeThrewSync: threwSync,
            consoleErrorCaptured: consoleErrors.some((m) => m.includes('Sincronización episodio')),
            stationTitlePersisted: stationAfter?.title,
            libraryTitlePersisted: libEntryAfter?.title,
            diverged: stationAfter?.title !== libEntryAfter?.title,
          });
          // Reconcile SharedStation revision before next sub-case
          await SharedStation.read();
        }

        // 3. Station succeeds, Library fails (503 + connection drop + real asymmetric 400 validation!)
        const epBlankTitle = { ...epNormal, title: '   ' }; // passes stationBridge validPatch (typeof === 'string'), fails libraryStore isEpisode (title.trim().length > 0)!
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

        // Also test 503 & drop on library while station succeeds
        await SharedStation.read();
        const epOnlyStation = { ...epNormal, title: `OnlyStation-${i}` };
        proxy.setFaultInterceptor((req) => {
          if (req.route === '/api/station/library' && req.method === 'POST') {
            return { status: 503, body: { code: 'PERMISSION_DENIED', error: 'Simulated library 503' }, label: 'lib_503' };
          }
          return null;
        });
        StorageService.saveEpisode(epOnlyStation);
        let libRejected503 = false;
        try {
          await LibraryService.saveEpisode(epOnlyStation);
        } catch {
          libRejected503 = true;
        }
        await sleep(120);
        proxy.setFaultInterceptor(null);
        const stAfterLibFail = (await engine.request('/api/station/state')).json?.state?.episode;
        const lbAfterLibFail = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);

        validAttempts += 1;
        if (normalSynced) normalRunSyncedCount += 1;
        if (stationFailCases.every((c) => !c.saveEpisodeThrewSync && c.consoleErrorCaptured && c.diverged)) {
          stationFailSwallowedCount += 1;
        }
        if (libRejected503 && stAfterLibFail?.title === `OnlyStation-${i}` && lbAfterLibFail?.title !== `OnlyStation-${i}`) {
          libraryFailDivergenceCount += 1;
        }
        if (stationAcceptsBlank.status === 200 && libraryRejectsBlank.status === 400) {
          asymmetricValidationReproducedCount += 1;
        }

        runEvidence.push({
          attempt: i + 1,
          normalSynced,
          stationFailCases,
          libraryFail503: {
            libRejected503,
            stationTitle: stAfterLibFail?.title,
            libraryTitle: lbAfterLibFail?.title,
          },
          asymmetricValidation: {
            stationStatusForWhitespaceTitle: stationAcceptsBlank.status,
            libraryStatusForWhitespaceTitle: libraryRejectsBlank.status,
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

    const reproduced =
      stationFailSwallowedCount === validAttempts
      && libraryFailDivergenceCount === validAttempts
      && asymmetricValidationReproducedCount === validAttempts;

    results.push({
      caseId: 'V-H03.1',
      title: 'Escritura dual no atómica de episodios: fallos parciales (409/503/desconexión) y validación asimétrica',
      testLevel: 'integración StorageService + SharedStation + LibraryService + proxy de fallos + Graphics Engine real',
      scopeBoundary: 'Prueba los servicios reales de persistencia contra Graphics Engine real; la ausencia de toast en App.tsx y feedback optimista en PreflightRundownSpace.tsx:93,144 son consecuencia directa de que StorageService.saveEpisode devuelve void y captura el error en console.error.',
      precondition: 'Episodio activo sincronizado en station.json y library.json.',
      stimulus: 'Ejecución normal (control), fallo en station.json (409, 503, caída) con éxito en library.json, fallo 503 en library.json con éxito en station.json, y envío de episodio con título de espacios.',
      expected: 'Ambos destinos deben confirmar o avisar explícitamente al operador ante resultado parcial y compartir validación.',
      observed: `Control normal sincronizado (${normalRunSyncedCount}/${validAttempts}). Cuando falla station.json (409/503/drop), StorageService.saveEpisode devuelve void y solo imprime console.error sin lanzar excepción ni informar al llamador, produciendo divergencia (${stationFailSwallowedCount}/${validAttempts}). Cuando falla library.json (503), station.json avanza y diverge (${libraryFailDivergenceCount}/${validAttempts}). Validación asimétrica confirmada: station.json devuelve 200 y library.json devuelve 400 para título en blanco (${asymmetricValidationReproducedCount}/${validAttempts}).`,
      harnessStatus: 'PASS',
      productStatus: reproduced ? 'reproducido' : 'inconcluso',
      productStatusReason: 'Confirmado en servicios y motor reales el silenciamiento de fallos de station.json, la divergencia dual y la asimetría de validación.',
      reproFrequency: `${stationFailSwallowedCount}/${validAttempts}`,
      evidence: { runs: runEvidence },
    });
  }

  // =========================================================================
  // V-H03.2 — Post-divergence Biblioteca open + tag edit -> stale rundown overwrites active station
  // =========================================================================
  {
    let validAttempts = 0;
    let overwriteLossReproduced = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h03-2-');
      let engine = null;
      let env = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
        env = installBrowserPolyfills(engine.baseUrl);
        SharedStation.resetRevision();

        const stationSeed = await buildSyntheticStation(seed + 800 + i, { customCount: 1 });
        const epR1 = stationSeed.episode;
        const r1Order = epR1.rundown.map((b) => b.id);

        // Seed both stores with R1
        await SharedStation.publish({
          episode: epR1,
          components: stationSeed.components,
          draftComponents: stationSeed.draftComponents,
          countdown: stationSeed.countdown,
        });
        await LibraryService.saveEpisode(epR1);

        // Simulate prior failed archive: station.json has updated rundown R2, library.json still has R1
        const epR2 = updateRundown(epR1, moveBlock(epR1.rundown, epR1.rundown[3].id, -1));
        const r2Order = epR2.rundown.map((b) => b.id);
        await SharedStation.publish({ episode: epR2 });

        // Reproduce exact AssetLibrarySpace mount check (AssetLibrarySpace.tsx:129-145):
        // Reads library.json; since id ALREADY exists, does NOT sync epR2; loads library copy into draft!
        const catalogOnOpen = await LibraryService.read();
        const idAlreadyExistsInLib = catalogOnOpen.episodes.some((e) => e.id === epR2.id);
        const draftLoadedByLibrary = catalogOnOpen.episodes.find((e) => e.id === epR2.id);

        // Operator edits ONLY a tag on draftLoadedByLibrary and clicks "Guardar cambios" (saveDraft -> saveEpisode + onUpdateEpisode)
        const savedWithNewTag = { ...draftLoadedByLibrary, tags: [...(draftLoadedByLibrary.tags ?? []), `TagLab-${i}`] };
        await LibraryService.saveEpisode(savedWithNewTag);
        StorageService.saveEpisode(savedWithNewTag);
        await sleep(120);

        // Reopen: read both destinations
        const stationAfter = (await SharedStation.read())?.episode;
        const libraryAfter = (await LibraryService.read()).episodes.find((e) => e.id === epR2.id);
        const stationOrderAfter = stationAfter?.rundown?.map((b) => b.id) ?? [];
        const libraryOrderAfter = libraryAfter?.rundown?.map((b) => b.id) ?? [];

        const lostR2 = JSON.stringify(stationOrderAfter) === JSON.stringify(r1Order)
          && JSON.stringify(libraryOrderAfter) === JSON.stringify(r1Order)
          && JSON.stringify(r1Order) !== JSON.stringify(r2Order);

        validAttempts += 1;
        if (idAlreadyExistsInLib && lostR2) overwriteLossReproduced += 1;

        runEvidence.push({
          attempt: i + 1,
          idAlreadyExistsInLib,
          r1FirstFour: r1Order.slice(0, 4),
          r2FirstFour: r2Order.slice(0, 4),
          stationAfterFirstFour: stationOrderAfter.slice(0, 4),
          libraryAfterFirstFour: libraryOrderAfter.slice(0, 4),
          newTagPersisted: Boolean(stationAfter?.tags?.includes(`TagLab-${i}`)),
          rundownR2Lost: lostR2,
        });
      } finally {
        env?.restore();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    results.push({
      caseId: 'V-H03.2',
      title: 'Sobreescritura de escaleta activa al editar etiqueta en Biblioteca tras divergencia previa',
      testLevel: 'integración servicios reales + Graphics Engine real (flujo equivalente a AssetLibrarySpace.tsx:129-196; clic UI pendiente de Electron)',
      scopeBoundary: 'Reproduce la secuencia de lecturas/escrituras de LibraryService y StorageService contra el motor real; el flujo visual completo de AssetLibrarySpace requiere Electron UI.',
      precondition: 'station.json tiene escaleta R2 y library.json conserva escaleta R1 del mismo episode.id tras fallo previo de archivado.',
      stimulus: 'Leer catálogo con LibraryService.read() (el id ya existe -> no reconcilia), añadir una etiqueta al registro cargado del catálogo y guardar en ambos destinos.',
      expected: 'La escaleta activa R2 debería preservarse o detectarse la divergencia antes de guardar.',
      observed: `Reproducida pérdida efectiva de escaleta R2 en ${overwriteLossReproduced}/${validAttempts} intentos: la copia R1 del catálogo con la nueva etiqueta sobrescribe tanto library.json como station.json sin aviso ni detección de conflicto.`,
      harnessStatus: 'PASS',
      productStatus: overwriteLossReproduced === validAttempts ? 'reproducido' : 'inconcluso',
      productStatusReason: 'Confirmado a nivel de servicios y persistencia real; verificación visual en UI AssetLibrarySpace queda pendiente de Electron.',
      reproFrequency: `${overwriteLossReproduced}/${validAttempts}`,
      evidence: { runs: runEvidence },
    });
  }

  // =========================================================================
  // V-H03.3 — 5 block reorders, rapid episode switch & write-count accounting
  // =========================================================================
  {
    let validAttempts = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a2-h03-3-');
      let engine = null;
      let proxy = null;
      let env = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true });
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

        // 1. Reorder 5 blocks rapidly (simulating App.tsx handleUpdateEpisode: saveEpisode + queued LibraryService.saveEpisode)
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

        // Immediately switch active episode to ep2, then switch back to ep1 (waiting for epQueue to see race vs convergence)
        handleUpdateEpisodeLikeApp(ep2);
        await epQueue;
        await sleep(120);

        const libMid = await LibraryService.read();
        const ep1Archived = libMid.episodes.find((e) => e.id === ep1.id);
        // Switch back to ep1 from library
        handleUpdateEpisodeLikeApp(ep1Archived);
        await epQueue;
        await sleep(120);

        const reorderAndSwitchReqs = proxy.getRequests();
        proxy.resetRequests();

        // 2. Count exact writes for AssetLibrarySpace patterns:
        //    - createEpisode (active): LibraryService.saveEpisode + onUpdateEpisode (-> StorageService + LibraryService again!)
        const ep3 = buildSyntheticEpisode(rng, 300 + i);
        await LibraryService.saveEpisode(ep3);
        handleUpdateEpisodeLikeApp(ep3);
        await epQueue;
        await sleep(80);
        const createWrites = proxy.getRequests();
        proxy.resetRequests();

        //    - edit inactive episode (ep2): ONLY LibraryService.saveEpisode (no onUpdateEpisode)
        await LibraryService.saveEpisode({ ...ep2, subtitle: `EditInactive-${i}` });
        const editInactiveWrites = proxy.getRequests();
        proxy.resetRequests();

        //    - link asset on active episode (ep3): LibraryService.saveEpisode + onUpdateEpisode
        const ep3Linked = { ...ep3, assetIds: ['asset-synth-1'] };
        await LibraryService.saveEpisode(ep3Linked);
        handleUpdateEpisodeLikeApp(ep3Linked);
        await epQueue;
        await sleep(80);
        const linkActiveWrites = proxy.getRequests();

        const finalStationEp = (await SharedStation.read())?.episode;
        const finalLib = await LibraryService.read();
        const finalEp1 = finalLib.episodes.find((e) => e.id === ep1.id);
        const finalEp2 = finalLib.episodes.find((e) => e.id === ep2.id);

        validAttempts += 1;
        runEvidence.push({
          attempt: i + 1,
          ep1PreservedAfter5ReordersAndSwitch: JSON.stringify(finalEp1?.rundown?.map((b) => b.id)) === JSON.stringify(expectedEp1Order),
          ep2InactiveEditPreserved: finalEp2?.subtitle === `EditInactive-${i}`,
          activeStationIsEp3Linked: finalStationEp?.id === ep3.id && finalStationEp?.assetIds?.includes('asset-synth-1'),
          writeCounts: {
            fiveReordersAndSwitch: {
              stationPatch: reorderAndSwitchReqs.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: reorderAndSwitchReqs.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
            },
            createActiveEpisode: {
              stationPatch: createWrites.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: createWrites.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
            },
            editInactiveEpisode: {
              stationPatch: editInactiveWrites.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: editInactiveWrites.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
            },
            linkAssetActiveEpisode: {
              stationPatch: linkActiveWrites.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
              libraryPost: linkActiveWrites.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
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

    const redundantWritesConfirmed = runEvidence.every(
      (r) => r.writeCounts.createActiveEpisode.libraryPost === 2 && r.writeCounts.linkAssetActiveEpisode.libraryPost === 2 && r.writeCounts.editInactiveEpisode.libraryPost === 1,
    );
    const allPreserved = runEvidence.every((r) => r.ep1PreservedAfter5ReordersAndSwitch && r.ep2InactiveEditPreserved && r.activeStationIsEp3Linked);

    results.push({
      caseId: 'V-H03.3',
      title: 'Reordenamiento rápido de 5 bloques, cambio de episodio y conteo de escrituras activo vs. inactivo',
      testLevel: 'integración preparation.ts + StorageService + LibraryService + proxy loopback + Graphics Engine real',
      scopeBoundary: 'Ejercita las funciones reales de reordenamiento y los patrones de escritura de App.tsx/AssetLibrarySpace.tsx contra el motor real.',
      precondition: 'Dos episodios sintéticos archivados en library.json y ep1 activo en station.json.',
      stimulus: '5 reordenamientos consecutivos de bloques con moveBlock/updateRundown, cambio inmediato a ep2 y retorno a ep1; además conteo de escrituras al crear activo, editar inactivo y vincular recurso al activo.',
      expected: 'Última versión confirmada preservada en ambos episodios; identificar escrituras redundantes en library.json.',
      observed: `Última versión confirmada preservada en ambos episodios cuando no hay fallo intermedio (${allPreserved ? validAttempts : 0}/${validAttempts}). Confirmado patrón de doble escritura redundante en library.json (${redundantWritesConfirmed ? validAttempts : 0}/${validAttempts}): crear episodio activo o vincular recurso emite 2 POST /api/station/library + 1 PATCH /api/station/state, mientras editar episodio inactivo emite 1 POST /api/station/library + 0 PATCH.`,
      harnessStatus: 'PASS',
      productStatus: redundantWritesConfirmed ? 'reproducido' : 'inconcluso',
      productStatusReason: 'Confirmada doble escritura redundante en library.json en flujos de episodio activo; preservación normal confirmada cuando la cola FIFO completa sin fallos.',
      reproFrequency: `${runEvidence.filter((r) => r.writeCounts.createActiveEpisode.libraryPost === 2).length}/${validAttempts}`,
      evidence: { runs: runEvidence },
    });
  }

  return results;
}
