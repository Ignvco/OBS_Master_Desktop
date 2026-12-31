/**
 * OBS MASTER V10 — OM-16B.3 Hardened H03 Suite (Episode & Rundown Integrity Contracts).
 *
 * Evaluates strict regression properties for OM-16B.3 (H03.1 + H03.2) and keeps H03.3 separate:
 * - V-H03.1 (6 mandatory assertions):
 *   1. Normal save + full engine restart/reload verifying exact title, rundown, and unedited fields + telemetry (requests, disk writes, latency).
 *   2. Station failures (409 REVISION_CONFLICT, 503 persistence, connection drop) -> observable error, queue remains usable, zero silent divergence.
 *   3. Catalog failures (real library.json EISDIR persistence fault on coordinated save + 503/drop on direct catalog save) -> no false success, explicit partial persistence exposure, reconciliation on retry & restart.
 *   4. Lost response after server commit (proxy dropAfterUpstream) -> client re-reads and reconciles without duplication or data loss.
 *   5. Crash/interruption between separate writes (.episode-sync-journal.json) -> restart recovers pending catalog mirror safely AND never overwrites a newer station.json revision.
 *   6. Symmetric validation -> empty & whitespace-only titles rejected with 400 by BOTH PATCH /api/station/state and POST /api/station/library with zero mutation.
 * - V-H03.2 (3 mandatory assertions):
 *   1. Reference case: library holds R1, station holds R2 (reordered blocks); editing ONLY a tag preserves complete R2 (IDs, order, content, times, unedited fields) + new tag in BOTH stores after engine restart.
 *   2. Concurrent same-field conflict (409 EPISODE_CONFLICT preserving operator intent & confirmed state) + episode switch / out-of-order stale write protection (zero cross-ID copy or overwrite of newer revision).
 *   3. Archived/inactive episode edit leaves active station episode untouched + legitimate rundown reorder from Preparación persists across restart.
 * - V-H03.3 preserved untouched (out of scope for OM-16B.3).
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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

function rundownSignature(rundown) {
  return JSON.stringify((rundown ?? []).map((b) => ({
    id: b.id,
    order: b.order,
    title: b.title,
    timePlanned: b.timePlanned,
    durationSeconds: b.durationSeconds,
    obsSceneTarget: b.obsSceneTarget,
    notes: b.notes,
    status: b.status,
  })));
}

function diskIoDelta(before, after) {
  if (!before || !after) return null;
  return {
    physicalAtomicWrites: (after.physicalAtomicWrites ?? 0) - (before.physicalAtomicWrites ?? 0),
    totalFsyncCalls: (after.totalFsyncCalls ?? 0) - (before.totalFsyncCalls ?? 0),
    bytesWritten: (after.bytesWritten ?? 0) - (before.bytesWritten ?? 0),
  };
}

export async function runIntegrityH03({ attempts = 3, seed = DEFAULT_SEED, buildRoot = null, cases = null, electronResults = null } = {}) {
  const wantCase = (id) => !cases || cases.includes(id.toUpperCase());
  const servicesRoot = buildRoot ? path.resolve(buildRoot) : path.resolve(import.meta.dirname, '../../..');
  const importTarget = (rel) => import(pathToFileURL(path.join(servicesRoot, rel)).href);

  const { SharedStation } = await importTarget('src/services/sharedStation.ts');
  const { StorageService } = await importTarget('src/services/storage.ts');
  const { LibraryService } = await importTarget('src/services/libraryService.ts');
  const { moveBlock, updateRundown } = await importTarget('src/utils/preparation.ts');
  const libraryCatalogMod = await importTarget('src/utils/libraryCatalog.ts');
  const diffEpisodeFields = typeof libraryCatalogMod.diffEpisodeFields === 'function'
    ? libraryCatalogMod.diffEpisodeFields
    : null;

  /**
   * Executes the target version's real production active-episode save flow:
   * - On OM-16B.3+, StorageService.saveEpisode returns a Promise performing the coordinated station+library save.
   * - On legacy 4.2.0 (74d47ce7), StorageService.saveEpisode returns void (fire-and-forget PATCH) and App.tsx
   *   subsequently calls LibraryService.saveEpisode separately.
   */
  const saveActiveEpisodeProduction = async (episode, options = undefined) => {
    const t0 = process.hrtime.bigint();
    const ret = StorageService.saveEpisode(episode, options);
    const returnedPromise = Boolean(ret && typeof ret.then === 'function');
    if (returnedPromise) {
      const result = await ret;
      const elapsedMs = Number((Number(process.hrtime.bigint() - t0) / 1e6).toFixed(3));
      return { coordinated: true, returnedPromise: true, result, elapsedMs };
    }
    const lib = await LibraryService.saveEpisode(episode);
    await sleep(120);
    const elapsedMs = Number((Number(process.hrtime.bigint() - t0) / 1e6).toFixed(3));
    return { coordinated: false, returnedPromise: false, result: { library: lib }, elapsedMs };
  };

  const results = [];

  // =========================================================================
  // V-H03.1 — Coordinated dual persistence, fault observability, lost response, crash recovery & symmetric validation
  // =========================================================================
  if (wantCase('V-H03.1')) {
    let validAttempts = 0;
    let normalSyncedAndReloadedCount = 0;
    let stationFailObservableCount = 0;
    let libraryFailObservableAndRecoverableCount = 0;
    let lostResponseReconciledCount = 0;
    let crashBetweenWritesRecoverableCount = 0;
    let symmetricValidationCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16b3-h03-1-');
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

        // -------------------------------------------------------------------
        // 1. Normal control save + full engine restart/reload + telemetry
        // -------------------------------------------------------------------
        proxy.resetRequests();
        const ioBeforeNormal = await engine.readDiskIoSnapshot();
        const epNormal = {
          ...baseEpisode,
          title: `Normal-${i}`,
          subtitle: `SubNormal-${i}`,
          rundown: moveBlock(baseEpisode.rundown, baseEpisode.rundown[1].id, -1),
        };
        const normalSaveMeta = await saveActiveEpisodeProduction(epNormal, {
          baseEpisode,
          changedFields: diffEpisodeFields ? diffEpisodeFields(baseEpisode, epNormal) : ['title', 'subtitle', 'rundown'],
        });
        const ioAfterNormal = await engine.readDiskIoSnapshot();
        const normalReqs = proxy.getRequests().filter((r) => r.method === 'PATCH' || r.method === 'POST');
        const normalStationSnap = (await engine.request('/api/station/state')).json;
        const normalLibSnap = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);

        // Restart engine to confirm durable reload of both stores
        await proxy.close();
        proxy = null;
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        env.restore();
        env = installBrowserPolyfills(proxy.baseUrl);
        SharedStation.resetRevision();

        const reloadedStationSnap = (await engine.request('/api/station/state')).json;
        const reloadedStationEp = reloadedStationSnap?.state?.episode;
        const reloadedLibEp = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
        await SharedStation.read();

        const normalSynced = Boolean(
          normalStationSnap?.state?.episode?.title === `Normal-${i}`
          && normalLibSnap?.title === `Normal-${i}`
          && reloadedStationEp?.title === `Normal-${i}`
          && reloadedStationEp?.subtitle === `SubNormal-${i}`
          && reloadedLibEp?.title === `Normal-${i}`
          && reloadedLibEp?.subtitle === `SubNormal-${i}`
          && rundownSignature(reloadedStationEp?.rundown) === rundownSignature(epNormal.rundown)
          && rundownSignature(reloadedLibEp?.rundown) === rundownSignature(epNormal.rundown),
        );

        // -------------------------------------------------------------------
        // 2. Station failure (409 conflict, 503 persistence, connection drop) -> observable error, queue usable, no silent divergence
        // -------------------------------------------------------------------
        const stationFailCases = [];
        let lastConfirmedEp = reloadedStationEp;
        for (const mode of ['409_conflict', '503_persistence', 'connection_drop']) {
          consoleErrors.length = 0;
          await SharedStation.read();
          const epFail = { ...lastConfirmedEp, title: `FailStation-${mode}-${i}` };
          proxy.setFaultInterceptor((req) => {
            if (req.route === '/api/station/state' && req.method === 'PATCH') {
              if (mode === '409_conflict') return { status: 409, body: { code: 'REVISION_CONFLICT', error: 'Simulated 409' }, label: mode };
              if (mode === '503_persistence') return { status: 503, body: { code: 'RECOVERY_LOCKED', error: 'Simulated 503' }, label: mode };
              return { drop: true, label: mode };
            }
            return null;
          });

          let surfacedError = false;
          let returnedPromise = false;
          let errorMessage = null;
          try {
            const res = await saveActiveEpisodeProduction(epFail, {
              baseEpisode: lastConfirmedEp,
              changedFields: ['title'],
            });
            returnedPromise = res.returnedPromise;
          } catch (err) {
            returnedPromise = true;
            surfacedError = true;
            errorMessage = err instanceof Error ? err.message : String(err);
          }
          proxy.setFaultInterceptor(null);

          const stAfterFail = (await engine.request('/api/station/state')).json?.state?.episode;
          const libAfterFail = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
          const diverged = stAfterFail?.title !== libAfterFail?.title;

          // Verify queue is NOT poisoned after error: reconcile/read & perform a valid follow-up save!
          await SharedStation.read();
          const epRecovery = { ...lastConfirmedEp, title: `QueueRecovered-${mode}-${i}` };
          let queueRecovered = false;
          try {
            await saveActiveEpisodeProduction(epRecovery, {
              baseEpisode: lastConfirmedEp,
              changedFields: ['title'],
            });
            const stRec = (await engine.request('/api/station/state')).json?.state?.episode;
            const libRec = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
            queueRecovered = stRec?.title === epRecovery.title && libRec?.title === epRecovery.title;
            if (queueRecovered) lastConfirmedEp = stRec;
          } catch {
            queueRecovered = false;
          }

          stationFailCases.push({
            mode,
            returnedPromise,
            surfacedError,
            errorMessage,
            consoleErrorSwallowed: consoleErrors.some((m) => m.includes('Sincronización episodio')),
            stationTitleAfterFail: stAfterFail?.title ?? null,
            libraryTitleAfterFail: libAfterFail?.title ?? null,
            diverged,
            queueRecovered,
            ok: returnedPromise && surfacedError && !diverged && queueRecovered,
          });
        }

        // -------------------------------------------------------------------
        // 3. Catalog failure:
        //    (a) Real library.json persistence failure (EISDIR on library.json) during coordinated save -> no false success + partial persistence exposed + retry & restart recovery!
        //    (b) HTTP 503 and connection drop on direct POST /api/station/library (inactive episode) -> observable rejection, zero corruption.
        // -------------------------------------------------------------------
        await SharedStation.read();
        const libPath = path.join(dirs.dataDir, 'library.json');
        const libBackupBytes = fs.readFileSync(libPath);
        const epPartial = { ...lastConfirmedEp, title: `PartialLibFail-${i}` };

        // Replace library.json with a directory so ONLY library.json rename fails deterministically with EISDIR
        fs.rmSync(libPath, { force: true });
        fs.mkdirSync(libPath);

        let partialRejected = false;
        let partialCode = null;
        try {
          await saveActiveEpisodeProduction(epPartial, {
            baseEpisode: lastConfirmedEp,
            changedFields: ['title'],
          });
        } catch (err) {
          partialRejected = true;
          partialCode = err?.code ?? null;
        }

        // Restore valid library.json (still holding old title) before inspecting & reconciling
        fs.rmSync(libPath, { recursive: true, force: true });
        fs.writeFileSync(libPath, libBackupBytes);

        const stDuringPartial = (await engine.request('/api/station/state')).json;
        const partialDetectedInState = Boolean(stDuringPartial?.episodeSync?.diverged || stDuringPartial?.state?._episodeSync?.diverged);
        const journalPath = path.join(dirs.dataDir, '.episode-sync-journal.json');
        const journalCreatedOnPartial = fs.existsSync(journalPath);

        // Reconcile explicitly via POST /api/station/library { action: 'episode.reconcile' } (or retry)
        let reconciledViaAction = false;
        const recRes = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'episode.reconcile' }),
        });
        if (recRes.status === 200) {
          const libRecEp = recRes.json?.library?.episodes?.find((e) => e.id === baseEpisode.id);
          const stRecCheck = (await engine.request('/api/station/state')).json;
          reconciledViaAction = Boolean(
            libRecEp?.title === epPartial.title
            && stRecCheck?.state?.episode?.title === epPartial.title
            && !fs.existsSync(journalPath),
          );
          if (reconciledViaAction) lastConfirmedEp = stRecCheck.state.episode;
        }

        // Also verify direct POST /api/station/library 503 & drop reject cleanly
        const directLibFailModes = [];
        for (const mode of ['503_persistence', 'connection_drop']) {
          proxy.setFaultInterceptor((req) => {
            if (req.route === '/api/station/library' && req.method === 'POST') {
              if (mode === '503_persistence') return { status: 503, body: { code: 'PERMISSION_DENIED', error: 'Simulated library 503' }, label: mode };
              return { drop: true, label: mode };
            }
            return null;
          });
          let directRejected = false;
          try {
            await LibraryService.saveEpisode({ ...lastConfirmedEp, id: `ep-inactive-fail-${mode}-${i}`, title: `InactiveFail-${mode}` });
          } catch {
            directRejected = true;
          }
          proxy.setFaultInterceptor(null);
          directLibFailModes.push({ mode, directRejected });
        }

        const libraryFailOk = Boolean(
          partialRejected
          && (partialCode === 'PARTIAL_PERSISTENCE' || partialDetectedInState)
          && journalCreatedOnPartial
          && reconciledViaAction
          && directLibFailModes.every((m) => m.directRejected),
        );

        // -------------------------------------------------------------------
        // 4. Lost response AFTER server committed (proxy dropAfterUpstream) -> re-read & reconcile without duplication or loss
        // -------------------------------------------------------------------
        await SharedStation.read();
        proxy.resetRequests();
        const epLostResp = { ...lastConfirmedEp, title: `LostResp-${i}` };
        const revBeforeLost = (await engine.request('/api/station/state')).json?.revision ?? 0;
        proxy.setFaultInterceptor((req) => {
          if (req.route === '/api/station/state' && req.method === 'PATCH') {
            proxy.setFaultInterceptor(null);
            return { dropAfterUpstream: true, label: 'DROP_AFTER_COMMIT' };
          }
          return null;
        });

        let lostRespResolvedOk = false;
        let lostRespReconciledFlag = false;
        try {
          const r = await saveActiveEpisodeProduction(epLostResp, {
            baseEpisode: lastConfirmedEp,
            changedFields: ['title'],
          });
          lostRespResolvedOk = Boolean(r.coordinated && r.result?.ok);
          lostRespReconciledFlag = Boolean(r.result?.reconciledAfterLostResponse);
        } catch {
          lostRespResolvedOk = false;
        }
        proxy.setFaultInterceptor(null);

        const stAfterLost = (await engine.request('/api/station/state')).json;
        const libAfterLost = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id);
        const patchReqsLost = proxy.getRequests().filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length;
        const lostRespOk = Boolean(
          lostRespResolvedOk
          && lostRespReconciledFlag
          && patchReqsLost === 1
          && stAfterLost?.revision === revBeforeLost + 1
          && stAfterLost?.state?.episode?.title === epLostResp.title
          && libAfterLost?.title === epLostResp.title,
        );
        if (stAfterLost?.state?.episode) lastConfirmedEp = stAfterLost.state.episode;

        // -------------------------------------------------------------------
        // 5. Crash/interruption between separate writes (.episode-sync-journal.json):
        //    (a) Crash after station commit before library commit -> restart recovers library safely.
        //    (b) Newer station update exists after crash -> restart NEVER overwrites newer station revision with stale journal!
        // -------------------------------------------------------------------
        // (a) Simulate crash right after station.json committed rev N while library.json is still at old title
        const crashDirsA = createIsolatedRuntimeDir(`om16b3-crashA-${i}-`);
        let crashAOk = false;
        let crashBOk = false;
        let crashEng = null;
        try {
          crashEng = await spawnIsolatedEngine({ dataDir: crashDirsA.dataDir, keepDir: true, buildRoot });
          const epV1 = { ...baseEpisode, title: `CrashV1-${i}` };
          const epV2 = { ...baseEpisode, title: `CrashV2-${i}`, tags: ['CrashTagV2'] };
          await crashEng.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ episode: epV1 }),
          });
          await crashEng.request('/api/station/library', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'episode.save', episode: epV1 }),
          });
          // Commit V2 ONLY to station.json, leaving library.json at V1 + pending .episode-sync-journal.json
          const stV2Res = await crashEng.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ episode: epV2 }),
          });
          const v2Rev = stV2Res.json?.revision;
          const v2Epoch = stV2Res.json?.epoch;
          await crashEng.stop();
          crashEng = null;

          fs.writeFileSync(
            path.join(crashDirsA.dataDir, '.episode-sync-journal.json'),
            JSON.stringify({
              version: 1,
              txId: `crash-tx-a-${i}`,
              stage: 'LIBRARY_PENDING',
              episodeId: epV2.id,
              stationRevision: v2Rev,
              stationEpoch: v2Epoch,
              targetEpisode: epV2,
              createdAt: new Date().toISOString(),
            }),
          );

          // Restart -> automatic recovery must reconcile library.json to V2 and remove journal
          crashEng = await spawnIsolatedEngine({ dataDir: crashDirsA.dataDir, keepDir: true, buildRoot });
          const stAfterCrashA = (await crashEng.request('/api/station/state')).json?.state?.episode;
          const libAfterCrashA = (await crashEng.request('/api/station/library')).json?.library?.episodes?.find((e) => e.id === epV2.id);
          crashAOk = Boolean(
            stAfterCrashA?.title === epV2.title
            && libAfterCrashA?.title === epV2.title
            && libAfterCrashA?.tags?.includes('CrashTagV2')
            && !fs.existsSync(path.join(crashDirsA.dataDir, '.episode-sync-journal.json')),
          );

          // (b) Newer station update V3 exists while a stale journal still references older V2!
          const epV3 = { ...epV2, title: `CrashNewerV3-${i}`, tags: ['CrashTagV3'] };
          await crashEng.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ episode: epV3 }),
          });
          await crashEng.request('/api/station/library', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'episode.save', episode: epV3 }),
          });
          await crashEng.stop();
          crashEng = null;

          // Inject stale journal referencing old v2Rev/epV2
          fs.writeFileSync(
            path.join(crashDirsA.dataDir, '.episode-sync-journal.json'),
            JSON.stringify({
              version: 1,
              txId: `crash-tx-stale-${i}`,
              stage: 'LIBRARY_PENDING',
              episodeId: epV2.id,
              stationRevision: v2Rev,
              stationEpoch: v2Epoch,
              targetEpisode: epV2,
              createdAt: new Date().toISOString(),
            }),
          );

          crashEng = await spawnIsolatedEngine({ dataDir: crashDirsA.dataDir, keepDir: true, buildRoot });
          const stAfterCrashB = (await crashEng.request('/api/station/state')).json?.state?.episode;
          const libAfterCrashB = (await crashEng.request('/api/station/library')).json?.library?.episodes?.find((e) => e.id === epV3.id);
          crashBOk = Boolean(
            stAfterCrashB?.title === epV3.title
            && libAfterCrashB?.title === epV3.title
            && !fs.existsSync(path.join(crashDirsA.dataDir, '.episode-sync-journal.json')),
          );
          await crashEng.stop();
          crashEng = null;
        } finally {
          if (crashEng) await crashEng.stop();
          crashDirsA.cleanup();
        }
        const crashBetweenWritesOk = crashAOk && crashBOk;

        // -------------------------------------------------------------------
        // 6. Symmetric validation: empty & whitespace-only title rejected with 400 by BOTH endpoints with zero mutation
        // -------------------------------------------------------------------
        const revBeforeBlank = (await engine.request('/api/station/state')).json?.revision;
        const titleBeforeBlank = (await engine.request('/api/station/state')).json?.state?.episode?.title;
        const libTitleBeforeBlank = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id)?.title;

        const blankChecks = [];
        for (const badTitle of ['', '   ', '\t\n ']) {
          const epBad = { ...lastConfirmedEp, title: badTitle };
          const stRes = await engine.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ episode: epBad }),
          });
          const libRes = await engine.request('/api/station/library', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'episode.save', episode: epBad }),
          });
          blankChecks.push({ badTitle: JSON.stringify(badTitle), stationStatus: stRes.status, libraryStatus: libRes.status });
        }
        const revAfterBlank = (await engine.request('/api/station/state')).json?.revision;
        const titleAfterBlank = (await engine.request('/api/station/state')).json?.state?.episode?.title;
        const libTitleAfterBlank = (await LibraryService.read()).episodes.find((e) => e.id === baseEpisode.id)?.title;
        const validationSymmetric = blankChecks.every((c) => c.stationStatus === 400 && c.libraryStatus === 400)
          && revAfterBlank === revBeforeBlank
          && titleAfterBlank === titleBeforeBlank
          && libTitleAfterBlank === libTitleBeforeBlank;

        validAttempts += 1;
        if (normalSynced) normalSyncedAndReloadedCount += 1;
        if (stationFailCases.every((c) => c.ok)) stationFailObservableCount += 1;
        if (libraryFailOk) libraryFailObservableAndRecoverableCount += 1;
        if (lostRespOk) lostResponseReconciledCount += 1;
        if (crashBetweenWritesOk) crashBetweenWritesRecoverableCount += 1;
        if (validationSymmetric) symmetricValidationCount += 1;

        runEvidence.push({
          attempt: i + 1,
          normalControl: {
            syncedAndReloaded: normalSynced,
            coordinated: normalSaveMeta.coordinated,
            saveLatencyMs: normalSaveMeta.elapsedMs,
            httpWriteRequests: normalReqs.length,
            stationPatchCount: normalReqs.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
            libraryPostCount: normalReqs.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
            diskIoDelta: diskIoDelta(ioBeforeNormal, ioAfterNormal),
          },
          stationFailCases,
          libraryFail: {
            partialRejected,
            partialCode,
            partialDetectedInState,
            journalCreatedOnPartial,
            reconciledViaAction,
            directLibFailModes,
            ok: libraryFailOk,
          },
          lostResponse: {
            resolvedOk: lostRespResolvedOk,
            reconciledAfterLostResponse: lostRespReconciledFlag,
            patchReqsSent: patchReqsLost,
            revBefore: revBeforeLost,
            revAfter: stAfterLost?.revision ?? null,
            ok: lostRespOk,
          },
          crashBetweenWrites: {
            recoverPendingLibraryOk: crashAOk,
            protectNewerStationOk: crashBOk,
            ok: crashBetweenWritesOk,
          },
          symmetricValidation: {
            checks: blankChecks,
            revisionUnchanged: revAfterBlank === revBeforeBlank,
            titlesUnchanged: titleAfterBlank === titleBeforeBlank && libTitleAfterBlank === libTitleBeforeBlank,
            ok: validationSymmetric,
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

    const uiH031 = electronResults?.cases?.H03_1 ?? null;
    const sufficientAttempts = validAttempts === attempts && validAttempts >= 1;

    const assertions = [
      makeAssertion({
        id: 'H03.1-A1-NORMAL-CONTROL-SYNCED-AND-RELOAD',
        description: 'Guardado normal y recarga tras reinicio: station.json y library.json persisten título, subtítulo y escaleta idénticos sin alteraciones colaterales',
        expected: `${attempts}/${attempts}`,
        actual: `${normalSyncedAndReloadedCount}/${validAttempts}`,
        status: (sufficientAttempts && normalSyncedAndReloadedCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-restart',
      }),
      makeAssertion({
        id: 'H03.1-A2-STATION-FAIL-NO-SILENT-DIVERGENCE',
        description: 'Ante fallo de estación (409, 503 o pérdida de conexión): error observable propagado, cola reutilizable tras el error y cero divergencia silenciosa',
        expected: `${attempts}/${attempts}`,
        actual: `${stationFailObservableCount}/${validAttempts}`,
        status: (sufficientAttempts && stationFailObservableCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-fault',
      }),
      makeAssertion({
        id: 'H03.1-A3-LIBRARY-FAIL-OBSERVABLE-AND-RECOVERABLE',
        description: 'Ante fallo real de catálogo (EISDIR en library.json, 503 o caída): sin éxito falso, persistencia parcial detectada y reconciliación segura verificada',
        expected: `${attempts}/${attempts}`,
        actual: `${libraryFailObservableAndRecoverableCount}/${validAttempts}`,
        status: (sufficientAttempts && libraryFailObservableAndRecoverableCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-fault',
      }),
      makeAssertion({
        id: 'H03.1-A4-LOST-RESPONSE-RECONCILED',
        description: 'Respuesta perdida después de escribir (dropAfterUpstream): relectura y reconciliación sin duplicación ni pérdida de cambios',
        expected: `${attempts}/${attempts}`,
        actual: `${lostResponseReconciledCount}/${validAttempts}`,
        status: (sufficientAttempts && lostResponseReconciledCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-network-fault',
      }),
      makeAssertion({
        id: 'H03.1-A5-CRASH-BETWEEN-WRITES-RECOVERABLE',
        description: 'Interrupción entre escrituras separadas: arranque recupera el catálogo pendiente sin sobrescribir una revisión posterior más reciente',
        expected: `${attempts}/${attempts}`,
        actual: `${crashBetweenWritesRecoverableCount}/${validAttempts}`,
        status: (sufficientAttempts && crashBetweenWritesRecoverableCount === attempts) ? 'PASS' : 'FAIL',
        level: 'process-restart-recovery',
      }),
      makeAssertion({
        id: 'H03.1-A6-SYMMETRIC-VALIDATION-WHITESPACE-TITLE',
        description: 'Título vacío o compuesto solo por espacios rechazado con 400 por estación y catálogo sin mutar estado, revisión ni archivos',
        expected: `${attempts}/${attempts} (400 === 400 sin mutación)`,
        actual: `${symmetricValidationCount}/${validAttempts}`,
        status: (sufficientAttempts && symmetricValidationCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-http',
      }),
    ];

    const allOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H03.1',
      title: 'Guardado coherente, observable y recuperable de episodios (fallos parciales, respuesta perdida, interrupción y validación simétrica)',
      testLevel: uiH031?.executed
        ? 'servicios reales + motor compilado + proxy de fallos + UI Electron 45.8.1 sandboxed'
        : 'servicios reales (StorageService + SharedStation + LibraryService) + motor compilado + proxy de fallos',
      scopeBoundary: uiH031?.executed
        ? 'Cobertura de motor/servicios (6 aserciones × 3 intentos) complementada con prueba UI real en Electron sandboxed (fallo 503, alerta visible, borrador conservado y reintento).'
        : 'Cobertura de motor y servicios (6 aserciones × 3 intentos); la interacción en pantalla de Biblioteca requiere Electron.',
      precondition: 'Episodio activo sincronizado en station.json y library.json sobre STDQ_DATA_DIR aislado.',
      stimulus: 'Control normal + reinicio; fallo estación (409/503/drop); fallo catálogo (EISDIR/503/drop) + reconciliación; respuesta perdida post-commit; interrupción entre archivos + protección de versión más reciente; título vacío/espacios.',
      expected: 'Persistencia coherente, fallos observables sin éxito falso, reconciliación segura ante respuesta perdida e interrupción, y validación simétrica 400/400.',
      observed: allOk
        ? `Propiedad verificada en ${validAttempts}/${attempts} intentos (6/6 aserciones)${uiH031?.executed ? `; Electron UI H03.1=${uiH031.passed ? 'PASS' : 'FAIL'}` : ''}.`
        : `Fallos reproducidos en ${validAttempts}/${attempts} intentos: [${assertions.filter((a) => a.status !== 'PASS').map((a) => a.id).join(', ')}]${uiH031?.executed ? `; Electron UI H03.1=${uiH031.passed ? 'PASS' : 'FAIL'}` : ''}.`,
      harnessStatus: sufficientAttempts ? HARNESS_STATUS.PASS : HARNESS_STATUS.FAIL,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Guardado de episodios coherente, observable, recuperable y con validación simétrica verificado en los 6 contratos.'
        : `Violaciones detectadas en H03.1: ${assertions.filter((a) => a.status !== 'PASS').map((a) => a.id).join(', ')}.`,
      reproFrequency: allOk ? `0/${validAttempts} defectos` : `${validAttempts}/${validAttempts} intentos con violaciones`,
      assertions,
      attemptStats: { requestedAttempts: attempts, validAttempts, completedRuns: runEvidence.length },
      uiCoverage: uiH031 ? { executed: true, passed: uiH031.passed, details: uiH031 } : { executed: false, reason: 'Electron no ejecutado en esta corrida' },
      evidence: { runs: runEvidence, electronUi: uiH031 },
    }));
  }

  // =========================================================================
  // V-H03.2 — Metadata edits without rundown loss, field-level conflict, episode switch, inactive edit & legit reorder
  // =========================================================================
  if (wantCase('V-H03.2')) {
    let validAttempts = 0;
    let tagEditConservesR2Count = 0;
    let conflictSwitchStaleSafeCount = 0;
    let inactiveAndLegitReorderCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16b3-h03-2-');
      let engine = null;
      let proxy = null;
      let env = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        env = installBrowserPolyfills(proxy.baseUrl);
        SharedStation.resetRevision();

        const rng = createSeededRng(seed + 800 + i);
        const stationSeed = await buildSyntheticStation(seed + 800 + i, { customCount: 1 });
        const epR1 = stationSeed.episode;
        const epArchived = buildSyntheticEpisode(rng, 250 + i);

        await SharedStation.publish({
          episode: epR1,
          components: stationSeed.components,
          draftComponents: stationSeed.draftComponents,
          countdown: stationSeed.countdown,
        });
        await LibraryService.saveEpisode(epR1);
        await LibraryService.saveEpisode(epArchived);

        // -------------------------------------------------------------------
        // 1. Reference case: library holds R1, station holds R2 (reordered blocks + updated notes);
        //    operator opens draft from stale R1 and edits ONLY a tag -> BOTH stores after restart MUST preserve R2 + new tag!
        // -------------------------------------------------------------------
        const r2Blocks = moveBlock(epR1.rundown, epR1.rundown[3].id, -1).map((b, idx) =>
          idx === 1 ? { ...b, notes: `Nota-R2-${i}`, durationSeconds: b.durationSeconds + 45 } : b,
        );
        const epR2 = updateRundown({ ...epR1, phrases: [...epR1.phrases, `Frase-R2-${i}`] }, r2Blocks);
        await SharedStation.publish({ episode: epR2 });

        // Operator opens Biblioteca and sees stale R1 from catalog
        const catalogOnOpen = await LibraryService.read();
        const draftLoadedByLibrary = catalogOnOpen.episodes.find((e) => e.id === epR2.id);
        const tagAdded = `TagLab-${i}`;
        const savedWithNewTag = { ...draftLoadedByLibrary, tags: [...(draftLoadedByLibrary.tags ?? []), tagAdded] };

        proxy.resetRequests();
        const ioBeforeTag = await engine.readDiskIoSnapshot();
        const tagSaveMeta = await saveActiveEpisodeProduction(savedWithNewTag, {
          baseEpisode: draftLoadedByLibrary,
          changedFields: diffEpisodeFields ? diffEpisodeFields(draftLoadedByLibrary, savedWithNewTag) : ['tags'],
        });
        const ioAfterTag = await engine.readDiskIoSnapshot();
        const tagReqs = proxy.getRequests().filter((r) => r.method === 'PATCH' || r.method === 'POST');

        // Restart engine and verify BOTH station.json and library.json preserved full R2 + new tag + unedited fields
        await proxy.close();
        proxy = null;
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        env.restore();
        env = installBrowserPolyfills(proxy.baseUrl);
        SharedStation.resetRevision();

        const stationAfterTag = (await SharedStation.read())?.episode;
        const libraryAfterTag = (await LibraryService.read()).episodes.find((e) => e.id === epR2.id);

        const stationPreservedR2 = rundownSignature(stationAfterTag?.rundown) === rundownSignature(epR2.rundown)
          && Boolean(stationAfterTag?.phrases?.includes(`Frase-R2-${i}`));
        const libraryPreservedR2 = rundownSignature(libraryAfterTag?.rundown) === rundownSignature(epR2.rundown)
          && Boolean(libraryAfterTag?.phrases?.includes(`Frase-R2-${i}`));
        const newTagPersistedBoth = Boolean(stationAfterTag?.tags?.includes(tagAdded) && libraryAfterTag?.tags?.includes(tagAdded));
        const tagConservesR2Ok = stationPreservedR2 && libraryPreservedR2 && newTagPersistedBoth;

        // -------------------------------------------------------------------
        // 2. Concurrent incompatible edit to SAME field (tags) -> 409 EPISODE_CONFLICT;
        //    plus episode switch & out-of-order stale save -> zero cross-ID leak or overwrite of newer version!
        // -------------------------------------------------------------------
        const baseForConflict = structuredClone(stationAfterTag);
        // Another concurrent client modifies the SAME field (`tags`) first!
        const epRemoteTag = { ...baseForConflict, tags: [...baseForConflict.tags, `RemoteTag-${i}`] };
        await saveActiveEpisodeProduction(epRemoteTag, {
          baseEpisode: baseForConflict,
          changedFields: ['tags'],
        });
        await SharedStation.read();

        // Operator with stale `baseForConflict` tries to save an incompatible change to `tags`
        const epConflictingTag = { ...baseForConflict, tags: [...baseForConflict.tags, `LocalConflictTag-${i}`] };
        let conflictDetected = false;
        let conflictCode = null;
        try {
          await saveActiveEpisodeProduction(epConflictingTag, {
            baseEpisode: baseForConflict,
            changedFields: ['tags'],
          });
        } catch (err) {
          conflictDetected = true;
          conflictCode = err?.code ?? null;
        }
        const stAfterConflict = (await SharedStation.read())?.episode;
        const conflictPreservedRemote = Boolean(
          stAfterConflict?.tags?.includes(`RemoteTag-${i}`)
          && !stAfterConflict?.tags?.includes(`LocalConflictTag-${i}`),
        );

        // Episode switch + late out-of-order save belonging to the PREVIOUS episode ID
        const revBeforeSwitch = SharedStation.getRevision();
        await saveActiveEpisodeProduction(epArchived, { switchActiveEpisode: true });
        await SharedStation.read();

        // Stale save for previous episode ID (`epR2.id`) arrives after active switched to `epArchived.id`!
        let staleCrossIdRejected = false;
        try {
          await SharedStation.publish(
            {
              episode: { ...epR2, title: `StaleAfterSwitch-${i}` },
              syncLibrary: true,
              episodeBase: epR2,
              episodeChangedFields: ['title'],
            },
            { expectedRevision: revBeforeSwitch ?? undefined },
          );
        } catch {
          staleCrossIdRejected = true;
        }
        const stAfterStaleSwitch = (await SharedStation.read())?.episode;
        const libAfterStaleSwitch = await LibraryService.read();
        const activeStillArchived = stAfterStaleSwitch?.id === epArchived.id
          && stAfterStaleSwitch?.title === epArchived.title
          && rundownSignature(stAfterStaleSwitch?.rundown) === rundownSignature(epArchived.rundown);
        const noCrossIdContamination = Boolean(
          activeStillArchived
          && libAfterStaleSwitch.episodes.find((e) => e.id === epR2.id)?.title !== `StaleAfterSwitch-${i}`,
        );
        const conflictSwitchStaleOk = Boolean(
          conflictDetected
          && (conflictCode === 'EPISODE_CONFLICT' || conflictCode === 'REVISION_CONFLICT')
          && conflictPreservedRemote
          && staleCrossIdRejected
          && noCrossIdContamination,
        );

        // -------------------------------------------------------------------
        // 3. Inactive episode edit leaves active station episode intact + legitimate rundown reorder from Preparación
        // -------------------------------------------------------------------
        // Currently active episode is `epArchived`; `epR2` is inactive/archived in library!
        const activeBeforeInactiveEdit = (await SharedStation.read())?.episode;
        const inactiveBase = (await LibraryService.read()).episodes.find((e) => e.id === epR2.id);
        const inactiveEdited = { ...inactiveBase, tags: [...(inactiveBase.tags ?? []), `InactiveOnlyTag-${i}`] };
        await LibraryService.saveEpisode(inactiveEdited, {
          baseEpisode: inactiveBase,
          changedFields: ['tags'],
        });
        const activeAfterInactiveEdit = (await SharedStation.read())?.episode;
        const inactiveAfterEdit = (await LibraryService.read()).episodes.find((e) => e.id === epR2.id);
        const inactiveProtectedActiveOk = Boolean(
          activeAfterInactiveEdit?.id === activeBeforeInactiveEdit?.id
          && activeAfterInactiveEdit?.title === activeBeforeInactiveEdit?.title
          && !activeAfterInactiveEdit?.tags?.includes(`InactiveOnlyTag-${i}`)
          && rundownSignature(activeAfterInactiveEdit?.rundown) === rundownSignature(activeBeforeInactiveEdit?.rundown)
          && inactiveAfterEdit?.tags?.includes(`InactiveOnlyTag-${i}`)
          && rundownSignature(inactiveAfterEdit?.rundown) === rundownSignature(epR2.rundown),
        );

        // Legitimate rundown reorder on the currently active episode (`epArchived`) from Preparación
        const legitReordered = updateRundown(
          activeAfterInactiveEdit,
          moveBlock(activeAfterInactiveEdit.rundown, activeAfterInactiveEdit.rundown[2].id, -1),
        );
        await saveActiveEpisodeProduction(legitReordered, {
          baseEpisode: activeAfterInactiveEdit,
          changedFields: diffEpisodeFields ? diffEpisodeFields(activeAfterInactiveEdit, legitReordered) : ['rundown', 'preparation'],
        });
        // Restart to confirm legitimate reorder persisted in BOTH stores
        await proxy.close();
        proxy = null;
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        proxy = await createLoopbackProxy(engine.baseUrl);
        env.restore();
        env = installBrowserPolyfills(proxy.baseUrl);
        SharedStation.resetRevision();

        const stAfterReorder = (await SharedStation.read())?.episode;
        const libAfterReorder = (await LibraryService.read()).episodes.find((e) => e.id === legitReordered.id);
        const legitReorderOk = Boolean(
          stAfterReorder?.id === legitReordered.id
          && rundownSignature(stAfterReorder?.rundown) === rundownSignature(legitReordered.rundown)
          && rundownSignature(libAfterReorder?.rundown) === rundownSignature(legitReordered.rundown),
        );
        const inactiveAndLegitOk = inactiveProtectedActiveOk && legitReorderOk;

        validAttempts += 1;
        if (tagConservesR2Ok) tagEditConservesR2Count += 1;
        if (conflictSwitchStaleOk) conflictSwitchStaleSafeCount += 1;
        if (inactiveAndLegitOk) inactiveAndLegitReorderCount += 1;

        runEvidence.push({
          attempt: i + 1,
          tagEditOnStaleR1: {
            stationPreservedR2,
            libraryPreservedR2,
            newTagPersistedBoth,
            saveLatencyMs: tagSaveMeta.elapsedMs,
            httpWriteRequests: tagReqs.length,
            stationPatchCount: tagReqs.filter((r) => r.route === '/api/station/state' && r.method === 'PATCH').length,
            libraryPostCount: tagReqs.filter((r) => r.route === '/api/station/library' && r.method === 'POST').length,
            diskIoDelta: diskIoDelta(ioBeforeTag, ioAfterTag),
            ok: tagConservesR2Ok,
          },
          conflictAndSwitch: {
            conflictDetected,
            conflictCode,
            conflictPreservedRemote,
            staleCrossIdRejected,
            noCrossIdContamination,
            ok: conflictSwitchStaleOk,
          },
          inactiveAndLegitReorder: {
            inactiveProtectedActiveOk,
            legitReorderOk,
            ok: inactiveAndLegitOk,
          },
        });
      } finally {
        env?.restore();
        if (proxy) await proxy.close();
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const uiH032 = electronResults?.cases?.H03_2 ?? null;
    const sufficientAttempts = validAttempts === attempts && validAttempts >= 1;

    const assertions = [
      makeAssertion({
        id: 'H03.2-A1-TAG-EDIT-CONSERVES-R2-AND-RELOAD',
        description: 'Caso de referencia: editar únicamente una etiqueta desde copia R1 mientras estación tiene R2 conserva R2 íntegra (IDs, orden, contenido, tiempos y campos no editados) + etiqueta nueva en ambos almacenes tras reinicio',
        expected: `${attempts}/${attempts}`,
        actual: `${tagEditConservesR2Count}/${validAttempts}`,
        status: (sufficientAttempts && tagEditConservesR2Count === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-restart',
      }),
      makeAssertion({
        id: 'H03.2-A2-CONFLICT-SWITCH-AND-STALE-WRITE-SAFE',
        description: 'Edición incompatible en el mismo campo detecta conflicto explícito (409) y el cambio de episodio o guardado atrasado nunca contamina IDs ni sobrescribe una versión más reciente',
        expected: `${attempts}/${attempts}`,
        actual: `${conflictSwitchStaleSafeCount}/${validAttempts}`,
        status: (sufficientAttempts && conflictSwitchStaleSafeCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-conflict',
      }),
      makeAssertion({
        id: 'H03.2-A3-INACTIVE-EPISODE-AND-LEGIT-REORDER',
        description: 'Edición de episodio inactivo deja intacto el episodio activo al aire y un reordenamiento legítimo de escaleta desde Preparación persiste en ambos almacenes tras reiniciar',
        expected: `${attempts}/${attempts}`,
        actual: `${inactiveAndLegitReorderCount}/${validAttempts}`,
        status: (sufficientAttempts && inactiveAndLegitReorderCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-services-restart',
      }),
    ];

    const allOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H03.2',
      title: 'Metadatos sin pérdida de escaleta (merge por campo, conflicto explícito, cambio de episodio, inactivo y reordenamiento legítimo)',
      testLevel: uiH032?.executed
        ? 'servicios reales + motor compilado + reinicio + UI Electron 45.8.1 sandboxed'
        : 'servicios reales (StorageService + LibraryService + libraryCatalog) + motor compilado + reinicio',
      scopeBoundary: uiH032?.executed
        ? 'Cobertura de motor/servicios (3 aserciones × 3 intentos) complementada con clic real en Biblioteca dentro de Electron sandboxed (etiqueta sobre R1 con estación en R2, conteo de solicitudes y recarga).'
        : 'Cobertura de motor y servicios (3 aserciones × 3 intentos); la interacción en pantalla de Biblioteca requiere Electron.',
      precondition: 'station.json con escaleta R2, library.json con R1 atrasada del mismo episodio y un episodio archivado adicional.',
      stimulus: 'Editar únicamente una etiqueta desde borrador R1 y reiniciar; conflicto concurrente en mismo campo; cambio de episodio + guardado atrasado; edición de episodio inactivo y reordenamiento legítimo.',
      expected: 'Conserva R2 íntegra + etiqueta nueva en ambos almacenes, detecta conflictos en mismo campo, impide contaminación entre IDs, protege episodio activo y persiste reordenamientos legítimos.',
      observed: allOk
        ? `Propiedad verificada en ${validAttempts}/${attempts} intentos (3/3 aserciones)${uiH032?.executed ? `; Electron UI H03.2=${uiH032.passed ? 'PASS' : 'FAIL'} (reqs=${uiH032.writeRequestsOnSingleClick})` : ''}.`
        : `Fallos reproducidos en ${validAttempts}/${attempts} intentos: [${assertions.filter((a) => a.status !== 'PASS').map((a) => a.id).join(', ')}]${uiH032?.executed ? `; Electron UI H03.2=${uiH032.passed ? 'PASS' : 'FAIL'}` : ''}.`,
      harnessStatus: sufficientAttempts ? HARNESS_STATUS.PASS : HARNESS_STATUS.FAIL,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Conservación de escaleta R2, resolución de conflictos, aislamiento de IDs e inactivos verificados en los 3 contratos.'
        : `Violaciones detectadas en H03.2: ${assertions.filter((a) => a.status !== 'PASS').map((a) => a.id).join(', ')}.`,
      reproFrequency: allOk ? `0/${validAttempts} defectos` : `${validAttempts}/${validAttempts} intentos con violaciones`,
      assertions,
      attemptStats: { requestedAttempts: attempts, validAttempts, completedRuns: runEvidence.length },
      uiCoverage: uiH032 ? { executed: true, passed: uiH032.passed, details: uiH032 } : { executed: false, reason: 'Electron no ejecutado en esta corrida' },
      evidence: { runs: runEvidence, electronUi: uiH032 },
    }));
  }

  // =========================================================================
  // V-H03.3 — Rapid 5 block reorders, episode switch & duplicate write detection (out of scope for B.3)
  // =========================================================================
  if (wantCase('V-H03.3')) {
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
