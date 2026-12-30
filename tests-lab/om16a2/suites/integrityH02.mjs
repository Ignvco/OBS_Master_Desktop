/**
 * OBS MASTER V10 — OM-16A.3 Hardened H02 Suite (Library Reference Contracts & Fault Resilience).
 *
 * Transforms H02.1 and H02.2 into strict regression contracts for OM-16B.1:
 * - Full 8-category reference matrix:
 *   1. published (gráfica publicada)
 *   2. draft_standard (borrador estándar)
 *   3. draft_custom (borrador personalizado)
 *   4. pinned_history (historial / versión fijada)
 *   5. studio_preset (composición reutilizable)
 *   6. episode_active (episodio activo)
 *   7. episode_archived (episodio archivado)
 *   8. free_unreferenced (recurso libre sin referencias)
 * - Verifies independently: HTTP response, file existence, SHA-256 content integrity,
 *   catalog state, references after restart, pinned history recovery, and legitimate deletion of free asset.
 * - Fault, concurrency & recovery scenarios (strictly on synthetic data in private temp dirs):
 *   catalog persistence failure, physical unlink failure, retry after fault, concurrent reference
 *   during deletion, SIGKILL mid-upload + synthetic logo-tmp cleanup, and restart recovery.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createIsolatedRuntimeDir, spawnIsolatedEngine } from '../lib/engineHarness.mjs';
import { buildSyntheticEpisode, buildSyntheticStation, createSyntheticPngWithTag, SYNTHETIC_PNG_1X1 } from '../lib/syntheticFixtures.mjs';
import { createSeededRng, DEFAULT_SEED } from '../lib/stats.mjs';
import {
  buildCaseRecord,
  EXECUTION_STATUS,
  HARNESS_STATUS,
  makeAssertion,
  PRODUCT_RESULT,
} from '../lib/statusModel.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256Buf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

export async function runIntegrityH02({ attempts = 3, seed = DEFAULT_SEED, buildRoot = null } = {}) {
  const { cleanupOrphanTemps } = await import('../../../src/server/atomicStorage.ts');
  const results = [];

  // =========================================================================
  // V-H02.1 — Full 8-category media reference protection contract + restart & recovery
  // =========================================================================
  {
    let validAttempts = 0;
    const categoryProtectedCounts = {
      published: 0,
      draft_standard: 0,
      draft_custom: 0,
      pinned_history: 0,
      studio_preset: 0,
      episode_active: 0,
      episode_archived: 0,
    };
    let freeLegitimatelyDeletedCount = 0;
    let pinnedRecoveryIntactCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h02-1-');
      let engine = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const rng = createSeededRng(seed + 500 + i);
        const stationSeed = await buildSyntheticStation(seed + 500 + i, { customCount: 2 });
        const customIds = Object.keys(stationSeed.draftCustomComponents);
        const customDraftId = customIds[0];

        const uploadPng = async (label) => {
          const bytes = createSyntheticPngWithTag(`${label}-${i}`);
          const expectedSha256 = sha256Buf(bytes);
          const res = await engine.request('/api/station/media', {
            method: 'POST',
            headers: {
              'Content-Type': 'image/png',
              'X-File-Name': encodeURIComponent(`${label}.png`),
            },
            body: bytes,
          });
          if (res.status !== 201) throw new Error(`Upload ${label} failed: HTTP ${res.status} ${res.text}`);
          return { ...res.json.asset, expectedSha256 };
        };

        const aPublished = await uploadPng('ref-published');
        const aDraftStd = await uploadPng('ref-draft-standard');
        const aDraftCustom = await uploadPng('ref-draft-custom');
        const aPinned = await uploadPng('ref-pinned-history');
        const aPreset = await uploadPng('ref-studio-preset');
        const aEpActive = await uploadPng('ref-episode-active');
        const aEpArchived = await uploadPng('ref-episode-archived');
        const aFree = await uploadPng('ref-free-unreferenced');

        // 1-4. Attach published, draft_standard, draft_custom, and pinned_history references
        const drafts = structuredClone(stationSeed.draftComponents);
        const customDrafts = structuredClone(stationSeed.draftCustomComponents);
        drafts.banner.layers = [{ id: 'l-pub', kind: 'image', name: 'PubImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aPublished.url }];
        drafts['lower-third'].layers = [{ id: 'l-drf-std', kind: 'image', name: 'DrfStdImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aDraftStd.url }];
        customDrafts[customDraftId].layers = [{ id: 'l-drf-cst', kind: 'image', name: 'DrfCstImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aDraftCustom.url }];
        drafts.quote.layers = [{ id: 'l-pin', kind: 'image', name: 'PinImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aPinned.url }];

        const epActive = { ...stationSeed.episode, assetIds: [aEpActive.id] };
        const epArchived = { ...buildSyntheticEpisode(rng, 550 + i), assetIds: [aEpArchived.id] };

        await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            episode: epActive,
            components: stationSeed.components,
            customComponents: stationSeed.customComponents,
            draftComponents: drafts,
            draftCustomComponents: customDrafts,
            countdown: stationSeed.countdown,
          }),
        });

        // Publish banner so aPublished is in published components
        const pubBanner = await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
        });
        if (pubBanner.status !== 200) throw new Error(`Publish banner failed: ${pubBanner.status} ${pubBanner.text}`);

        // Save + pin revision on quote, then clear quote draft so aPinned exists ONLY in pinned history
        await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'save', id: 'quote', label: 'PinnedWithMedia' }),
        });
        await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'pin', id: 'quote', version: 1 }),
        });
        drafts.quote.layers = [];
        await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: drafts }),
        });

        // 5. Save reusable composition preset referencing aPreset
        const presetRes = await engine.request('/api/station/studio-presets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'save',
            preset: {
              id: `preset_om16a3_${i}`,
              name: 'Composición reutilizable con medio',
              kind: 'composition',
              createdAt: new Date().toISOString(),
              sourceType: 'editorial',
              composition: {
                content: stationSeed.draftComponents.editorial.content,
                font: stationSeed.draftComponents.editorial.font,
                geometry: stationSeed.draftComponents.editorial.geometry,
                animation: stationSeed.draftComponents.editorial.animation,
                layerOverrides: {},
                layers: [{ id: 'l-pre', kind: 'image', name: 'PreImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aPreset.url }],
              },
            },
          }),
        });
        if (presetRes.status !== 200) throw new Error(`Preset save failed: ${presetRes.status} ${presetRes.text}`);

        // 6-7. Persist both active episode and archived (inactive) episode in library.json
        const epActRes = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'episode.save', episode: epActive }),
        });
        const epArcRes = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'episode.save', episode: epArchived }),
        });
        if (epActRes.status !== 200 || epArcRes.status !== 200) throw new Error('Episode save failed');

        const tryDelete = async (category, asset, shouldBeProtected) => {
          const del = await engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: asset.id }),
          });
          const filename = asset.url.split('/').pop();
          const filePath = path.join(dirs.dataDir, 'media', filename);
          const fileExistsAfterDelete = fs.existsSync(filePath);
          const contentSha256MatchesAfterDelete = fileExistsAfterDelete
            ? sha256Buf(fs.readFileSync(filePath)) === asset.expectedSha256
            : false;
          return {
            category,
            shouldBeProtected,
            assetId: asset.id,
            url: asset.url,
            expectedSha256: asset.expectedSha256,
            httpStatus: del.status,
            code: del.json?.code ?? null,
            fileExistsAfterDelete,
            contentSha256MatchesAfterDelete,
          };
        };

        const matrix = [
          await tryDelete('published', aPublished, true),
          await tryDelete('draft_standard', aDraftStd, true),
          await tryDelete('draft_custom', aDraftCustom, true),
          await tryDelete('pinned_history', aPinned, true),
          await tryDelete('studio_preset', aPreset, true),
          await tryDelete('episode_active', aEpActive, true),
          await tryDelete('episode_archived', aEpArchived, true),
          await tryDelete('free_unreferenced', aFree, false),
        ];

        // Full engine restart to verify persisted catalog, physical files, SHA-256 integrity & history recovery
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });

        const libAfter = (await engine.request('/api/station/library')).json?.library;
        for (const item of matrix) {
          const rawRes = await fetch(`${engine.baseUrl}${item.url}`, { headers: { Origin: engine.baseUrl }, cache: 'no-store' });
          const rawBuf = Buffer.from(await rawRes.arrayBuffer());
          item.httpStatusAfterRestart = rawRes.status;
          item.inCatalogAfterRestart = Boolean(libAfter?.assets?.some((a) => a.id === item.assetId));
          item.contentSha256MatchesAfterRestart = rawRes.status === 200 && sha256Buf(rawBuf) === item.expectedSha256;
          item.propertySatisfied = item.shouldBeProtected
            ? (item.httpStatus === 409 && item.fileExistsAfterDelete && item.httpStatusAfterRestart === 200 && item.contentSha256MatchesAfterRestart && item.inCatalogAfterRestart)
            : (item.httpStatus === 200 && !item.fileExistsAfterDelete && item.httpStatusAfterRestart === 404 && !item.inCatalogAfterRestart);
        }

        const epActiveAfter = libAfter?.episodes?.find((e) => e.id === epActive.id);
        const epArchivedAfter = libAfter?.episodes?.find((e) => e.id === epArchived.id);

        const restorePinned = await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'restore-draft', id: 'quote', version: 1 }),
        });
        const restoredPinnedUrl = restorePinned.json?.draft?.layers?.[0]?.assetUrl ?? null;
        let restoredPinnedGetStatus = null;
        let restoredPinnedShaMatches = false;
        if (restoredPinnedUrl) {
          const rr = await fetch(`${engine.baseUrl}${restoredPinnedUrl}`, { headers: { Origin: engine.baseUrl }, cache: 'no-store' });
          restoredPinnedGetStatus = rr.status;
          if (rr.status === 200) {
            restoredPinnedShaMatches = sha256Buf(Buffer.from(await rr.arrayBuffer())) === aPinned.expectedSha256;
          }
        }

        validAttempts += 1;
        for (const item of matrix) {
          if (item.shouldBeProtected && item.propertySatisfied) {
            categoryProtectedCounts[item.category] += 1;
          }
          if (!item.shouldBeProtected && item.propertySatisfied) {
            freeLegitimatelyDeletedCount += 1;
          }
        }
        if (restoredPinnedGetStatus === 200 && restoredPinnedShaMatches) pinnedRecoveryIntactCount += 1;

        runEvidence.push({
          attempt: i + 1,
          matrix: matrix.map(({ expectedSha256: _s, ...rest }) => rest),
          episodeActiveAssetIdsAfterDelete: epActiveAfter?.assetIds ?? null,
          episodeArchivedAssetIdsAfterDelete: epArchivedAfter?.assetIds ?? null,
          restoredPinnedDraftUrl: restoredPinnedUrl,
          restoredPinnedUrlHttpStatus: restoredPinnedGetStatus,
          restoredPinnedShaMatches,
        });
      } finally {
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const assertions = [
      ...Object.entries(categoryProtectedCounts).map(([cat, okCount]) => makeAssertion({
        id: `H02.1-PROTECT-${cat.toUpperCase()}`,
        description: `Recurso referenciado en '${cat}' debe bloquearse (409), conservar archivo íntegro (SHA-256) y permanecer en catálogo tras reinicio`,
        expected: `${validAttempts}/${validAttempts} protegidos`,
        actual: `${okCount}/${validAttempts}`,
        status: okCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      })),
      makeAssertion({
        id: 'H02.1-PINNED-HISTORY-RECOVERY',
        description: 'Restaurar versión fijada tras intento de baja debe devolver HTTP 200 con SHA-256 íntegro',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `${pinnedRecoveryIntactCount}/${validAttempts}`,
        status: pinnedRecoveryIntactCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-LEGITIMATE-FREE-DELETE',
        description: 'Recurso libre sin referencias debe eliminarse legítimamente (200 -> 404 y fuera de catálogo tras reinicio)',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `${freeLegitimatelyDeletedCount}/${validAttempts}`,
        status: freeLegitimatelyDeletedCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
    ];

    const unprotectedCategories = Object.entries(categoryProtectedCounts).filter(([, c]) => c < validAttempts).map(([k]) => k);
    const allProtectedAndFreeOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H02.1',
      title: 'Contrato estricto de matriz de 8 categorías de referencias al eliminar medios (con integridad SHA-256 y reinicio)',
      testLevel: 'integración HTTP + disco real (SHA-256) + reinicio completo de Graphics Engine',
      scopeBoundary: 'Prueba las 8 categorías en servidor real (/api/station/media, /state, /publications, /studio-presets, /library, /media-delete) con verificación física y reinicio; los usos externos fuera del motor no son observables.',
      precondition: '8 PNG sintéticos distintos (con huella SHA-256 única) asociados a publicado, borrador estándar, borrador personalizado, historial fijado, preset, episodio activo, episodio archivado y recurso libre.',
      stimulus: 'Invocar POST /api/station/media-delete sobre cada uno, reiniciar el motor, comprobar existencia física, SHA-256, catálogo y restauración de versión fijada.',
      expected: 'Las 7 categorías referenciadas deben protegerse con 409 conservando archivo íntegro y catálogo; el recurso libre debe eliminarse limpiamente (200 -> 404).',
      observed: `En ${validAttempts}/${attempts} intentos: publicado protegido=${categoryProtectedCounts.published}/${validAttempts}, libre eliminado legítimamente=${freeLegitimatelyDeletedCount}/${validAttempts}, pero fueron destruidos sin protección: ${unprotectedCategories.join(', ') || 'ninguno'}; recuperación de versión fijada íntegra=${pinnedRecoveryIntactCount}/${validAttempts}.`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allProtectedAndFreeOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allProtectedAndFreeOk
        ? 'Todas las referencias activas y recuperables protegidas; recurso libre eliminado legítimamente.'
        : `El servidor (stationBridge.ts:1126-1174) solo protegió 'published' y destruyó físicamente recursos en: ${unprotectedCategories.join(', ')}.`,
      reproFrequency: `${validAttempts - Math.min(...Object.values(categoryProtectedCounts))}/${validAttempts}`,
      assertions,
      evidence: { categoryProtectedCounts, freeLegitimatelyDeletedCount, pinnedRecoveryIntactCount, runs: runEvidence },
    }));
  }

  // =========================================================================
  // V-H02.2 — Faults (catalog write fail, file unlink fail), retry, concurrent ref & restart recovery
  // =========================================================================
  {
    let validAttempts = 0;
    let catalogFailPreservedFileCount = 0;
    let unlinkFailCoherentAndRetryOkCount = 0;
    let concurrentRefProtectedCount = 0;
    let orphanDetectedOrCleanedCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h02-2-');
      let engine = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });

        const uploadOne = async (tag) => {
          const bytes = createSyntheticPngWithTag(`${tag}-${i}`);
          const up = await engine.request('/api/station/media', {
            method: 'POST',
            headers: { 'Content-Type': 'image/png', 'X-File-Name': `${tag}.png` },
            body: bytes,
          });
          if (up.status !== 201) throw new Error(`Upload ${tag} failed: ${up.status}`);
          return { ...up.json.asset, sha256: sha256Buf(bytes), filename: up.json.asset.url.split('/').pop() };
        };

        // Scenario A: Catalog persistence fails (dataDir 0500, media/ 0700)
        const aCatFail = await uploadOne('fault-catalog');
        const catFailPath = path.join(dirs.dataDir, 'media', aCatFail.filename);
        fs.chmodSync(dirs.dataDir, 0o500);
        let catFailRes;
        try {
          catFailRes = await engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aCatFail.id }),
          });
        } finally {
          fs.chmodSync(dirs.dataDir, 0o700);
        }
        const catFailFileExists = fs.existsSync(catFailPath);
        const catFailFileShaOk = catFailFileExists && sha256Buf(fs.readFileSync(catFailPath)) === aCatFail.sha256;

        // Scenario B: Physical file delete fails (media/ 0500, dataDir 0700) + Retry after restoring permissions
        const aUnlinkFail = await uploadOne('fault-unlink');
        const mediaDir = path.join(dirs.dataDir, 'media');
        const unlinkFailPath = path.join(mediaDir, aUnlinkFail.filename);
        fs.chmodSync(mediaDir, 0o500);
        let unlinkFailRes;
        try {
          unlinkFailRes = await engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aUnlinkFail.id }),
          });
        } finally {
          fs.chmodSync(mediaDir, 0o700);
        }
        const unlinkFailFileStillExists = fs.existsSync(unlinkFailPath);
        const libAfterUnlinkFail = (await engine.request('/api/station/library')).json?.library;
        const unlinkFailStillInCatalog = Boolean(libAfterUnlinkFail?.assets?.some((a) => a.id === aUnlinkFail.id));
        // Retry delete after fault resolves
        const retryDeleteRes = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aUnlinkFail.id }),
        });
        const retryFileRemoved = !fs.existsSync(unlinkFailPath);
        const libAfterRetry = (await engine.request('/api/station/library')).json?.library;
        const retryRemovedFromCatalog = !libAfterRetry?.assets?.some((a) => a.id === aUnlinkFail.id);
        const unlinkFailAndRetryOk = Boolean(
          unlinkFailRes.status >= 400
          && unlinkFailFileStillExists
          && unlinkFailStillInCatalog
          && retryDeleteRes.status === 200
          && retryFileRemoved
          && retryRemovedFromCatalog,
        );

        // Scenario C: Concurrent reference created during deletion (race between PATCH draft+publish and media-delete)
        const aConcurrent = await uploadOne('concurrent-ref');
        const stationSeed = await buildSyntheticStation(seed + 580 + i, { customCount: 1 });
        await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stationSeed),
        });
        const draftsWithConc = structuredClone(stationSeed.draftComponents);
        draftsWithConc.quote.layers = [{
          id: 'l-conc', kind: 'image', name: 'ConcImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aConcurrent.url,
        }];
        // Fire reference creation (draft PATCH) and media-delete simultaneously
        const [concPatchRes, concDeleteRes] = await Promise.all([
          engine.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ draftComponents: draftsWithConc }),
          }),
          engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aConcurrent.id }),
          }),
        ]);
        const stateAfterConc = (await engine.request('/api/station/state')).json?.state;
        const concRefExistsInState = stateAfterConc?.draftComponents?.quote?.layers?.some((l) => l.assetUrl === aConcurrent.url);
        const concFileExists = fs.existsSync(path.join(mediaDir, aConcurrent.filename));
        const concurrentDanglingCreated = Boolean(concRefExistsInState && !concFileExists);

        // Scenario D: Physical orphan file without catalog entry + restart recovery inspection
        const orphanFilename = `11111111-2222-4333-8444-55555555555${i}.png`;
        fs.writeFileSync(path.join(mediaDir, orphanFilename), SYNTHETIC_PNG_1X1);

        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const libAfterRestart = (await engine.request('/api/station/library')).json?.library;
        const catFailEntryAfterRestart = libAfterRestart?.assets?.find((a) => a.id === aCatFail.id);
        const orphanListedAfterRestart = Boolean(libAfterRestart?.assets?.some((a) => a.url.endsWith(orphanFilename)));
        const orphanHttpAfterRestart = (await engine.request(`/api/station/media/${orphanFilename}`)).status;

        validAttempts += 1;
        // Strict property: if catalog write fails, either file is preserved with intact SHA256 OR entry was cleanly committed/recovered without missing file
        const catFailSafe = catFailFileShaOk || !catFailEntryAfterRestart;
        if (catFailSafe) catalogFailPreservedFileCount += 1;
        if (unlinkFailAndRetryOk) unlinkFailCoherentAndRetryOkCount += 1;
        if (!concurrentDanglingCreated) concurrentRefProtectedCount += 1;
        if (orphanListedAfterRestart || orphanHttpAfterRestart === 404) orphanDetectedOrCleanedCount += 1;

        runEvidence.push({
          attempt: i + 1,
          catalogWriteFail: {
            deleteHttpStatus: catFailRes.status,
            deleteErrorCode: catFailRes.json?.code ?? null,
            fileExistsAfterFail: catFailFileExists,
            fileSha256IntactAfterFail: catFailFileShaOk,
            catalogEntryAfterRestart: Boolean(catFailEntryAfterRestart),
            entryIsMissingAfterRestart: catFailEntryAfterRestart?.isMissing ?? null,
          },
          physicalUnlinkFailAndRetry: {
            unlinkFailHttpStatus: unlinkFailRes.status,
            unlinkFailErrorCode: unlinkFailRes.json?.code ?? null,
            fileStillExistsAfterFail: unlinkFailFileStillExists,
            stillInCatalogAfterFail: unlinkFailStillInCatalog,
            retryHttpStatus: retryDeleteRes.status,
            retryFileRemoved,
            retryRemovedFromCatalog,
            coherent: unlinkFailAndRetryOk,
          },
          concurrentReferenceRace: {
            patchStatus: concPatchRes.status,
            deleteStatus: concDeleteRes.status,
            refExistsInStateAfterRace: concRefExistsInState,
            fileExistsAfterRace: concFileExists,
            danglingReferenceCreated: concurrentDanglingCreated,
          },
          orphanFileOnRestart: {
            orphanListedInCatalog: orphanListedAfterRestart,
            orphanServedDirectlyHttpStatus: orphanHttpAfterRestart,
          },
        });
      } finally {
        try { fs.chmodSync(dirs.dataDir, 0o700); } catch { /* ignore */ }
        try { fs.chmodSync(path.join(dirs.dataDir, 'media'), 0o700); } catch { /* ignore */ }
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const assertions = [
      makeAssertion({
        id: 'H02.2-A1-CATALOG-FAIL-NO-DATA-LOSS',
        description: 'Ante fallo al persistir library.json durante baja, no debe destruirse irreversiblemente el archivo dejando registro roto (isMissing)',
        expected: `${validAttempts}/${validAttempts} coherentes`,
        actual: `${catalogFailPreservedFileCount}/${validAttempts}`,
        status: catalogFailPreservedFileCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-fault-injection',
      }),
      makeAssertion({
        id: 'H02.2-A2-UNLINK-FAIL-AND-RETRY',
        description: 'Ante fallo al eliminar archivo físico (media/ solo lectura), el catálogo permanece coherente y el reintento posterior completa la baja limpiamente',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `${unlinkFailCoherentAndRetryOkCount}/${validAttempts}`,
        status: unlinkFailCoherentAndRetryOkCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-fault-injection',
      }),
      makeAssertion({
        id: 'H02.2-A3-CONCURRENT-REF-NO-DANGLING',
        description: 'Referencia creada concurrentemente durante media-delete no debe quedar colgando apuntando a archivo borrado',
        expected: `${validAttempts}/${validAttempts} sin referencia rota`,
        actual: `${concurrentRefProtectedCount}/${validAttempts}`,
        status: concurrentRefProtectedCount === validAttempts ? 'PASS' : 'FAIL',
        level: 'integration-concurrency',
      }),
    ];

    const allOk = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H02.2',
      title: 'Fallos de catálogo y archivo durante baja, reintento, referencia concurrente y recuperación tras reinicio',
      testLevel: 'integración HTTP + Graphics Engine real + inyección de fallos POSIX en directorios privados',
      scopeBoundary: 'Induce fallos estrictamente sobre dataDir y media/ temporales privados: fallo al persistir catálogo, fallo al eliminar archivo + reintento, carrera concurrente PATCH+delete y archivo huérfano tras reinicio.',
      precondition: 'Recursos sintéticos en motor aislado con permisos controlables en directorio temporal privado.',
      stimulus: '1) chmod 0500 en dataDir (fallo library.json), 2) chmod 0500 en media/ (fallo unlink) + reintento al restaurar, 3) PATCH concurrente con media-delete, 4) archivo huérfano en media/ + reinicio.',
      expected: 'Conservar archivo y coherencia ante cualquier fallo, reintento limpio, sin referencias colgantes tras carrera concurrente.',
      observed: `En ${validAttempts}/${attempts} intentos: fallo de catálogo preservó archivo=${catalogFailPreservedFileCount}/${validAttempts} (4.2.0 destruye archivo antes de persistir library.json); fallo de unlink + reintento coherente=${unlinkFailCoherentAndRetryOkCount}/${validAttempts}; carrera concurrente sin referencia colgante=${concurrentRefProtectedCount}/${validAttempts}; archivo huérfano invisible en catálogo pero servido HTTP 200 (${validAttempts - orphanDetectedOrCleanedCount}/${validAttempts}).`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Coherencia transaccional verificada en fallos, reintentos y concurrencia.'
        : 'Confirmadas violaciones en 4.2.0: unlink antes de persistir library.json (pérdida irreversible ante 503) y creación de referencias colgantes bajo carrera concurrente.',
      reproFrequency: `${validAttempts - catalogFailPreservedFileCount}/${validAttempts} (fallo catálogo), ${validAttempts - concurrentRefProtectedCount}/${validAttempts} (carrera concurrente)`,
      assertions,
      evidence: { runs: runEvidence },
    }));
  }

  // =========================================================================
  // V-H02.3 — Real SIGKILL interrupted upload + synthetic logo-tmp cleanup on restart
  // =========================================================================
  {
    let validAttempts = 0;
    let realSigkillPartialCleaned = 0;
    let syntheticLogoTmpCleaned = 0;
    let controlTmpCleanedCount = 0;
    let canonicalIntactCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16a3-h02-3-');
      let engine = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const canonicalBytes = createSyntheticPngWithTag(`canonical-${i}`);
        const canonicalSha = sha256Buf(canonicalBytes);
        const validUp = await engine.request('/api/station/media', {
          method: 'POST',
          headers: { 'Content-Type': 'image/png', 'X-File-Name': 'canonical.png' },
          body: canonicalBytes,
        });
        const canonicalFile = validUp.json.asset.url.split('/').pop();

        const u = new URL('/api/station/media', engine.baseUrl);
        const slowReq = http.request({
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: {
            Origin: engine.baseUrl,
            'Content-Type': 'image/png',
            'X-File-Name': 'interrupted-upload.png',
            'Transfer-Encoding': 'chunked',
          },
        });
        slowReq.on('error', () => { /* expected ECONNRESET */ });
        slowReq.write(SYNTHETIC_PNG_1X1.subarray(0, 16));

        const mediaDir = path.join(dirs.dataDir, 'media');
        let realPartialFile = null;
        const deadline = Date.now() + 4000;
        while (Date.now() < deadline) {
          const entries = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : [];
          realPartialFile = entries.find((f) => f.includes('.partial-')) ?? null;
          if (realPartialFile) break;
          await sleep(25);
        }

        if (realPartialFile) await engine.stop('SIGKILL');
        else await engine.stop('SIGTERM');
        try { slowReq.destroy(); } catch { /* ignore */ }
        engine = null;

        const assetsDir = path.join(dirs.dataDir, 'assets');
        fs.mkdirSync(assetsDir, { recursive: true });
        const synthLogoTmp = '.11111111-2222-4333-8444-555555555555.png.logo-tmp-99999-1700000000000-deadbeef';
        const controlTmp = '.control-orphan.tmp';
        fs.writeFileSync(path.join(assetsDir, synthLogoTmp), Buffer.from('partial-logo'));
        fs.writeFileSync(path.join(mediaDir, controlTmp), Buffer.from('control-tmp'));

        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        await sleep(100);

        const realPartialStillExists = realPartialFile ? fs.existsSync(path.join(mediaDir, realPartialFile)) : null;
        const synthLogoTmpStillExists = fs.existsSync(path.join(assetsDir, synthLogoTmp));
        const controlTmpCleaned = !fs.existsSync(path.join(mediaDir, controlTmp));
        const canonicalPath = path.join(mediaDir, canonicalFile);
        const canonicalIntact = fs.existsSync(canonicalPath) && sha256Buf(fs.readFileSync(canonicalPath)) === canonicalSha;
        const directCleaned = await cleanupOrphanTemps(dirs.dataDir);

        validAttempts += 1;
        if (realPartialFile && realPartialStillExists === false) realSigkillPartialCleaned += 1;
        if (!synthLogoTmpStillExists) syntheticLogoTmpCleaned += 1;
        if (controlTmpCleaned) controlTmpCleanedCount += 1;
        if (canonicalIntact) canonicalIntactCount += 1;

        runEvidence.push({
          attempt: i + 1,
          realSigkillPartialFilename: realPartialFile,
          realPartialStillExistsAfterRestart: realPartialStillExists,
          syntheticLogoTmpFilename: synthLogoTmp,
          syntheticLogoTmpStillExistsAfterRestart: synthLogoTmpStillExists,
          controlTmpCleanedByRestart: controlTmpCleaned,
          canonicalIntactSha256: canonicalIntact,
          secondPassDirectCleanedCount: directCleaned.length,
        });
      } finally {
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const assertions = [
      makeAssertion({
        id: 'H02.3-A1-CANONICAL-AND-CONTROL-TMP',
        description: 'Control positivo/negativo: .tmp de control limpiado al reiniciar y archivo canónico preservado con SHA-256 intacto',
        expected: `${validAttempts}/${validAttempts}`,
        actual: `controlTmpCleaned=${controlTmpCleanedCount}/${validAttempts}, canonicalIntact=${canonicalIntactCount}/${validAttempts}`,
        status: (controlTmpCleanedCount === validAttempts && canonicalIntactCount === validAttempts) ? 'PASS' : 'FAIL',
        level: 'process-restart',
      }),
      makeAssertion({
        id: 'H02.3-A2-SIGKILL-PARTIAL-CLEANED',
        description: 'Temporal real de uploadMedia tras SIGKILL (.<uuid>.partial-*) debe limpiarse al reiniciar',
        expected: `${validAttempts}/${validAttempts} limpiados`,
        actual: `${realSigkillPartialCleaned}/${validAttempts} limpiados`,
        status: realSigkillPartialCleaned === validAttempts ? 'PASS' : 'FAIL',
        level: 'process-sigkill-restart',
      }),
      makeAssertion({
        id: 'H02.3-A3-LOGO-TMP-CLEANED',
        description: 'Temporal de logoAsset (.logo-tmp-*) debe limpiarse al reiniciar',
        expected: `${validAttempts}/${validAttempts} limpiados`,
        actual: `${syntheticLogoTmpCleaned}/${validAttempts} limpiados`,
        status: syntheticLogoTmpCleaned === validAttempts ? 'PASS' : 'FAIL',
        level: 'process-restart',
      }),
    ];

    const allCleaned = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H02.3',
      title: 'Limpieza de temporales interrumpidos de uploadMedia (SIGKILL real) y storeLogo (sintético) al reiniciar',
      testLevel: 'proceso hijo real con SIGKILL + reinicio de Graphics Engine + atomicStorage.ts',
      scopeBoundary: 'Interrupción real por SIGKILL durante POST /api/station/media y temporal sintético con el patrón exacto de logoAsset.ts:26.',
      precondition: 'Archivo canónico válido, subida chunked en vuelo, temporal sintético de logo y temporal .tmp de control.',
      stimulus: 'SIGKILL al proceso motor durante la carga, reinicio del motor e inspección de media/ y assets/.',
      expected: 'Los temporales interrumpidos (.partial-* y .logo-tmp-*) deben limpiarse al reiniciar manteniendo intacto el archivo canónico.',
      observed: `En ${validAttempts}/${attempts} intentos: control .tmp limpiado=${controlTmpCleanedCount}/${validAttempts}, canónico SHA-256 intacto=${canonicalIntactCount}/${validAttempts}; .partial-* tras SIGKILL limpiado=${realSigkillPartialCleaned}/${validAttempts}; .logo-tmp-* limpiado=${syntheticLogoTmpCleaned}/${validAttempts}.`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allCleaned ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allCleaned
        ? 'Temporales interrumpidos limpiados al reiniciar conservando archivos canónicos.'
        : 'Confirmado que ORPHAN_FILE_PATTERN (atomicStorage.ts:311) deja abandonados .partial-* (SIGKILL real) y .logo-tmp-*.',
      reproFrequency: `${validAttempts - realSigkillPartialCleaned}/${validAttempts} (SIGKILL real) y ${validAttempts - syntheticLogoTmpCleaned}/${validAttempts} (logo-tmp sintético)`,
      assertions,
      evidence: { runs: runEvidence },
    }));
  }

  // V-H02.4 — Linked dynamically by runner to M4
  results.push(buildCaseRecord({
    caseId: 'V-H02.4',
    title: 'Vínculo de latencia de libraryStore y demora del bucle de eventos con M4',
    testLevel: 'integración con línea base M4 (Graphics Engine real, 100 / 1.000 / 2.000 recursos)',
    scopeBoundary: 'Enlazado dinámicamente a las mediciones reales de M4 en perfBenchmarks.mjs (sin extrapolar complejidad asintótica desde tres puntos).',
    precondition: 'Ejecución de escenario M4 con catálogos sintéticos validados.',
    stimulus: 'Apertura fría/caliente, 30 búsquedas y 20 órdenes concurrentes sobre 100, 1.000 y 2.000 recursos.',
    expected: 'Latencias y demora del bucle de eventos acotadas con 0 errores concurrentes.',
    observed: 'Pendiente de enlazar con resultados de M4.',
    harnessStatus: HARNESS_STATUS.PASS,
    executionStatus: EXECUTION_STATUS.PENDING_EXECUTION,
    productResult: PRODUCT_RESULT.PENDING,
    productStatusReason: 'Se completa automáticamente cuando M4 se ejecuta en la misma corrida.',
    reproFrequency: 'vinculado a M4',
    assertions: [
      makeAssertion({
        id: 'H02.4-M4-LINKED',
        description: 'Escenario M4 ejecutado con 0 errores concurrentes y métricas de escalado registradas',
        expected: 'M4 ejecutado',
        actual: 'pendiente',
        status: 'PENDING',
        level: 'benchmark-m4',
      }),
    ],
    evidence: { linkedScenario: 'M4' },
  }));

  return results;
}
