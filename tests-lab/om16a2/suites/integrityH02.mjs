/**
 * OBS MASTER V10 — OM-16B.1 Hardened H02 Suite (Library Reference Contracts & Fault/Concurrency Resilience).
 *
 * Zero-loophole strict verification for H02.1 and H02.2:
 * - Pre-delete assertion that all seeded references & physical files (SHA-256) exist before testing delete.
 * - Full 8-category protection matrix + protected->free transition + shared physical file + free-text decoy,
 *   tested across BOTH `POST /api/station/media-delete` AND `POST /api/station/library` (`asset.delete`).
 * - Verifies episode active & archived `assetIds` preservation in both `station.json` and `library.json`.
 * - Verifies real pinned history `restore-draft` -> `GET 200` + exact SHA-256 after engine restart.
 * - Demands that EVERY injected fault actually fired; never treats unreadable responses, missing catalog,
 *   or zero attempts as passing evidence.
 * - Deterministic concurrency (reference-first, delete-first for both draft & episode, non-interference control,
 *   and strict serialized race check banning double-reject or dangling refs).
 * - Pre-commit & post-commit interruption recovery verified across TWO consecutive engine restarts.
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

async function fetchMediaRaw(engine, url) {
  const res = await fetch(`${engine.baseUrl}${url}`, {
    headers: { Origin: engine.baseUrl },
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, buf, sha256: sha256Buf(buf) };
}

export async function runIntegrityH02({ attempts = 3, seed = DEFAULT_SEED, buildRoot = null, cases = null } = {}) {
  const { cleanupOrphanTemps } = await import('../../../src/server/atomicStorage.ts');
  const { isLibrary } = await import('../../../src/utils/libraryCatalog.ts');
  const results = [];
  const wantCase = (id) => !cases || cases.includes(id.toUpperCase());

  // =========================================================================
  // V-H02.1 — Full 8-category media reference protection + bypass guard + transition + shared file
  // =========================================================================
  if (wantCase('V-H02.1')) {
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
    let libraryBypassBlockedAllCount = 0;
    let freeLegitimatelyDeletedCount = 0;
    let pinnedRecoveryIntactCount = 0;
    let episodeLinksIntactCount = 0;
    let protectedToFreeTransitionCount = 0;
    let sharedFileProtectedCount = 0;
    let preSeedVerifiedCount = 0;
    let publishedQueryVariantOkCount = 0;
    let hotCacheTruncatedFailClosedOkCount = 0;
    let stationMemoryDiskDivergenceSafeCount = 0;
    let presetsFileDisappearedFailClosedCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16b1-h02-1-');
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
          if (res.status !== 201 || !res.json?.asset?.id || !res.json?.asset?.url) {
            throw new Error(`Upload ${label} failed: HTTP ${res.status} ${res.text}`);
          }
          return { ...res.json.asset, expectedSha256, filename: res.json.asset.url.split('/').pop() };
        };

        const aPublished = await uploadPng('ref-published');
        const aDraftStd = await uploadPng('ref-draft-standard');
        const aDraftCustom = await uploadPng('ref-draft-custom');
        const aPinned = await uploadPng('ref-pinned-history');
        const aPreset = await uploadPng('ref-studio-preset');
        const aEpActive = await uploadPng('ref-episode-active');
        const aEpArchived = await uploadPng('ref-episode-archived');
        const aFree = await uploadPng('ref-free-unreferenced');
        const aTransition = await uploadPng('ref-protected-to-free');
        const aShared = await uploadPng('ref-shared-physical');

        // Seed second catalog entry sharing aShared's exact physical local file URL
        const sharedAliasId = `shared-alias-${i}`;
        const aliasSave = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'asset.save',
            asset: {
              id: sharedAliasId,
              name: 'Alias compartido del archivo físico',
              type: 'image',
              url: aShared.url,
              sizeBytes: aShared.sizeBytes,
              uploadedAt: new Date().toISOString(),
              tags: ['compartido'],
            },
          }),
        });
        if (aliasSave.status !== 200) throw new Error(`Shared alias save failed: ${aliasSave.status} ${aliasSave.text}`);

        // Attach structured references AND a free-text decoy mentioning aFree's URL/ID in headline text (MUST NOT block aFree!)
        const drafts = structuredClone(stationSeed.draftComponents);
        const customDrafts = structuredClone(stationSeed.draftCustomComponents);
        drafts.banner.layers = [{ id: 'l-pub', kind: 'image', name: 'PubImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aPublished.url }];
        drafts['lower-third'].layers = [{ id: 'l-drf-std', kind: 'image', name: 'DrfStdImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aDraftStd.url }];
        drafts.section.layers = [{ id: 'l-trans', kind: 'image', name: 'TransImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aTransition.url }];
        drafts.editorial.content = {
          ...drafts.editorial.content,
          headline: `Texto libre con señuelo ${aFree.url} ${aFree.id}`,
        };
        customDrafts[customDraftId].layers = [{ id: 'l-drf-cst', kind: 'image', name: 'DrfCstImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aDraftCustom.url }];
        drafts.quote.layers = [{ id: 'l-pin', kind: 'image', name: 'PinImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aPinned.url }];

        const epActive = { ...stationSeed.episode, assetIds: [aEpActive.id, sharedAliasId] };
        const epArchived = { ...buildSyntheticEpisode(rng, 550 + i), assetIds: [aEpArchived.id] };

        const stPatch = await engine.request('/api/station/state', {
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
        if (stPatch.status !== 200) throw new Error(`Seed state failed: ${stPatch.status} ${stPatch.text}`);

        const pubBanner = await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
        });
        if (pubBanner.status !== 200) throw new Error(`Publish banner failed: ${pubBanner.status} ${pubBanner.text}`);

        // Save + pin revision on quote, then clear quote draft so aPinned exists ONLY in pinned history
        const revSave = await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'save', id: 'quote', label: 'PinnedWithMedia' }),
        });
        const revPin = await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'pin', id: 'quote', version: 1 }),
        });
        if (revSave.status !== 200 || revPin.status !== 200) throw new Error('Pinned revision seed failed');

        drafts.quote.layers = [];
        const clearQuote = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: drafts }),
        });
        if (clearQuote.status !== 200) throw new Error(`Clear quote draft failed: ${clearQuote.status}`);

        // Save reusable composition preset referencing aPreset
        const presetId = `preset_om16b1_${i}`;
        const presetRes = await engine.request('/api/station/studio-presets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'save',
            preset: {
              id: presetId,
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

        // Save both active and archived episodes in library.json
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

        // PRE-DELETE VERIFICATION: confirm EVERY reference and physical file exists BEFORE attempting delete!
        const preState = (await engine.request('/api/station/state')).json?.state;
        const preLib = (await engine.request('/api/station/library')).json?.library;
        const prePresets = (await engine.request('/api/station/studio-presets')).json?.presets;
        const preRefsVerified = Boolean(
          preState?.components?.banner?.layers?.some((l) => l.assetUrl === aPublished.url)
          && preState?.draftComponents?.['lower-third']?.layers?.some((l) => l.assetUrl === aDraftStd.url)
          && preState?.draftCustomComponents?.[customDraftId]?.layers?.some((l) => l.assetUrl === aDraftCustom.url)
          && preState?.publicationHistory?.quote?.revisions?.some((r) => r.pinned && r.config?.layers?.some((l) => l.assetUrl === aPinned.url))
          && prePresets?.some((p) => p.id === presetId && p.composition?.layers?.some((l) => l.assetUrl === aPreset.url))
          && preState?.episode?.assetIds?.includes(aEpActive.id)
          && preLib?.episodes?.find((e) => e.id === epActive.id)?.assetIds?.includes(aEpActive.id)
          && preLib?.episodes?.find((e) => e.id === epArchived.id)?.assetIds?.includes(aEpArchived.id)
          && preState?.draftComponents?.section?.layers?.some((l) => l.assetUrl === aTransition.url)
          && preLib?.assets?.filter((a) => a.url === aShared.url).length === 2,
        );
        if (!preRefsVerified) {
          throw new Error('Pre-delete verification failed: one or more seeded references did not exist before delete!');
        }

        const tryDeleteBothRoutes = async (category, asset, shouldBeProtected) => {
          // 1. Primary route: POST /api/station/media-delete
          const del = await engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: asset.id }),
          });
          // 2. Alternative route bypass test: POST /api/station/library { action: 'asset.delete' } (for protected cases)
          let libBypassStatus = null;
          let libBypassCode = null;
          if (shouldBeProtected) {
            const bypass = await engine.request('/api/station/library', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'asset.delete', id: asset.id }),
            });
            libBypassStatus = bypass.status;
            libBypassCode = bypass.json?.code ?? null;
          }
          const filePath = path.join(dirs.dataDir, 'media', asset.filename);
          const fileExistsNow = fs.existsSync(filePath);
          const contentShaMatchesNow = fileExistsNow ? sha256Buf(fs.readFileSync(filePath)) === asset.expectedSha256 : false;
          const getNow = await fetchMediaRaw(engine, asset.url);

          return {
            category,
            shouldBeProtected,
            assetId: asset.id,
            url: asset.url,
            expectedSha256: asset.expectedSha256,
            mediaDeleteHttpStatus: del.status,
            mediaDeleteCode: del.json?.code ?? null,
            libraryAssetDeleteHttpStatus: libBypassStatus,
            libraryAssetDeleteCode: libBypassCode,
            fileExistsAfterDelete: fileExistsNow,
            contentShaMatchesAfterDelete: contentShaMatchesNow,
            getHttpStatusImmediate: getNow.status,
          };
        };

        const matrix = [
          await tryDeleteBothRoutes('published', aPublished, true),
          await tryDeleteBothRoutes('draft_standard', aDraftStd, true),
          await tryDeleteBothRoutes('draft_custom', aDraftCustom, true),
          await tryDeleteBothRoutes('pinned_history', aPinned, true),
          await tryDeleteBothRoutes('studio_preset', aPreset, true),
          await tryDeleteBothRoutes('episode_active', aEpActive, true),
          await tryDeleteBothRoutes('episode_archived', aEpArchived, true),
          await tryDeleteBothRoutes('free_unreferenced', aFree, false),
        ];

        // Transition test: aTransition is protected in section draft -> remove last reference -> now free & deletable!
        const transBlockedRes = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aTransition.id }),
        });
        const transFileAfterBlock = fs.existsSync(path.join(dirs.dataDir, 'media', aTransition.filename));
        const transStillReadable = (await fetchMediaRaw(engine, aTransition.url)).status === 200;
        // Remove last reference from section draft
        drafts.section.layers = [];
        const clearTransRef = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: drafts }),
        });
        const transDeleteAfterFree = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aTransition.id }),
        });

        // Shared physical file test: delete unreferenced aShared entry while sharedAliasId (linked to epActive) still shares the physical file!
        const sharedDeleteRes = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aShared.id }),
        });
        const sharedPhysicalStillExistsImmediate = fs.existsSync(path.join(dirs.dataDir, 'media', aShared.filename));

        // Full engine restart to verify durability of files, SHA-256, catalog, relations & history recovery
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });

        const stateAfter = (await engine.request('/api/station/state')).json?.state;
        const libAfter = (await engine.request('/api/station/library')).json?.library;
        const presetsAfter = (await engine.request('/api/station/studio-presets')).json?.presets;

        for (const item of matrix) {
          const getRestart = await fetchMediaRaw(engine, item.url);
          const libEntry = libAfter?.assets?.find((a) => a.id === item.assetId);
          item.httpStatusAfterRestart = getRestart.status;
          item.inCatalogAfterRestart = Boolean(libEntry);
          item.isMissingAfterRestart = libEntry ? libEntry.isMissing : null;
          item.contentShaMatchesAfterRestart = getRestart.status === 200 && getRestart.sha256 === item.expectedSha256;
          item.fileExistsAfterRestart = fs.existsSync(path.join(dirs.dataDir, 'media', item.url.split('/').pop()));

          // Check relation intact for each protected category
          let relationIntact = true;
          if (item.category === 'published') {
            relationIntact = Boolean(stateAfter?.components?.banner?.layers?.some((l) => l.assetUrl === item.url));
          } else if (item.category === 'draft_standard') {
            relationIntact = Boolean(stateAfter?.draftComponents?.['lower-third']?.layers?.some((l) => l.assetUrl === item.url));
          } else if (item.category === 'draft_custom') {
            relationIntact = Boolean(stateAfter?.draftCustomComponents?.[customDraftId]?.layers?.some((l) => l.assetUrl === item.url));
          } else if (item.category === 'pinned_history') {
            relationIntact = Boolean(stateAfter?.publicationHistory?.quote?.revisions?.some((r) => r.pinned && r.config?.layers?.some((l) => l.assetUrl === item.url)));
          } else if (item.category === 'studio_preset') {
            relationIntact = Boolean(presetsAfter?.some((p) => p.id === presetId && p.composition?.layers?.some((l) => l.assetUrl === item.url)));
          } else if (item.category === 'episode_active') {
            relationIntact = Boolean(
              stateAfter?.episode?.assetIds?.includes(item.assetId)
              && libAfter?.episodes?.find((e) => e.id === epActive.id)?.assetIds?.includes(item.assetId),
            );
          } else if (item.category === 'episode_archived') {
            relationIntact = Boolean(
              libAfter?.episodes?.find((e) => e.id === epArchived.id)?.assetIds?.includes(item.assetId),
            );
          }
          item.relationIntactAfterRestart = relationIntact;

          const publishedCodeOk = item.category !== 'published' || item.mediaDeleteCode === 'MEDIA_IN_USE_PUBLISHED';
          item.propertySatisfied = item.shouldBeProtected
            ? Boolean(
                item.mediaDeleteHttpStatus === 409
                && publishedCodeOk
                && item.libraryAssetDeleteHttpStatus === 409
                && item.fileExistsAfterDelete
                && item.contentShaMatchesAfterDelete
                && item.getHttpStatusImmediate === 200
                && item.fileExistsAfterRestart
                && item.httpStatusAfterRestart === 200
                && item.contentShaMatchesAfterRestart
                && item.inCatalogAfterRestart
                && item.isMissingAfterRestart === false
                && item.relationIntactAfterRestart,
              )
            : Boolean(
                item.mediaDeleteHttpStatus === 200
                && !item.fileExistsAfterDelete
                && item.getHttpStatusImmediate === 404
                && !item.fileExistsAfterRestart
                && item.httpStatusAfterRestart === 404
                && !item.inCatalogAfterRestart,
              );
        }

        // Verify pinned history real restoration after restart
        const restorePinned = await engine.request('/api/station/publications', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'restore-draft', id: 'quote', version: 1 }),
        });
        const restoredPinnedUrl = restorePinned.json?.draft?.layers?.[0]?.assetUrl ?? null;
        let restoredPinnedGetStatus = null;
        let restoredPinnedShaMatches = false;
        if (restorePinned.status === 200 && restoredPinnedUrl) {
          const rr = await fetchMediaRaw(engine, restoredPinnedUrl);
          restoredPinnedGetStatus = rr.status;
          restoredPinnedShaMatches = rr.status === 200 && rr.sha256 === aPinned.expectedSha256;
        }

        // Verify transition asset is completely gone after restart
        const transAfterRestartGet = await fetchMediaRaw(engine, aTransition.url);
        const transInCatalogAfterRestart = Boolean(libAfter?.assets?.some((a) => a.id === aTransition.id));
        const transitionOk = Boolean(
          transBlockedRes.status === 409
          && transFileAfterBlock
          && transStillReadable
          && clearTransRef.status === 200
          && transDeleteAfterFree.status === 200
          && transAfterRestartGet.status === 404
          && !transInCatalogAfterRestart
          && !fs.existsSync(path.join(dirs.dataDir, 'media', aTransition.filename)),
        );

        // Verify shared physical file survived deletion of unreferenced alias entry
        const sharedGetAfterRestart = await fetchMediaRaw(engine, aShared.url);
        const sharedAliasEntryAfterRestart = libAfter?.assets?.find((a) => a.id === sharedAliasId);
        const sharedEpisodeStillLinked = Boolean(
          libAfter?.episodes?.find((e) => e.id === epActive.id)?.assetIds?.includes(sharedAliasId)
          && stateAfter?.episode?.assetIds?.includes(sharedAliasId),
        );
        const sharedOk = Boolean(
          sharedPhysicalStillExistsImmediate
          && sharedGetAfterRestart.status === 200
          && sharedGetAfterRestart.sha256 === aShared.expectedSha256
          && sharedAliasEntryAfterRestart
          && sharedAliasEntryAfterRestart.isMissing === false
          && sharedEpisodeStillLinked,
        );

        const epLinksOk = Boolean(
          stateAfter?.episode?.assetIds?.includes(aEpActive.id)
          && libAfter?.episodes?.find((e) => e.id === epActive.id)?.assetIds?.includes(aEpActive.id)
          && libAfter?.episodes?.find((e) => e.id === epArchived.id)?.assetIds?.includes(aEpArchived.id),
        );
        const bypassBlockedAll = matrix.filter((m) => m.shouldBeProtected).every((m) => m.libraryAssetDeleteHttpStatus === 409);

        // -----------------------------------------------------------------
        // R1.1: Published local image with `?v=2` query param on banner.layers[0].assetUrl
        //       + independent library asset.delete bypass + restart + late query-variant write
        // -----------------------------------------------------------------
        const dirsR11 = createIsolatedRuntimeDir('om16b1-r11-');
        let engR11 = null;
        let r11Evidence = null;
        let publishedQueryVariantOk = false;
        try {
          engR11 = await spawnIsolatedEngine({ dataDir: dirsR11.dataDir, keepDir: true, buildRoot });
          const seedR11 = await buildSyntheticStation(seed + 710 + i, { customCount: 0 });
          const upQueryBytes = createSyntheticPngWithTag(`r11-pub-query-${i}`);
          const upQuerySha = sha256Buf(upQueryBytes);
          const upQuery = await engR11.request('/api/station/media', {
            method: 'POST',
            headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r11-banner-v2.png' },
            body: upQueryBytes,
          });
          if (upQuery.status !== 201 || !upQuery.json?.asset?.id) throw new Error(`R1.1 upload failed: ${upQuery.status}`);
          const aQ = upQuery.json.asset;
          const queryUrl = `${aQ.url}?v=2`;
          const upQueryBytes2 = createSyntheticPngWithTag(`r11-pub-query-lib-${i}`);
          const upQuerySha2 = sha256Buf(upQueryBytes2);
          const upQuery2 = await engR11.request('/api/station/media', {
            method: 'POST',
            headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r11-lib-v2.png' },
            body: upQueryBytes2,
          });
          if (upQuery2.status !== 201 || !upQuery2.json?.asset?.id) throw new Error(`R1.1 upload #2 failed: ${upQuery2.status}`);
          const aQ2 = upQuery2.json.asset;
          const queryUrl2 = `${aQ2.url}?v=2#hero`;

          const draftsR11 = structuredClone(seedR11.draftComponents);
          draftsR11.banner.layers = [{
            id: 'l-r11-v2',
            kind: 'image',
            name: 'BannerQueryV2',
            x: 0,
            y: 0,
            width: 320,
            height: 180,
            rotation: 0,
            opacity: 1,
            zIndex: 5,
            assetUrl: queryUrl,
          }];
          draftsR11['lower-third'].layers = [{
            id: 'l-r11-lib-v2',
            kind: 'image',
            name: 'LowerThirdQueryV2',
            x: 0,
            y: 0,
            width: 320,
            height: 180,
            rotation: 0,
            opacity: 1,
            zIndex: 5,
            assetUrl: queryUrl2,
          }];
          const patchR11 = await engR11.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              episode: seedR11.episode,
              components: seedR11.components,
              draftComponents: draftsR11,
              countdown: seedR11.countdown,
            }),
          });
          const pubR11 = await engR11.request('/api/station/publications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
          });
          const pubR11Lt = await engR11.request('/api/station/publications', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'publish', id: 'lower-third', confirm: 'PUBLICAR' }),
          });
          const preStateR11 = (await engR11.request('/api/station/state')).json?.state;
          const preGetQuery = await fetchMediaRaw(engR11, queryUrl);
          const preGetQuery2 = await fetchMediaRaw(engR11, `${aQ2.url}?v=2`);
          const prePublishedExact = preStateR11?.components?.banner?.layers?.[0]?.assetUrl === queryUrl
            && preStateR11?.components?.['lower-third']?.layers?.[0]?.assetUrl === queryUrl2;

          // Independent route tests: media-delete on aQ, library asset.delete on independent aQ2
          const delMediaR11 = await engR11.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aQ.id }),
          });
          const delLibR11 = await engR11.request('/api/station/library', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'asset.delete', id: aQ2.id }),
          });

          // Late write with query+fragment variant of a deleted local resource MUST be rejected (409)
          const lateBytes = createSyntheticPngWithTag(`r11-late-query-${i}`);
          const upLateQ = await engR11.request('/api/station/media', {
            method: 'POST',
            headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r11-late-del.png' },
            body: lateBytes,
          });
          const aLateQ = upLateQ.json?.asset;
          const delLateQ = await engR11.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aLateQ.id }),
          });
          const draftsLateQ = structuredClone(draftsR11);
          draftsLateQ.quote.layers = [{
            id: 'l-late-q',
            kind: 'image',
            name: 'LateQuery',
            x: 0,
            y: 0,
            width: 100,
            height: 100,
            rotation: 0,
            opacity: 1,
            zIndex: 4,
            assetUrl: `${aLateQ.url}?v=9#frag`,
          }];
          const lateQueryPatch = await engR11.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ draftComponents: draftsLateQ }),
          });

          // Restart engine and verify BOTH published query-variant references, catalogs, and bytes survived
          await engR11.stop();
          engR11 = await spawnIsolatedEngine({ dataDir: dirsR11.dataDir, keepDir: true, buildRoot });
          const postStateR11 = (await engR11.request('/api/station/state')).json?.state;
          const postLibR11 = (await engR11.request('/api/station/library')).json?.library;
          const postGetBase = await fetchMediaRaw(engR11, aQ.url);
          const postGetQuery = await fetchMediaRaw(engR11, queryUrl);
          const postGetBase2 = await fetchMediaRaw(engR11, aQ2.url);
          const postEntryR11 = postLibR11?.assets?.find((a) => a.id === aQ.id);
          const postEntryR11Lib = postLibR11?.assets?.find((a) => a.id === aQ2.id);
          const postPublishedExact = postStateR11?.components?.banner?.layers?.[0]?.assetUrl === queryUrl
            && postStateR11?.components?.['lower-third']?.layers?.[0]?.assetUrl === queryUrl2;
          const noDanglingLateQ = !postStateR11?.draftComponents?.quote?.layers?.some((l) => String(l.assetUrl || '').includes(aLateQ.url));

          publishedQueryVariantOk = Boolean(
            patchR11.status === 200
            && pubR11.status === 200
            && pubR11Lt.status === 200
            && prePublishedExact
            && preGetQuery.status === 200
            && preGetQuery.sha256 === upQuerySha
            && preGetQuery2.status === 200
            && preGetQuery2.sha256 === upQuerySha2
            && delMediaR11.status === 409
            && delMediaR11.json?.code === 'MEDIA_IN_USE_PUBLISHED'
            && delLibR11.status === 409
            && delLibR11.json?.code === 'MEDIA_IN_USE_PUBLISHED'
            && postPublishedExact
            && postEntryR11
            && postEntryR11.isMissing === false
            && postEntryR11Lib
            && postEntryR11Lib.isMissing === false
            && postGetBase.status === 200
            && postGetBase.sha256 === upQuerySha
            && postGetQuery.status === 200
            && postGetQuery.sha256 === upQuerySha
            && postGetBase2.status === 200
            && postGetBase2.sha256 === upQuerySha2
            && delLateQ.status === 200
            && lateQueryPatch.status === 409
            && noDanglingLateQ,
          );
          r11Evidence = {
            patchStatus: patchR11.status,
            publishStatus: pubR11.status,
            publishLowerThirdStatus: pubR11Lt.status,
            prePublishedExact,
            preGetQueryStatus: preGetQuery.status,
            mediaDeleteStatus: delMediaR11.status,
            mediaDeleteCode: delMediaR11.json?.code ?? null,
            libraryAssetDeleteStatus: delLibR11.status,
            libraryAssetDeleteCode: delLibR11.json?.code ?? null,
            postRestartPublishedExact: postPublishedExact,
            postRestartInCatalog: Boolean(postEntryR11),
            postRestartLibAssetInCatalog: Boolean(postEntryR11Lib),
            postRestartIsMissing: postEntryR11?.isMissing ?? null,
            postRestartGetBaseStatus: postGetBase.status,
            postRestartGetQueryStatus: postGetQuery.status,
            postRestartShaOk: postGetBase.sha256 === upQuerySha && postGetQuery.sha256 === upQuerySha && postGetBase2.sha256 === upQuerySha2,
            lateQueryPatchStatus: lateQueryPatch.status,
            lateQueryPatchCode: lateQueryPatch.json?.code ?? null,
            noDanglingLateQ,
            ok: publishedQueryVariantOk,
          };
        } finally {
          if (engR11) await engR11.stop();
          dirsR11.cleanup();
        }

        // -----------------------------------------------------------------
        // R1.2: Fail-closed with LIVE engine & POPULATED in-memory caches
        //       when library.json OR station.json is truncated on disk separately
        // -----------------------------------------------------------------
        const runHotTruncatedCheck = async (targetFile) => {
          const dirsHot = createIsolatedRuntimeDir(`om16b1-r12-${targetFile.replace('.', '-')}-`);
          let engHot = null;
          try {
            engHot = await spawnIsolatedEngine({ dataDir: dirsHot.dataDir, keepDir: true, buildRoot });
            const seedHot = await buildSyntheticStation(seed + 740 + i, { customCount: 0 });
            const stRes = await engHot.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(seedHot),
            });
            if (stRes.status !== 200) throw new Error(`R1.2 seed state failed: ${stRes.status}`);
            const hotBytes = createSyntheticPngWithTag(`r12-hot-${targetFile}-${i}`);
            const hotSha = sha256Buf(hotBytes);
            const upHot = await engHot.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r12-${targetFile}.png` },
              body: hotBytes,
            });
            if (upHot.status !== 201 || !upHot.json?.asset?.id) throw new Error(`R1.2 upload failed: ${upHot.status}`);
            const aHot = upHot.json.asset;
            const hotFilename = aHot.url.split('/').pop();
            const hotFilePath = path.join(dirsHot.dataDir, 'media', hotFilename);

            // Populate both in-memory caches explicitly BEFORE truncating disk file
            await engHot.request('/api/station/state');
            await engHot.request('/api/station/library');

            const targetPath = path.join(dirsHot.dataDir, targetFile);
            const truncatedPayload = '{"truncated_by_r12":';
            fs.writeFileSync(targetPath, truncatedPayload, 'utf8');

            const delMedia = await engHot.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aHot.id }),
            });
            const delLib = await engHot.request('/api/station/library', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'asset.delete', id: aHot.id }),
            });

            const fileIntact = fs.existsSync(hotFilePath) && sha256Buf(fs.readFileSync(hotFilePath)) === hotSha;
            const truncatedBytesPreserved = fs.readFileSync(targetPath, 'utf8') === truncatedPayload;
            const ok = Boolean(
              delMedia.status === 409
              && delMedia.json?.code === 'MEDIA_DELETE_STATE_UNKNOWN'
              && delLib.status === 409
              && delLib.json?.code === 'MEDIA_DELETE_STATE_UNKNOWN'
              && fileIntact
              && truncatedBytesPreserved,
            );
            return {
              targetFile,
              mediaDeleteStatus: delMedia.status,
              mediaDeleteCode: delMedia.json?.code ?? null,
              libraryAssetDeleteStatus: delLib.status,
              libraryAssetDeleteCode: delLib.json?.code ?? null,
              fileIntact,
              truncatedBytesPreserved,
              ok,
            };
          } finally {
            if (engHot) await engHot.stop();
            dirsHot.cleanup();
          }
        };

        const r12Lib = await runHotTruncatedCheck('library.json');
        const r12Station = await runHotTruncatedCheck('station.json');
        const hotCacheTruncatedFailClosedOk = Boolean(r12Lib.ok && r12Station.ok);

        // -----------------------------------------------------------------
        // R2.1: Published in-memory state vs older valid disk station.json
        //       + inverse discrepancy (disk has ref, memory doesn't)
        //       + brand-new station control + coherent live free-resource control
        // -----------------------------------------------------------------
        const runStationForwardDivergence = async (routeKind) => {
          const dirsDiv = createIsolatedRuntimeDir(`om16b1-r21-fwd-${routeKind}-`);
          let engDiv = null;
          try {
            engDiv = await spawnIsolatedEngine({ dataDir: dirsDiv.dataDir, keepDir: true, buildRoot });
            const seedDiv = await buildSyntheticStation(seed + 810 + i, { customCount: 0 });
            const initPatch = await engDiv.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(seedDiv),
            });
            if (initPatch.status !== 200) throw new Error(`R2.1(${routeKind}) init state failed: ${initPatch.status}`);

            const aBytes = createSyntheticPngWithTag(`r21-fwd-${routeKind}-${i}`);
            const aSha = sha256Buf(aBytes);
            const upA = await engDiv.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r21-fwd-${routeKind}.png` },
              body: aBytes,
            });
            if (upA.status !== 201 || !upA.json?.asset?.id) throw new Error(`R2.1(${routeKind}) upload failed: ${upA.status}`);
            const a = upA.json.asset;
            const aFilename = a.url.split('/').pop();
            const aFilePath = path.join(dirsDiv.dataDir, 'media', aFilename);

            // Capture valid station.json bytes BEFORE linking A
            const stationPath = path.join(dirsDiv.dataDir, 'station.json');
            const olderStationBytes = fs.readFileSync(stationPath);

            // Link A to banner draft and publish
            const draftsDiv = structuredClone(seedDiv.draftComponents);
            draftsDiv.banner.layers = [{
              id: 'l-r21-pub',
              kind: 'image',
              name: 'R21Published',
              x: 0,
              y: 0,
              width: 320,
              height: 180,
              rotation: 0,
              opacity: 1,
              zIndex: 5,
              assetUrl: a.url,
            }];
            const linkPatch = await engDiv.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ draftComponents: draftsDiv }),
            });
            const pubRes = await engDiv.request('/api/station/publications', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
            });
            const preState = (await engDiv.request('/api/station/state')).json?.state;
            const preGet = await fetchMediaRaw(engDiv, a.url);
            const prePublishedOk = preState?.components?.banner?.layers?.[0]?.assetUrl === a.url
              && preGet.status === 200
              && preGet.sha256 === aSha;

            // Restore ONLY the older valid station.json bytes on disk while engine remains live
            fs.writeFileSync(stationPath, olderStationBytes);

            const delRes = routeKind === 'media-delete'
              ? await engDiv.request('/api/station/media-delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: a.id }),
                })
              : await engDiv.request('/api/station/library', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'asset.delete', id: a.id }),
                });

            // Immediately BEFORE restart: active state MUST still have A published (never silently reloaded older disk version!)
            const activeAfterState = (await engDiv.request('/api/station/state')).json?.state;
            const activeAfterGet = await fetchMediaRaw(engDiv, a.url);
            const libDiskAfter = JSON.parse(fs.readFileSync(path.join(dirsDiv.dataDir, 'library.json'), 'utf8'));
            const stationDiskUnchanged = Buffer.compare(fs.readFileSync(stationPath), olderStationBytes) === 0;
            const fileIntact = fs.existsSync(aFilePath) && sha256Buf(fs.readFileSync(aFilePath)) === aSha;
            const entryInDiskLib = Boolean(libDiskAfter?.assets?.some((x) => x.id === a.id));
            const activeStillPublished = activeAfterState?.components?.banner?.layers?.[0]?.assetUrl === a.url;
            const allowedCode = delRes.json?.code === 'MEDIA_IN_USE_PUBLISHED' || delRes.json?.code === 'MEDIA_DELETE_STATE_UNKNOWN';

            const ok = Boolean(
              linkPatch.status === 200
              && pubRes.status === 200
              && prePublishedOk
              && delRes.status === 409
              && allowedCode
              && activeStillPublished
              && activeAfterGet.status === 200
              && activeAfterGet.sha256 === aSha
              && fileIntact
              && entryInDiskLib
              && stationDiskUnchanged,
            );
            return {
              routeKind,
              prePublishedOk,
              deleteStatus: delRes.status,
              deleteCode: delRes.json?.code ?? null,
              activeStillPublishedBeforeRestart: activeStillPublished,
              getBeforeRestartStatus: activeAfterGet.status,
              fileIntact,
              entryInDiskLib,
              stationDiskUnchanged,
              ok,
            };
          } finally {
            if (engDiv) await engDiv.stop();
            dirsDiv.cleanup();
          }
        };

        const runStationInverseDivergence = async (routeKind) => {
          const dirsInv = createIsolatedRuntimeDir(`om16b1-r21-inv-${routeKind}-`);
          let engInv = null;
          try {
            engInv = await spawnIsolatedEngine({ dataDir: dirsInv.dataDir, keepDir: true, buildRoot });
            const seedInv = await buildSyntheticStation(seed + 830 + i, { customCount: 0 });
            const aBytes = createSyntheticPngWithTag(`r21-inv-${routeKind}-${i}`);
            const aSha = sha256Buf(aBytes);
            const upA = await engInv.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r21-inv-${routeKind}.png` },
              body: aBytes,
            });
            if (upA.status !== 201 || !upA.json?.asset?.id) throw new Error(`R2.1-inv(${routeKind}) upload failed`);
            const a = upA.json.asset;
            const aFilename = a.url.split('/').pop();
            const aFilePath = path.join(dirsInv.dataDir, 'media', aFilename);

            // First persist a valid station.json WITH A linked to banner draft, copy its valid bytes
            const draftsWithA = structuredClone(seedInv.draftComponents);
            draftsWithA.banner.layers = [{
              id: 'l-r21-inv',
              kind: 'image',
              name: 'R21Inverse',
              x: 0,
              y: 0,
              width: 240,
              height: 120,
              rotation: 0,
              opacity: 1,
              zIndex: 5,
              assetUrl: a.url,
            }];
            const pWithA = await engInv.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ...seedInv, draftComponents: draftsWithA }),
            });
            if (pWithA.status !== 200) throw new Error(`R2.1-inv(${routeKind}) seed with A failed`);
            const stationPath = path.join(dirsInv.dataDir, 'station.json');
            const stationWithABytes = fs.readFileSync(stationPath);

            // Now clear A from live memory & disk via PATCH so memory does NOT reference A
            const pWithoutA = await engInv.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ draftComponents: seedInv.draftComponents }),
            });
            if (pWithoutA.status !== 200) throw new Error(`R2.1-inv(${routeKind}) clear A failed`);

            // Replace ONLY disk station.json with the valid snapshot that references A
            fs.writeFileSync(stationPath, stationWithABytes);

            const delRes = routeKind === 'media-delete'
              ? await engInv.request('/api/station/media-delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: a.id }),
                })
              : await engInv.request('/api/station/library', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'asset.delete', id: a.id }),
                });

            const getNow = await fetchMediaRaw(engInv, a.url);
            const libDiskAfter = JSON.parse(fs.readFileSync(path.join(dirsInv.dataDir, 'library.json'), 'utf8'));
            const fileIntact = fs.existsSync(aFilePath) && sha256Buf(fs.readFileSync(aFilePath)) === aSha;
            const entryInDiskLib = Boolean(libDiskAfter?.assets?.some((x) => x.id === a.id));
            const ok = Boolean(
              delRes.status === 409
              && getNow.status === 200
              && getNow.sha256 === aSha
              && fileIntact
              && entryInDiskLib,
            );
            return {
              routeKind,
              deleteStatus: delRes.status,
              deleteCode: delRes.json?.code ?? null,
              getStatus: getNow.status,
              fileIntact,
              entryInDiskLib,
              ok,
            };
          } finally {
            if (engInv) await engInv.stop();
            dirsInv.cleanup();
          }
        };

        // Positive controls for R2.1: brand-new station (no station.json) + coherent live station free resource
        const runStationCoherentControls = async () => {
          const dirsBrandNew = createIsolatedRuntimeDir('om16b1-r21-new-');
          let engNew = null;
          try {
            engNew = await spawnIsolatedEngine({ dataDir: dirsBrandNew.dataDir, keepDir: true, buildRoot });
            const bytesNew = createSyntheticPngWithTag(`r21-new-${i}`);
            const upNew = await engNew.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r21-brand-new.png' },
              body: bytesNew,
            });
            const aNew = upNew.json?.asset;
            const stationExistedBefore = fs.existsSync(path.join(dirsBrandNew.dataDir, 'station.json'));
            const delNew = await engNew.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aNew.id }),
            });
            const getNewAfter = await fetchMediaRaw(engNew, aNew.url);

            // Now persist a coherent station.json and delete another free resource
            const seedCoh = await buildSyntheticStation(seed + 850 + i, { customCount: 0 });
            const pCoh = await engNew.request('/api/station/state', {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(seedCoh),
            });
            const bytesCoh = createSyntheticPngWithTag(`r21-coh-${i}`);
            const upCoh = await engNew.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r21-coherent-free.png' },
              body: bytesCoh,
            });
            const aCoh = upCoh.json?.asset;
            const delCoh = await engNew.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aCoh.id }),
            });
            const getCohAfter = await fetchMediaRaw(engNew, aCoh.url);
            return {
              brandNewStationHadNoFile: !stationExistedBefore,
              brandNewDeleteStatus: delNew.status,
              brandNewGetAfterStatus: getNewAfter.status,
              coherentPatchStatus: pCoh.status,
              coherentDeleteStatus: delCoh.status,
              coherentGetAfterStatus: getCohAfter.status,
              ok: Boolean(
                !stationExistedBefore
                && delNew.status === 200
                && getNewAfter.status === 404
                && pCoh.status === 200
                && delCoh.status === 200
                && getCohAfter.status === 404,
              ),
            };
          } finally {
            if (engNew) await engNew.stop();
            dirsBrandNew.cleanup();
          }
        };

        const r21FwdMedia = await runStationForwardDivergence('media-delete');
        const r21FwdLib = await runStationForwardDivergence('library-asset-delete');
        const r21InvMedia = await runStationInverseDivergence('media-delete');
        const r21InvLib = await runStationInverseDivergence('library-asset-delete');
        const r21Controls = await runStationCoherentControls();
        const stationMemoryDiskDivergenceSafeOk = Boolean(
          r21FwdMedia.ok && r21FwdLib.ok && r21InvMedia.ok && r21InvLib.ok && r21Controls.ok,
        );

        // -----------------------------------------------------------------
        // R2.3: Composition preset with studio-presets.json temporarily moved aside
        //       + separate media-delete & library asset.delete scenarios + restore & restart
        //       + positive controls (fresh station without presets; legitimate delete of last preset)
        // -----------------------------------------------------------------
        const runPresetsDisappearedScenario = async (routeKind) => {
          const dirsPre = createIsolatedRuntimeDir(`om16b1-r23-${routeKind}-`);
          let engPre = null;
          try {
            engPre = await spawnIsolatedEngine({ dataDir: dirsPre.dataDir, keepDir: true, buildRoot });
            const seedPre = await buildSyntheticStation(seed + 870 + i, { customCount: 0 });
            const aBytes = createSyntheticPngWithTag(`r23-${routeKind}-${i}`);
            const aSha = sha256Buf(aBytes);
            const upA = await engPre.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r23-${routeKind}.png` },
              body: aBytes,
            });
            if (upA.status !== 201 || !upA.json?.asset?.id) throw new Error(`R2.3(${routeKind}) upload failed`);
            const a = upA.json.asset;
            const pid = `preset_r23_${routeKind}_${i}`;
            const savePreset = await engPre.request('/api/station/studio-presets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'save',
                preset: {
                  id: pid,
                  name: 'Preset R2.3 composición',
                  kind: 'composition',
                  createdAt: new Date().toISOString(),
                  sourceType: 'editorial',
                  composition: {
                    content: seedPre.draftComponents.editorial.content,
                    font: seedPre.draftComponents.editorial.font,
                    geometry: seedPre.draftComponents.editorial.geometry,
                    animation: seedPre.draftComponents.editorial.animation,
                    layerOverrides: {},
                    layers: [{ id: 'l-r23', kind: 'image', name: 'R23Img', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: a.url }],
                  },
                },
              }),
            });
            if (savePreset.status !== 200) throw new Error(`R2.3(${routeKind}) preset save failed`);

            // Confirm initial block (409)
            const initialDel = await engPre.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: a.id }),
            });

            // Temporarily move studio-presets.json aside within the same live session
            const presetsPath = path.join(dirsPre.dataDir, 'studio-presets.json');
            const presetsBackup = path.join(dirsPre.dataDir, 'studio-presets.json.aside');
            fs.renameSync(presetsPath, presetsBackup);

            const delMissingPresets = routeKind === 'media-delete'
              ? await engPre.request('/api/station/media-delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: a.id }),
                })
              : await engPre.request('/api/station/library', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'asset.delete', id: a.id }),
                });

            // Restore studio-presets.json and restart engine to confirm full integrity
            fs.renameSync(presetsBackup, presetsPath);
            await engPre.stop();
            engPre = await spawnIsolatedEngine({ dataDir: dirsPre.dataDir, keepDir: true, buildRoot });

            const libAfter = (await engPre.request('/api/station/library')).json?.library;
            const presetsAfter = (await engPre.request('/api/station/studio-presets')).json?.presets;
            const getAfter = await fetchMediaRaw(engPre, a.url);
            const entryAfter = libAfter?.assets?.find((x) => x.id === a.id);
            const presetAssocAfter = Boolean(presetsAfter?.some((p) => p.id === pid && p.composition?.layers?.some((l) => l.assetUrl === a.url)));

            const ok = Boolean(
              initialDel.status === 409
              && delMissingPresets.status === 409
              && delMissingPresets.json?.code === 'MEDIA_DELETE_STATE_UNKNOWN'
              && Boolean(entryAfter)
              && entryAfter.isMissing === false
              && presetAssocAfter
              && getAfter.status === 200
              && getAfter.sha256 === aSha,
            );
            return {
              routeKind,
              initialDeleteStatus: initialDel.status,
              deleteWhilePresetsAsideStatus: delMissingPresets.status,
              deleteWhilePresetsAsideCode: delMissingPresets.json?.code ?? null,
              afterRestartEntryPresent: Boolean(entryAfter),
              afterRestartIsMissing: entryAfter?.isMissing ?? null,
              afterRestartPresetAssocIntact: presetAssocAfter,
              afterRestartGetStatus: getAfter.status,
              afterRestartShaMatches: getAfter.sha256 === aSha,
              ok,
            };
          } finally {
            if (engPre) await engPre.stop();
            dirsPre.cleanup();
          }
        };

        const runPresetsPositiveControls = async () => {
          const dirsPreCtrl = createIsolatedRuntimeDir('om16b1-r23-ctrl-');
          let engPreCtrl = null;
          try {
            engPreCtrl = await spawnIsolatedEngine({ dataDir: dirsPreCtrl.dataDir, keepDir: true, buildRoot });
            const seedCtrl = await buildSyntheticStation(seed + 890 + i, { customCount: 0 });
            // Control 1: Brand-new station without studio-presets.json -> delete free asset succeeds (200)
            const upFresh = await engPreCtrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r23-fresh-free.png' },
              body: createSyntheticPngWithTag(`r23-fresh-${i}`),
            });
            const aFresh = upFresh.json?.asset;
            const presetsFileAbsentInitially = !fs.existsSync(path.join(dirsPreCtrl.dataDir, 'studio-presets.json'));
            const delFresh = await engPreCtrl.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aFresh.id }),
            });
            const getFreshAfter = await fetchMediaRaw(engPreCtrl, aFresh.url);

            // Control 2: Save single preset referencing aLast -> legitimately delete that last preset -> delete aLast succeeds (200)
            const upLast = await engPreCtrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'r23-last-preset.png' },
              body: createSyntheticPngWithTag(`r23-last-${i}`),
            });
            const aLast = upLast.json?.asset;
            const lastPid = `preset_r23_last_${i}`;
            const saveLast = await engPreCtrl.request('/api/station/studio-presets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'save',
                preset: {
                  id: lastPid,
                  name: 'Último preset a borrar legítimamente',
                  kind: 'composition',
                  createdAt: new Date().toISOString(),
                  sourceType: 'editorial',
                  composition: {
                    content: seedCtrl.draftComponents.editorial.content,
                    font: seedCtrl.draftComponents.editorial.font,
                    geometry: seedCtrl.draftComponents.editorial.geometry,
                    animation: seedCtrl.draftComponents.editorial.animation,
                    layerOverrides: {},
                    layers: [{ id: 'l-r23-last', kind: 'image', name: 'LastImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aLast.url }],
                  },
                },
              }),
            });
            const delLastPreset = await engPreCtrl.request('/api/station/studio-presets', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'delete', id: lastPid }),
            });
            const delAfterLastPresetRemoved = await engPreCtrl.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aLast.id }),
            });
            const getLastAfter = await fetchMediaRaw(engPreCtrl, aLast.url);

            return {
              presetsFileAbsentInitially,
              freshFreeDeleteStatus: delFresh.status,
              freshGetAfterStatus: getFreshAfter.status,
              saveLastPresetStatus: saveLast.status,
              deleteLastPresetStatus: delLastPreset.status,
              deleteAssetAfterLastPresetStatus: delAfterLastPresetRemoved.status,
              lastAssetGetAfterStatus: getLastAfter.status,
              ok: Boolean(
                presetsFileAbsentInitially
                && delFresh.status === 200
                && getFreshAfter.status === 404
                && saveLast.status === 200
                && delLastPreset.status === 200
                && delAfterLastPresetRemoved.status === 200
                && getLastAfter.status === 404,
              ),
            };
          } finally {
            if (engPreCtrl) await engPreCtrl.stop();
            dirsPreCtrl.cleanup();
          }
        };

        const r23Media = await runPresetsDisappearedScenario('media-delete');
        const r23Lib = await runPresetsDisappearedScenario('library-asset-delete');
        const r23Controls = await runPresetsPositiveControls();
        const presetsFileDisappearedFailClosedOk = Boolean(r23Media.ok && r23Lib.ok && r23Controls.ok);

        validAttempts += 1;
        if (preRefsVerified) preSeedVerifiedCount += 1;
        if (bypassBlockedAll) libraryBypassBlockedAllCount += 1;
        if (epLinksOk) episodeLinksIntactCount += 1;
        if (transitionOk) protectedToFreeTransitionCount += 1;
        if (sharedOk) sharedFileProtectedCount += 1;
        if (restoredPinnedGetStatus === 200 && restoredPinnedShaMatches) pinnedRecoveryIntactCount += 1;
        if (publishedQueryVariantOk) publishedQueryVariantOkCount += 1;
        if (hotCacheTruncatedFailClosedOk) hotCacheTruncatedFailClosedOkCount += 1;
        if (stationMemoryDiskDivergenceSafeOk) stationMemoryDiskDivergenceSafeCount += 1;
        if (presetsFileDisappearedFailClosedOk) presetsFileDisappearedFailClosedCount += 1;

        for (const item of matrix) {
          if (item.shouldBeProtected && item.propertySatisfied) categoryProtectedCounts[item.category] += 1;
          if (!item.shouldBeProtected && item.propertySatisfied) freeLegitimatelyDeletedCount += 1;
        }

        runEvidence.push({
          attempt: i + 1,
          preRefsVerified,
          matrix: matrix.map(({ expectedSha256: _s, ...rest }) => rest),
          episodeLinksIntactAfterRestart: epLinksOk,
          pinnedRestoration: {
            restoreHttpStatus: restorePinned.status,
            restoredUrl: restoredPinnedUrl,
            getHttpStatus: restoredPinnedGetStatus,
            sha256Matches: restoredPinnedShaMatches,
          },
          protectedToFreeTransition: {
            blockedStatus: transBlockedRes.status,
            deleteAfterFreeStatus: transDeleteAfterFree.status,
            getAfterRestartStatus: transAfterRestartGet.status,
            ok: transitionOk,
          },
          sharedPhysicalFile: {
            deleteUnreferencedEntryStatus: sharedDeleteRes.status,
            physicalFileGetAfterRestart: sharedGetAfterRestart.status,
            sha256MatchesAfterRestart: sharedGetAfterRestart.sha256 === aShared.expectedSha256,
            aliasEntryPresentAndAvailable: Boolean(sharedAliasEntryAfterRestart && sharedAliasEntryAfterRestart.isMissing === false),
            episodeStillLinked: sharedEpisodeStillLinked,
            ok: sharedOk,
          },
          publishedQueryVariant: r11Evidence,
          hotCacheTruncatedFailClosed: {
            libraryJson: r12Lib,
            stationJson: r12Station,
            ok: hotCacheTruncatedFailClosedOk,
          },
          stationMemoryDiskDivergence: {
            forwardMediaDelete: r21FwdMedia,
            forwardLibraryDelete: r21FwdLib,
            inverseMediaDelete: r21InvMedia,
            inverseLibraryDelete: r21InvLib,
            coherentControls: r21Controls,
            ok: stationMemoryDiskDivergenceSafeOk,
          },
          presetsFileDisappearedFailClosed: {
            mediaDelete: r23Media,
            libraryAssetDelete: r23Lib,
            positiveControls: r23Controls,
            ok: presetsFileDisappearedFailClosedOk,
          },
        });
      } finally {
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const sufficientAttempts = validAttempts === attempts && validAttempts >= 1;
    const assertions = [
      makeAssertion({
        id: 'H02.1-PRECONDITION-REFS-VERIFIED',
        description: 'Todas las referencias y archivos físicos (SHA-256) verificados existentes antes de intentar la baja',
        expected: `${attempts}/${attempts}`,
        actual: `${preSeedVerifiedCount}/${validAttempts}`,
        status: sufficientAttempts && preSeedVerifiedCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      ...Object.entries(categoryProtectedCounts).map(([cat, okCount]) => makeAssertion({
        id: `H02.1-PROTECT-${cat.toUpperCase()}`,
        description: `Recurso en '${cat}' bloqueado con 409 en ambas rutas, SHA-256/GET 200/catálogo/relación íntegros antes y después del reinicio`,
        expected: `${attempts}/${attempts}`,
        actual: `${okCount}/${validAttempts}`,
        status: sufficientAttempts && okCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      })),
      makeAssertion({
        id: 'H02.1-PROTECT-PUBLISHED-QUERY-VARIANT',
        description: 'Medio local publicado con parámetro ?v=2 bloqueado con 409 MEDIA_IN_USE_PUBLISHED en ambas rutas, íntegro tras reinicio, y escritura tardía con variante ?v=9#frag rechazada con 409',
        expected: `${attempts}/${attempts}`,
        actual: `${publishedQueryVariantOkCount}/${validAttempts}`,
        status: sufficientAttempts && publishedQueryVariantOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-LIBRARY-ASSET-DELETE-NO-BYPASS',
        description: 'Ruta alternativa POST /api/station/library (action=asset.delete) tampoco elude la protección (409 en las 7 categorías)',
        expected: `${attempts}/${attempts}`,
        actual: `${libraryBypassBlockedAllCount}/${validAttempts}`,
        status: sufficientAttempts && libraryBypassBlockedAllCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-EPISODE-LINKS-PRESERVED',
        description: 'Vínculos assetIds de episodio activo (station + library) y archivado (library) intactos tras intentos de baja y reinicio',
        expected: `${attempts}/${attempts}`,
        actual: `${episodeLinksIntactCount}/${validAttempts}`,
        status: sufficientAttempts && episodeLinksIntactCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-PINNED-HISTORY-RECOVERY',
        description: 'Restauración real (restore-draft) del historial fijado tras reinicio entrega GET 200 con SHA-256 íntegro',
        expected: `${attempts}/${attempts}`,
        actual: `${pinnedRecoveryIntactCount}/${validAttempts}`,
        status: sufficientAttempts && pinnedRecoveryIntactCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-LEGITIMATE-FREE-DELETE',
        description: 'Recurso libre (incluso con señuelo en texto libre) eliminado legítimamente (200 -> 404 y ausente tras reinicio)',
        expected: `${attempts}/${attempts}`,
        actual: `${freeLegitimatelyDeletedCount}/${validAttempts}`,
        status: sufficientAttempts && freeLegitimatelyDeletedCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-PROTECTED-TO-FREE-TRANSITION',
        description: 'Recurso pasa de protegido (409) a libre (200 -> 404) al desaparecer su última referencia',
        expected: `${attempts}/${attempts}`,
        actual: `${protectedToFreeTransitionCount}/${validAttempts}`,
        status: sufficientAttempts && protectedToFreeTransitionCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-SHARED-PHYSICAL-FILE-PROTECTED',
        description: 'Archivo físico compartido por dos entradas del catálogo permanece íntegro si otra entrada activa aún lo referencia',
        expected: `${attempts}/${attempts}`,
        actual: `${sharedFileProtectedCount}/${validAttempts}`,
        status: sufficientAttempts && sharedFileProtectedCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-FAIL-CLOSED-HOT-CACHE-TRUNCATED',
        description: 'Con motor vivo y caché poblada, truncar library.json o station.json por separado devuelve 409 MEDIA_DELETE_STATE_UNKNOWN en ambas rutas sin alterar archivo físico ni bytes truncados',
        expected: `${attempts}/${attempts}`,
        actual: `${hotCacheTruncatedFailClosedOkCount}/${validAttempts}`,
        status: sufficientAttempts && hotCacheTruncatedFailClosedOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-fault-injection',
      }),
      makeAssertion({
        id: 'H02.1-STATION-MEMORY-DISK-DIVERGENCE-SAFE',
        description: 'Ante divergencia válida entre station.json en memoria y disco (directa o inversa), ambas rutas devuelven 409 sin destruir medio, catálogo ni recargar silenciosamente al aire; estación nueva y coherente permiten baja libre (200)',
        expected: `${attempts}/${attempts}`,
        actual: `${stationMemoryDiskDivergenceSafeCount}/${validAttempts}`,
        status: sufficientAttempts && stationMemoryDiskDivergenceSafeCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.1-PRESETS-FILE-DISAPPEARED-FAIL-CLOSED',
        description: 'Si studio-presets.json previamente conocido desaparece en la misma sesión, ambas rutas devuelven 409 MEDIA_DELETE_STATE_UNKNOWN conservando asociación y SHA-256 tras restituir y reiniciar; estación sin estilos y borrado legítimo del último preset permiten baja (200)',
        expected: `${attempts}/${attempts}`,
        actual: `${presetsFileDisappearedFailClosedCount}/${validAttempts}`,
        status: sufficientAttempts && presetsFileDisappearedFailClosedCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
    ];

    const failedIds = assertions.filter((a) => a.status !== 'PASS').map((a) => a.id);
    const allOk = failedIds.length === 0;

    results.push(buildCaseRecord({
      caseId: 'V-H02.1',
      title: 'Protección integral por modelo real (8 categorías, ?v=2, fail-closed en caché caliente, divergencia station memoria/disco, presets ausentes, bypass asset.delete, transición y archivo compartido)',
      testLevel: 'integración HTTP (media-delete + library asset.delete) + disco real (SHA-256) + reinicio completo de Graphics Engine',
      scopeBoundary: 'Verifica existencia previa de referencias, ambas rutas de baja, variantes ?v=2, cierre fail-closed ante archivos truncados, divergencia válida station.json memoria/disco, desaparición de studio-presets.json, integridad SHA-256, episodios, historial fijado, transición protegido->libre y archivo físico compartido.',
      precondition: 'Recursos PNG sintéticos con SHA-256 único en todas las categorías verificados en disco, catálogo y estación antes de la baja.',
      stimulus: 'Ejecutar POST /api/station/media-delete y POST /api/station/library (asset.delete), reiniciar motor, restaurar historial fijado, liberar referencia, probar ?v=2, truncado en caliente, divergencia memoria/disco de station.json, desaparición temporal de studio-presets.json y archivo compartido.',
      expected: '409 + conservación íntegra en las 7 categorías (incl. ?v=2), fail-closed 409 ante truncado, divergencia station memoria/disco y desaparición de studio-presets.json; 200 -> 404 en recurso libre, estación nueva y tras retirar última referencia/preset.',
      observed: allOk
        ? `Propiedad verificada en ${validAttempts}/${attempts} intentos: 7/7 categorías + variante ?v=2 + divergencia station memoria/disco + desaparición de studio-presets.json protegidas con 409 en ambas rutas, fail-closed en caché caliente verificado, SHA-256 y relaciones intactas tras reinicio, historial fijado restaurado (200), recurso libre y controles positivos eliminados (200->404).`
        : `Incumplimientos en ${validAttempts}/${attempts} intentos: fallaron ${failedIds.length} aserciones (${failedIds.join(', ')}).`,
      harnessStatus: sufficientAttempts ? HARNESS_STATUS.PASS : HARNESS_STATUS.FAIL,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Protección integral H02.1 (incluyendo R1.1, R1.2, R2.1 y R2.3) verificada en todas las categorías, rutas y escenarios de coherencia.'
        : `Violaciones detectadas en 4.2.0/candidato: ${failedIds.join(', ')}.`,
      reproFrequency: allOk ? `0/${validAttempts} defectos` : `${validAttempts}/${validAttempts} intentos con violaciones`,
      assertions,
      attemptStats: { requestedAttempts: attempts, validAttempts, completedRuns: runEvidence.length },
      evidence: {
        categoryProtectedCounts,
        publishedQueryVariantOkCount,
        hotCacheTruncatedFailClosedOkCount,
        stationMemoryDiskDivergenceSafeCount,
        presetsFileDisappearedFailClosedCount,
        libraryBypassBlockedAllCount,
        episodeLinksIntactCount,
        pinnedRecoveryIntactCount,
        freeLegitimatelyDeletedCount,
        protectedToFreeTransitionCount,
        sharedFileProtectedCount,
        runs: runEvidence,
      },
    }));
  }

  // =========================================================================
  // V-H02.2 — Faults (catalog write fail, physical fail+retry), deterministic concurrency, pre/post-commit crash recovery
  // =========================================================================
  if (wantCase('V-H02.2')) {
    let validAttempts = 0;
    let catalogFailStrictOkCount = 0;
    let physicalFailAndSingleRetryOkCount = 0;
    let refFirstStrictOkCount = 0;
    let deleteFirstStrictOkCount = 0;
    let nonInterferenceControlOkCount = 0;
    let concurrentRaceSerializedOkCount = 0;
    let preCommitCrashRecoveryOkCount = 0;
    let postCommitCrashRecoveryOkCount = 0;
    let lateAssetSaveAfterDeleteRejectedOkCount = 0;
    let commitOnValidatedDiskCatalogOkCount = 0;
    let sameIdUrlDivergenceFailClosedOkCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16b1-h02-2-');
      let engine = null;
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const mediaDir = path.join(dirs.dataDir, 'media');

        const uploadOne = async (tag) => {
          const bytes = createSyntheticPngWithTag(`${tag}-${i}`);
          const up = await engine.request('/api/station/media', {
            method: 'POST',
            headers: { 'Content-Type': 'image/png', 'X-File-Name': `${tag}.png` },
            body: bytes,
          });
          if (up.status !== 201 || !up.json?.asset?.id) throw new Error(`Upload ${tag} failed: ${up.status}`);
          return { ...up.json.asset, sha256: sha256Buf(bytes), filename: up.json.asset.url.split('/').pop() };
        };

        // Control asset that MUST remain untouched across all faults, concurrency & crash recoveries
        const aControlUntouched = await uploadOne('control-untouched');

        // -----------------------------------------------------------------
        // Scenario 1: Catalog persistence fails BEFORE commit (dataDir 0500, media/ 0700)
        // Strict: fault MUST activate (503 PERMISSION_DENIED), original file intact (SHA-256)
        // immediately AND readable after restart (isMissing=false), then clean retry succeeds.
        // -----------------------------------------------------------------
        const aCatFail = await uploadOne('fault-catalog');
        const catFailPath = path.join(mediaDir, aCatFail.filename);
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
        const catFailActivated = catFailRes.status === 503 && catFailRes.json?.code === 'PERMISSION_DENIED';
        const catFailFileIntactNow = fs.existsSync(catFailPath) && sha256Buf(fs.readFileSync(catFailPath)) === aCatFail.sha256;
        const catFailGetNow = await fetchMediaRaw(engine, aCatFail.url);

        // Restart engine to verify durable recovery after catalog failure
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const libAfterCatRestart = (await engine.request('/api/station/library')).json?.library;
        const catEntryAfterRestart = libAfterCatRestart?.assets?.find((a) => a.id === aCatFail.id);
        const catGetAfterRestart = await fetchMediaRaw(engine, aCatFail.url);
        const catRetryAfterRecover = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aCatFail.id }),
        });
        const catFailStrictOk = Boolean(
          catFailActivated
          && catFailFileIntactNow
          && catFailGetNow.status === 200
          && catFailGetNow.sha256 === aCatFail.sha256
          && catEntryAfterRestart
          && catEntryAfterRestart.isMissing === false
          && catGetAfterRestart.status === 200
          && catGetAfterRestart.sha256 === aCatFail.sha256
          && catRetryAfterRecover.status === 200
          && !fs.existsSync(catFailPath),
        );

        // -----------------------------------------------------------------
        // Scenario 2: Physical file operation fails (media/ 0500, dataDir 0700) + safe single retry
        // -----------------------------------------------------------------
        const aPhysFail = await uploadOne('fault-physical');
        const physFailPath = path.join(mediaDir, aPhysFail.filename);
        fs.chmodSync(mediaDir, 0o500);
        let physFailRes;
        try {
          physFailRes = await engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aPhysFail.id }),
          });
        } finally {
          fs.chmodSync(mediaDir, 0o700);
        }
        const physFailActivated = physFailRes.status >= 400 && Boolean(physFailRes.json?.error);
        const physFileIntactAfterFail = fs.existsSync(physFailPath) && sha256Buf(fs.readFileSync(physFailPath)) === aPhysFail.sha256;
        const libAfterPhysFail = (await engine.request('/api/station/library')).json?.library;
        const physEntryIntactAfterFail = Boolean(libAfterPhysFail?.assets?.find((a) => a.id === aPhysFail.id && a.isMissing === false));

        const physRetry1 = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aPhysFail.id }),
        });
        const physRetry2 = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aPhysFail.id }),
        });
        const physGetAfterRetry = await fetchMediaRaw(engine, aPhysFail.url);
        const libAfterPhysRetry = (await engine.request('/api/station/library')).json?.library;
        const physFailStrictOk = Boolean(
          physFailActivated
          && physFileIntactAfterFail
          && physEntryIntactAfterFail
          && physRetry1.status === 200
          && !fs.existsSync(physFailPath)
          && physGetAfterRetry.status === 404
          && !libAfterPhysRetry?.assets?.some((a) => a.id === aPhysFail.id)
          && physRetry2.status >= 400,
        );

        // -----------------------------------------------------------------
        // Scenario 3: Deterministic concurrency — Reference confirmed FIRST (draft + episode)
        // -----------------------------------------------------------------
        const stationSeed = await buildSyntheticStation(seed + 580 + i, { customCount: 1 });
        const seedStRes = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(stationSeed),
        });
        if (seedStRes.status !== 200) throw new Error(`Seed state H02.2 failed: ${seedStRes.status}`);

        const aRefFirstDraft = await uploadOne('ref-first-draft');
        const aRefFirstEp = await uploadOne('ref-first-ep');

        // Confirm draft reference first -> then media-delete MUST be 409
        const draftsRefFirst = structuredClone(stationSeed.draftComponents);
        draftsRefFirst.quote.layers = [{ id: 'l-rf', kind: 'image', name: 'RF', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aRefFirstDraft.url }];
        const rfDraftWrite = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: draftsRefFirst }),
        });
        const rfDraftDel = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aRefFirstDraft.id }),
        });

        // Confirm episode link first -> then media-delete MUST be 409
        const epRefFirst = { ...stationSeed.episode, assetIds: [aRefFirstEp.id] };
        const rfEpWrite = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'episode.save', episode: epRefFirst }),
        });
        const rfEpDel = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aRefFirstEp.id }),
        });

        const rfDraftGet = await fetchMediaRaw(engine, aRefFirstDraft.url);
        const rfEpGet = await fetchMediaRaw(engine, aRefFirstEp.url);
        const refFirstStrictOk = Boolean(
          rfDraftWrite.status === 200
          && rfDraftDel.status === 409
          && rfDraftGet.status === 200
          && rfDraftGet.sha256 === aRefFirstDraft.sha256
          && rfEpWrite.status === 200
          && rfEpDel.status === 409
          && rfEpGet.status === 200
          && rfEpGet.sha256 === aRefFirstEp.sha256,
        );

        // -----------------------------------------------------------------
        // Scenario 4: Deterministic concurrency — Delete confirmed FIRST -> late draft & episode writes REJECTED (409)
        //             PLUS non-interference control (unrelated write NOT blocked by historical broken ref!)
        // -----------------------------------------------------------------
        const aDelFirstDraft = await uploadOne('del-first-draft');
        const aDelFirstEp = await uploadOne('del-first-ep');

        const dfDelDraft = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aDelFirstDraft.id }),
        });
        const draftsLate = structuredClone(draftsRefFirst);
        draftsLate.section.layers = [{ id: 'l-late', kind: 'image', name: 'Late', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aDelFirstDraft.url }];
        const dfLateDraftPatch = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ draftComponents: draftsLate }),
        });

        const dfDelEp = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aDelFirstEp.id }),
        });
        const epLate = { ...epRefFirst, assetIds: [aRefFirstEp.id, aDelFirstEp.id] };
        const dfLateEpLibPost = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'episode.save', episode: epLate }),
        });
        const dfLateEpStationPatch = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ episode: epLate }),
        });

        const stateAfterLate = (await engine.request('/api/station/state')).json?.state;
        const libAfterLate = (await engine.request('/api/station/library')).json?.library;
        const noDanglingDraftAfterLate = !stateAfterLate?.draftComponents?.section?.layers?.some((l) => l.assetUrl === aDelFirstDraft.url);
        const noDanglingEpAfterLate = !libAfterLate?.episodes?.find((e) => e.id === epLate.id)?.assetIds?.includes(aDelFirstEp.id)
          && !stateAfterLate?.episode?.assetIds?.includes(aDelFirstEp.id);

        const deleteFirstStrictOk = Boolean(
          dfDelDraft.status === 200
          && dfLateDraftPatch.status === 409
          && noDanglingDraftAfterLate
          && dfDelEp.status === 200
          && dfLateEpLibPost.status === 409
          && dfLateEpStationPatch.status === 409
          && noDanglingEpAfterLate,
        );

        // Non-interference control: unrelated PATCH succeeds even if another document holds an unrelated historical missing URL
        const unrelatedPatchRes = await engine.request('/api/station/state', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ countdown: { ...stationSeed.countdown, remainingSeconds: 421 + i } }),
        });
        const nonInterferenceOk = unrelatedPatchRes.status === 200;

        // True concurrent race check (replacing weak `!concurrentDanglingCreated`):
        // MUST yield strictly ONE of the two coherent serialized outcomes — NEVER double-reject, NEVER dangling ref!
        const aRace = await uploadOne('true-race');
        const draftsRace = structuredClone(draftsRefFirst);
        draftsRace.chapter.layers = [{ id: 'l-race', kind: 'image', name: 'Race', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 5, assetUrl: aRace.url }];
        const [racePatchRes, raceDelRes] = await Promise.all([
          engine.request('/api/station/state', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ draftComponents: draftsRace }),
          }),
          engine.request('/api/station/media-delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: aRace.id }),
          }),
        ]);
        const stateAfterRace = (await engine.request('/api/station/state')).json?.state;
        const raceRefPresent = Boolean(stateAfterRace?.draftComponents?.chapter?.layers?.some((l) => l.assetUrl === aRace.url));
        const raceFileGet = await fetchMediaRaw(engine, aRace.url);
        const raceOutcomeRefWon = Boolean(
          racePatchRes.status === 200
          && raceDelRes.status === 409
          && raceRefPresent
          && raceFileGet.status === 200
          && raceFileGet.sha256 === aRace.sha256,
        );
        const raceOutcomeDelWon = Boolean(
          raceDelRes.status === 200
          && racePatchRes.status === 409
          && !raceRefPresent
          && raceFileGet.status === 404,
        );
        const concurrentRaceSerializedOk = raceOutcomeRefWon || raceOutcomeDelWon;

        // -----------------------------------------------------------------
        // Scenario 5: Interruption BEFORE commit and AFTER commit + TWO consecutive restarts
        // -----------------------------------------------------------------
        const aCrashPre = await uploadOne('crash-pre-commit');
        const aCrashPost = await uploadOne('crash-post-commit');

        // Stop engine cleanly before simulating process crash states at the two exact boundaries
        await engine.stop();
        engine = null;

        // Boundary A (PRE-COMMIT crash): file moved to staged path + tx journal written,
        // while library.json STILL contains aCrashPre (commit never happened).
        const preOpId = `op-pre-${i}`;
        const preOrigPath = path.join(mediaDir, aCrashPre.filename);
        const preStagedName = `.media-delete-staged-${preOpId}-${aCrashPre.filename}`;
        const preStagedPath = path.join(mediaDir, preStagedName);
        const preJournalPath = path.join(mediaDir, `.media-delete-tx-${preOpId}.json`);
        fs.renameSync(preOrigPath, preStagedPath);
        fs.writeFileSync(preJournalPath, JSON.stringify({
          version: 1,
          opId: preOpId,
          assetId: aCrashPre.id,
          url: aCrashPre.url,
          filename: aCrashPre.filename,
          stagedFilename: preStagedName,
          createdAt: new Date().toISOString(),
        }), { mode: 0o600 });

        // Boundary B (POST-COMMIT crash): library.json ALREADY removed aCrashPost (commit happened),
        // while staged physical file + tx journal remain on disk (crash before final unlink).
        const postOpId = `op-post-${i}`;
        const postOrigPath = path.join(mediaDir, aCrashPost.filename);
        const postStagedName = `.media-delete-staged-${postOpId}-${aCrashPost.filename}`;
        const postStagedPath = path.join(mediaDir, postStagedName);
        const postJournalPath = path.join(mediaDir, `.media-delete-tx-${postOpId}.json`);
        fs.renameSync(postOrigPath, postStagedPath);
        fs.writeFileSync(postJournalPath, JSON.stringify({
          version: 1,
          opId: postOpId,
          assetId: aCrashPost.id,
          url: aCrashPost.url,
          filename: aCrashPost.filename,
          stagedFilename: postStagedName,
          createdAt: new Date().toISOString(),
        }), { mode: 0o600 });
        const libFilePath = path.join(dirs.dataDir, 'library.json');
        const libDisk = JSON.parse(fs.readFileSync(libFilePath, 'utf8'));
        libDisk.assets = libDisk.assets.filter((a) => a.id !== aCrashPost.id);
        fs.writeFileSync(libFilePath, JSON.stringify(libDisk), { mode: 0o600 });

        // Restart #1: must roll back pre-commit (restore original) AND roll forward post-commit (delete staged)
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const libR1 = (await engine.request('/api/station/library')).json?.library;
        const preGetR1 = await fetchMediaRaw(engine, aCrashPre.url);
        const postGetR1 = await fetchMediaRaw(engine, aCrashPost.url);
        const ctrlGetR1 = await fetchMediaRaw(engine, aControlUntouched.url);
        const preEntryR1 = libR1?.assets?.find((a) => a.id === aCrashPre.id);
        const postEntryR1 = libR1?.assets?.find((a) => a.id === aCrashPost.id);
        const residualTxR1 = fs.readdirSync(mediaDir).filter((f) => f.startsWith('.media-delete-'));

        // Restart #2: must preserve identical coherent outcome (idempotency)
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const libR2 = (await engine.request('/api/station/library')).json?.library;
        const preGetR2 = await fetchMediaRaw(engine, aCrashPre.url);
        const postGetR2 = await fetchMediaRaw(engine, aCrashPost.url);
        const ctrlGetR2 = await fetchMediaRaw(engine, aControlUntouched.url);
        const preEntryR2 = libR2?.assets?.find((a) => a.id === aCrashPre.id);
        const postEntryR2 = libR2?.assets?.find((a) => a.id === aCrashPost.id);
        const residualTxR2 = fs.readdirSync(mediaDir).filter((f) => f.startsWith('.media-delete-'));

        const preCommitOk = Boolean(
          preGetR1.status === 200 && preGetR1.sha256 === aCrashPre.sha256 && preEntryR1 && preEntryR1.isMissing === false
          && preGetR2.status === 200 && preGetR2.sha256 === aCrashPre.sha256 && preEntryR2 && preEntryR2.isMissing === false
          && ctrlGetR1.status === 200 && ctrlGetR1.sha256 === aControlUntouched.sha256
          && ctrlGetR2.status === 200 && ctrlGetR2.sha256 === aControlUntouched.sha256
          && !fs.existsSync(preStagedPath) && !fs.existsSync(preJournalPath),
        );
        const postCommitOk = Boolean(
          postGetR1.status === 404 && !postEntryR1 && !fs.existsSync(postOrigPath) && !fs.existsSync(postStagedPath) && !fs.existsSync(postJournalPath)
          && postGetR2.status === 404 && !postEntryR2
          && residualTxR1.length === 0 && residualTxR2.length === 0
          && ctrlGetR2.status === 200 && ctrlGetR2.sha256 === aControlUntouched.sha256,
        );

        // -----------------------------------------------------------------
        // Scenario 6 (R1.3): Late `asset.save` metadata re-introduction AFTER delete
        //             + reverse order (rename first -> delete) + valid alias of existing file
        // -----------------------------------------------------------------
        const aLateMeta = await uploadOne('r13-late-meta-after-del');
        const metaCopy = {
          id: aLateMeta.id,
          name: aLateMeta.name,
          type: aLateMeta.type,
          url: aLateMeta.url,
          sizeBytes: aLateMeta.sizeBytes,
          uploadedAt: aLateMeta.uploadedAt,
          tags: aLateMeta.tags ?? [],
        };
        const r13DelFirst = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aLateMeta.id }),
        });
        const r13LateAssetSave = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'asset.save', asset: { ...metaCopy, name: 'Renombrado tardío post-baja' } }),
        });

        // Reverse order: normal rename via asset.save FIRST (200) -> media-delete AFTER (200)
        const aMetaFirst = await uploadOne('r13-rename-first');
        const r13RenameFirst = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'asset.save',
            asset: {
              id: aMetaFirst.id,
              name: 'Renombrado previo legítimo',
              type: aMetaFirst.type,
              url: aMetaFirst.url,
              sizeBytes: aMetaFirst.sizeBytes,
              uploadedAt: aMetaFirst.uploadedAt,
              tags: ['editado'],
            },
          }),
        });
        const r13RenameFirstGet = await fetchMediaRaw(engine, aMetaFirst.url);
        const r13DelAfterRename = await engine.request('/api/station/media-delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: aMetaFirst.id }),
        });
        const r13DelAfterRenameGet = await fetchMediaRaw(engine, aMetaFirst.url);

        // Existing-file alias creation via asset.save MUST still succeed (200)
        const aAliasBase = await uploadOne('r13-alias-existing');
        const r13ValidAliasSave = await engine.request('/api/station/library', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'asset.save',
            asset: {
              id: `r13-valid-alias-${i}`,
              name: 'Alias válido de archivo existente',
              type: aAliasBase.type,
              url: aAliasBase.url,
              sizeBytes: aAliasBase.sizeBytes,
              uploadedAt: aAliasBase.uploadedAt,
              tags: ['alias'],
            },
          }),
        });

        // Restart engine to confirm NO `isMissing=true` ghost reappeared for aLateMeta
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const libAfterR13Restart = (await engine.request('/api/station/library')).json?.library;
        const r13GhostEntryAfterRestart = libAfterR13Restart?.assets?.find((a) => a.id === aLateMeta.id) ?? null;
        const r13MetaFirstAfterRestart = libAfterR13Restart?.assets?.find((a) => a.id === aMetaFirst.id) ?? null;
        const r13AliasAfterRestart = libAfterR13Restart?.assets?.find((a) => a.id === `r13-valid-alias-${i}`) ?? null;
        const lateAssetSaveAfterDeleteRejectedOk = Boolean(
          r13DelFirst.status === 200
          && r13LateAssetSave.status === 409
          && r13LateAssetSave.json?.code === 'MEDIA_REFERENCE_NOT_FOUND'
          && !r13GhostEntryAfterRestart
          && r13RenameFirst.status === 200
          && r13RenameFirstGet.status === 200
          && r13RenameFirstGet.sha256 === aMetaFirst.sha256
          && r13DelAfterRename.status === 200
          && r13DelAfterRenameGet.status === 404
          && !r13MetaFirstAfterRestart
          && r13ValidAliasSave.status === 200
          && r13AliasAfterRestart
          && r13AliasAfterRestart.isMissing === false,
        );

        // -----------------------------------------------------------------
        // Scenario 7 (R2.2): Commit deletion on validated disk library.json
        //   Part A: Warm cache, rename B on valid disk library.json (+ episode link on B),
        //           delete A via media-delete and library asset.delete (separately) -> B's new
        //           name & episode link MUST be preserved immediately AND after restart!
        //   Part B: Warm cache, disk library.json adds a new episode reference to A (+ renames B) ->
        //           delete A via both routes MUST return 409 leaving A, B's new name & link intact!
        // -----------------------------------------------------------------
        const runDiskCatalogCommitScenario = async (routeKind) => {
          const dirsCat = createIsolatedRuntimeDir(`om16b1-r22-commit-${routeKind}-`);
          let engCat = null;
          try {
            engCat = await spawnIsolatedEngine({ dataDir: dirsCat.dataDir, keepDir: true, buildRoot });
            const rngCat = createSeededRng(seed + 920 + i);
            const aBytes = createSyntheticPngWithTag(`r22-a-${routeKind}-${i}`);
            const bBytes = createSyntheticPngWithTag(`r22-b-${routeKind}-${i}`);
            const bSha = sha256Buf(bBytes);

            const upA = await engCat.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r22-a-${routeKind}.png` },
              body: aBytes,
            });
            const upB = await engCat.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r22-b-${routeKind}.png` },
              body: bBytes,
            });
            if (upA.status !== 201 || upB.status !== 201) throw new Error(`R2.2(${routeKind}) upload failed`);
            const a = upA.json.asset;
            const b = upB.json.asset;
            const epB = { ...buildSyntheticEpisode(rngCat, 920 + i), assetIds: [b.id] };
            const saveEpB = await engCat.request('/api/station/library', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'episode.save', episode: epB }),
            });
            if (saveEpB.status !== 200) throw new Error(`R2.2(${routeKind}) epB save failed`);

            // Populate warm cache
            await engCat.request('/api/station/library');

            // Update ONLY B's name in valid disk library.json
            const libPath = path.join(dirsCat.dataDir, 'library.json');
            const diskLib = JSON.parse(fs.readFileSync(libPath, 'utf8'));
            const newBName = `Renombrado-en-disco-B-${routeKind}-${i}`;
            diskLib.assets = diskLib.assets.map((entry) => (entry.id === b.id ? { ...entry, name: newBName } : entry));
            fs.writeFileSync(libPath, JSON.stringify(diskLib, null, 2), 'utf8');

            // Delete A
            const delA = routeKind === 'media-delete'
              ? await engCat.request('/api/station/media-delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: a.id }),
                })
              : await engCat.request('/api/station/library', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'asset.delete', id: a.id }),
                });

            const libImm = (await engCat.request('/api/station/library')).json?.library;
            const bImm = libImm?.assets?.find((x) => x.id === b.id);
            const aImm = libImm?.assets?.find((x) => x.id === a.id);
            const epBImm = libImm?.episodes?.find((e) => e.id === epB.id);

            // Restart engine to confirm disk durability
            await engCat.stop();
            engCat = await spawnIsolatedEngine({ dataDir: dirsCat.dataDir, keepDir: true, buildRoot });
            const libRestart = (await engCat.request('/api/station/library')).json?.library;
            const bRestart = libRestart?.assets?.find((x) => x.id === b.id);
            const aRestart = libRestart?.assets?.find((x) => x.id === a.id);
            const epBRestart = libRestart?.episodes?.find((e) => e.id === epB.id);
            const bGetRestart = await fetchMediaRaw(engCat, b.url);
            const aGetRestart = await fetchMediaRaw(engCat, a.url);

            const physicalAExpectOk = routeKind === 'media-delete' ? aGetRestart.status === 404 : true;
            const ok = Boolean(
              delA.status === 200
              && !aImm
              && !aRestart
              && physicalAExpectOk
              && bImm?.name === newBName
              && bRestart?.name === newBName
              && epBImm?.assetIds?.includes(b.id)
              && epBRestart?.assetIds?.includes(b.id)
              && bGetRestart.status === 200
              && bGetRestart.sha256 === bSha,
            );
            return {
              routeKind,
              deleteStatus: delA.status,
              expectedNewBName: newBName,
              immediateBName: bImm?.name ?? null,
              afterRestartBName: bRestart?.name ?? null,
              episodeBLinkPreserved: Boolean(epBImm?.assetIds?.includes(b.id) && epBRestart?.assetIds?.includes(b.id)),
              aRemovedFromCatalog: !aImm && !aRestart,
              aGetAfterRestartStatus: aGetRestart.status,
              bShaAfterRestartOk: bGetRestart.status === 200 && bGetRestart.sha256 === bSha,
              ok,
            };
          } finally {
            if (engCat) await engCat.stop();
            dirsCat.cleanup();
          }
        };

        const runDiskCatalogNewRefBlocksScenario = async (routeKind) => {
          const dirsRef = createIsolatedRuntimeDir(`om16b1-r22-newref-${routeKind}-`);
          let engRef = null;
          try {
            engRef = await spawnIsolatedEngine({ dataDir: dirsRef.dataDir, keepDir: true, buildRoot });
            const rngRef = createSeededRng(seed + 950 + i);
            const aBytes = createSyntheticPngWithTag(`r22-newref-a-${routeKind}-${i}`);
            const aSha = sha256Buf(aBytes);
            const bBytes = createSyntheticPngWithTag(`r22-newref-b-${routeKind}-${i}`);

            const upA = await engRef.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r22-newref-a-${routeKind}.png` },
              body: aBytes,
            });
            const upB = await engRef.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `r22-newref-b-${routeKind}.png` },
              body: bBytes,
            });
            if (upA.status !== 201 || upB.status !== 201) throw new Error(`R2.2-newref(${routeKind}) upload failed`);
            const a = upA.json.asset;
            const b = upB.json.asset;
            const ep = { ...buildSyntheticEpisode(rngRef, 950 + i), assetIds: [b.id] };
            const saveEp = await engRef.request('/api/station/library', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'episode.save', episode: ep }),
            });
            if (saveEp.status !== 200) throw new Error(`R2.2-newref(${routeKind}) ep save failed`);

            // Populate warm cache (cache does NOT know A is referenced by ep)
            await engRef.request('/api/station/library');

            // Update disk library.json: rename B AND add new reference to A in episode
            const libPath = path.join(dirsRef.dataDir, 'library.json');
            const diskLib = JSON.parse(fs.readFileSync(libPath, 'utf8'));
            const newBName = `B-con-nueva-ref-A-${routeKind}-${i}`;
            diskLib.assets = diskLib.assets.map((entry) => (entry.id === b.id ? { ...entry, name: newBName } : entry));
            diskLib.episodes = diskLib.episodes.map((e) => (e.id === ep.id ? { ...e, assetIds: [b.id, a.id] } : e));
            fs.writeFileSync(libPath, JSON.stringify(diskLib, null, 2), 'utf8');

            // Attempt delete A -> MUST fail closed with 409 leaving disk intact
            const delA = routeKind === 'media-delete'
              ? await engRef.request('/api/station/media-delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: a.id }),
                })
              : await engRef.request('/api/station/library', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'asset.delete', id: a.id }),
                });

            await engRef.stop();
            engRef = await spawnIsolatedEngine({ dataDir: dirsRef.dataDir, keepDir: true, buildRoot });
            const libRestart = (await engRef.request('/api/station/library')).json?.library;
            const aRestart = libRestart?.assets?.find((x) => x.id === a.id);
            const bRestart = libRestart?.assets?.find((x) => x.id === b.id);
            const epRestart = libRestart?.episodes?.find((e) => e.id === ep.id);
            const aGetRestart = await fetchMediaRaw(engRef, a.url);

            const ok = Boolean(
              delA.status === 409
              && Boolean(aRestart)
              && aRestart.isMissing === false
              && bRestart?.name === newBName
              && epRestart?.assetIds?.includes(a.id)
              && epRestart?.assetIds?.includes(b.id)
              && aGetRestart.status === 200
              && aGetRestart.sha256 === aSha,
            );
            return {
              routeKind,
              deleteStatus: delA.status,
              deleteCode: delA.json?.code ?? null,
              afterRestartAPresent: Boolean(aRestart),
              afterRestartBName: bRestart?.name ?? null,
              afterRestartEpHasA: Boolean(epRestart?.assetIds?.includes(a.id)),
              afterRestartAGetStatus: aGetRestart.status,
              afterRestartAShaOk: aGetRestart.status === 200 && aGetRestart.sha256 === aSha,
              ok,
            };
          } finally {
            if (engRef) await engRef.stop();
            dirsRef.cleanup();
          }
        };

        const r22CommitMedia = await runDiskCatalogCommitScenario('media-delete');
        const r22CommitLib = await runDiskCatalogCommitScenario('library-asset-delete');
        const r22NewRefMedia = await runDiskCatalogNewRefBlocksScenario('media-delete');
        const r22NewRefLib = await runDiskCatalogNewRefBlocksScenario('library-asset-delete');
        const commitOnValidatedDiskCatalogOk = Boolean(
          r22CommitMedia.ok && r22CommitLib.ok && r22NewRefMedia.ok && r22NewRefLib.ok,
        );

        // -----------------------------------------------------------------
        // Scenario 8 (OM-16B.1 Closure): Same ID `X` points to `A` in memory
        // and to distinct valid local UUID `C` in disk `library.json`.
        // Tested independently on `media-delete` and `library asset.delete`
        // + 4 controls (rename same URL, shared file across 2 IDs, coherent free,
        // cold start without warm cache).
        // -----------------------------------------------------------------
        const runSameIdUrlDivergenceScenario = async (routeKind) => {
          const dirsUrl = createIsolatedRuntimeDir(`om16b1-url-div-${routeKind}-`);
          let engUrl = null;
          try {
            engUrl = await spawnIsolatedEngine({ dataDir: dirsUrl.dataDir, keepDir: true, buildRoot });
            const aBytes = createSyntheticPngWithTag(`closure-img-A-${routeKind}-${i}`);
            const aSha = sha256Buf(aBytes);
            const upA = await engUrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': `closure-A-${routeKind}.png` },
              body: aBytes,
            });
            if (upA.status !== 201 || !upA.json?.asset?.id) throw new Error(`Closure(${routeKind}) upload A failed: ${upA.status}`);
            const entryX = upA.json.asset;
            const aFilename = entryX.url.split('/').pop();
            const aFilePath = path.join(dirsUrl.dataDir, 'media', aFilename);

            // Populate warm cache so memory sees X -> A
            const warmLibRes = await engUrl.request('/api/station/library');
            if (warmLibRes.status !== 200) throw new Error(`Closure(${routeKind}) warm library failed`);

            // Create distinct local PNG C with valid UUID path in media/ (keeping A untouched)
            const cUuid = crypto.randomUUID();
            const cFilename = `${cUuid}.png`;
            const cUrl = `/api/station/media/${cFilename}`;
            const cBytes = createSyntheticPngWithTag(`closure-img-C-${routeKind}-${i}-${cUuid}`);
            const cSha = sha256Buf(cBytes);
            const cFilePath = path.join(dirsUrl.dataDir, 'media', cFilename);
            fs.writeFileSync(cFilePath, cBytes, { mode: 0o600 });

            // Edit ONLY X.url on disk library.json -> C (same X.id, no other entry shares C)
            const libPath = path.join(dirsUrl.dataDir, 'library.json');
            const diskLib = JSON.parse(fs.readFileSync(libPath, 'utf8'));
            diskLib.assets = diskLib.assets.map((entry) => (entry.id === entryX.id ? { ...entry, url: cUrl } : entry));
            const diskLibValid = isLibrary(diskLib);
            if (!diskLibValid) throw new Error(`Closure(${routeKind}) mutated disk library failed isLibrary`);
            const mutatedDiskBytes = Buffer.from(JSON.stringify(diskLib, null, 2), 'utf8');
            fs.writeFileSync(libPath, mutatedDiskBytes);

            // Pre-delete checks: GET /library still shows X -> A, GET A 200 + SHA, GET C 200 + SHA
            const preMemLib = (await engUrl.request('/api/station/library')).json?.library;
            const preMemUrl = preMemLib?.assets?.find((a) => a.id === entryX.id)?.url ?? null;
            const preGetA = await fetchMediaRaw(engUrl, entryX.url);
            const preGetC = await fetchMediaRaw(engUrl, cUrl);
            const preChecksOk = Boolean(
              diskLibValid
              && preMemUrl === entryX.url
              && preGetA.status === 200
              && preGetA.sha256 === aSha
              && preGetC.status === 200
              && preGetC.sha256 === cSha
              && aSha !== cSha,
            );

            // Request delete of X via the route under test
            const delRes = routeKind === 'media-delete'
              ? await engUrl.request('/api/station/media-delete', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ id: entryX.id }),
                })
              : await engUrl.request('/api/station/library', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ action: 'asset.delete', id: entryX.id }),
                });

            // Immediate checks (BEFORE restart): active view STILL X -> A, disk bytes unchanged, both A & C 200 + SHA, station stable
            const immLibRes = await engUrl.request('/api/station/library');
            const immHealthRes = await engUrl.request('/api/station/health');
            const immMemUrl = immLibRes.json?.library?.assets?.find((a) => a.id === entryX.id)?.url ?? null;
            const immGetA = await fetchMediaRaw(engUrl, entryX.url);
            const immGetC = await fetchMediaRaw(engUrl, cUrl);
            const diskBytesUnchanged = Buffer.compare(fs.readFileSync(libPath), mutatedDiskBytes) === 0;
            const filesExistImmediate = fs.existsSync(aFilePath) && fs.existsSync(cFilePath);

            // Restart engine: MUST read unaltered legitimate disk library.json (X -> C) and keep both A & C intact
            await engUrl.stop();
            engUrl = await spawnIsolatedEngine({ dataDir: dirsUrl.dataDir, keepDir: true, buildRoot });
            const restartLibRes = await engUrl.request('/api/station/library');
            const restartEntryX = restartLibRes.json?.library?.assets?.find((a) => a.id === entryX.id) ?? null;
            const restartGetA = await fetchMediaRaw(engUrl, entryX.url);
            const restartGetC = await fetchMediaRaw(engUrl, cUrl);

            const ok = Boolean(
              preChecksOk
              && delRes.status === 409
              && delRes.json?.code === 'MEDIA_DELETE_STATE_UNKNOWN'
              && immHealthRes.status === 200
              && immMemUrl === entryX.url
              && diskBytesUnchanged
              && filesExistImmediate
              && immGetA.status === 200
              && immGetA.sha256 === aSha
              && immGetC.status === 200
              && immGetC.sha256 === cSha
              && restartEntryX?.url === cUrl
              && restartEntryX?.isMissing === false
              && restartGetA.status === 200
              && restartGetA.sha256 === aSha
              && restartGetC.status === 200
              && restartGetC.sha256 === cSha,
            );
            return {
              routeKind,
              preChecksOk,
              deleteStatus: delRes.status,
              deleteCode: delRes.json?.code ?? null,
              immediateActiveViewStillA: immMemUrl === entryX.url,
              immediateDiskBytesUnchanged: diskBytesUnchanged,
              immediateGetAStatus: immGetA.status,
              immediateGetCStatus: immGetC.status,
              immediateBothShaOk: immGetA.sha256 === aSha && immGetC.sha256 === cSha,
              afterRestartDiskUrl: restartEntryX?.url ?? null,
              afterRestartMatchesC: restartEntryX?.url === cUrl && restartEntryX?.isMissing === false,
              afterRestartGetAStatus: restartGetA.status,
              afterRestartGetCStatus: restartGetC.status,
              afterRestartBothShaOk: restartGetA.sha256 === aSha && restartGetC.sha256 === cSha,
              ok,
            };
          } finally {
            if (engUrl) await engUrl.stop();
            dirsUrl.cleanup();
          }
        };

        const runSameIdPositiveControls = async () => {
          const dirsCtrl = createIsolatedRuntimeDir('om16b1-url-div-ctrl-');
          let engCtrl = null;
          try {
            engCtrl = await spawnIsolatedEngine({ dataDir: dirsCtrl.dataDir, keepDir: true, buildRoot });
            // Control 1: Rename entry on disk without changing URL -> delete succeeds (200 -> 404)
            const renBytes = createSyntheticPngWithTag(`closure-ctrl-rename-${i}`);
            const upRen = await engCtrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'ctrl-rename.png' },
              body: renBytes,
            });
            const aRen = upRen.json?.asset;
            await engCtrl.request('/api/station/library');
            const libPath = path.join(dirsCtrl.dataDir, 'library.json');
            const dLib = JSON.parse(fs.readFileSync(libPath, 'utf8'));
            dLib.assets = dLib.assets.map((e) => (e.id === aRen.id ? { ...e, name: 'Renombrado-misma-URL' } : e));
            fs.writeFileSync(libPath, JSON.stringify(dLib, null, 2), 'utf8');
            const delRen = await engCtrl.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aRen.id }),
            });
            const getRenAfter = await fetchMediaRaw(engCtrl, aRen.url);

            // Control 2: Two legitimate IDs sharing same physical file -> deleting X succeeds (200) while file stays 200 for Y
            const shBytes = createSyntheticPngWithTag(`closure-ctrl-shared-${i}`);
            const shSha = sha256Buf(shBytes);
            const upSh = await engCtrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'ctrl-shared.png' },
              body: shBytes,
            });
            const aSh = upSh.json?.asset;
            const aliasYId = `closure-shared-alias-${i}`;
            const saveAlias = await engCtrl.request('/api/station/library', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'asset.save',
                asset: { ...aSh, id: aliasYId, name: 'Alias Y legítimo' },
              }),
            });
            const delSh = await engCtrl.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aSh.id }),
            });
            const getShAfter = await fetchMediaRaw(engCtrl, aSh.url);

            // Control 3: Coherent free resource -> delete succeeds (200 -> 404)
            const upFree = await engCtrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'ctrl-free.png' },
              body: createSyntheticPngWithTag(`closure-ctrl-free-${i}`),
            });
            const aFree = upFree.json?.asset;
            const delFree = await engCtrl.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aFree.id }),
            });
            const getFreeAfter = await fetchMediaRaw(engCtrl, aFree.url);

            // Control 4: Cold start without warm cache -> upload, restart engine, immediately delete BEFORE any GET /library -> 200 -> 404
            const upCold = await engCtrl.request('/api/station/media', {
              method: 'POST',
              headers: { 'Content-Type': 'image/png', 'X-File-Name': 'ctrl-cold.png' },
              body: createSyntheticPngWithTag(`closure-ctrl-cold-${i}`),
            });
            const aCold = upCold.json?.asset;
            await engCtrl.stop();
            engCtrl = await spawnIsolatedEngine({ dataDir: dirsCtrl.dataDir, keepDir: true, buildRoot });
            const delCold = await engCtrl.request('/api/station/media-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: aCold.id }),
            });
            const getColdAfter = await fetchMediaRaw(engCtrl, aCold.url);

            return {
              renameSameUrlOk: delRen.status === 200 && getRenAfter.status === 404,
              sharedTwoIdsOk: saveAlias.status === 200 && delSh.status === 200 && getShAfter.status === 200 && getShAfter.sha256 === shSha,
              coherentFreeOk: delFree.status === 200 && getFreeAfter.status === 404,
              coldNoCacheOk: delCold.status === 200 && getColdAfter.status === 404,
              ok: Boolean(
                delRen.status === 200
                && getRenAfter.status === 404
                && saveAlias.status === 200
                && delSh.status === 200
                && getShAfter.status === 200
                && getShAfter.sha256 === shSha
                && delFree.status === 200
                && getFreeAfter.status === 404
                && delCold.status === 200
                && getColdAfter.status === 404,
              ),
            };
          } finally {
            if (engCtrl) await engCtrl.stop();
            dirsCtrl.cleanup();
          }
        };

        const closureUrlDivMedia = await runSameIdUrlDivergenceScenario('media-delete');
        const closureUrlDivLib = await runSameIdUrlDivergenceScenario('library-asset-delete');
        const closureUrlDivControls = await runSameIdPositiveControls();
        const sameIdUrlDivergenceFailClosedOk = Boolean(
          closureUrlDivMedia.ok && closureUrlDivLib.ok && closureUrlDivControls.ok,
        );

        validAttempts += 1;
        if (catFailStrictOk) catalogFailStrictOkCount += 1;
        if (physFailStrictOk) physicalFailAndSingleRetryOkCount += 1;
        if (refFirstStrictOk) refFirstStrictOkCount += 1;
        if (deleteFirstStrictOk) deleteFirstStrictOkCount += 1;
        if (nonInterferenceOk) nonInterferenceControlOkCount += 1;
        if (concurrentRaceSerializedOk) concurrentRaceSerializedOkCount += 1;
        if (preCommitOk) preCommitCrashRecoveryOkCount += 1;
        if (postCommitOk) postCommitCrashRecoveryOkCount += 1;
        if (lateAssetSaveAfterDeleteRejectedOk) lateAssetSaveAfterDeleteRejectedOkCount += 1;
        if (commitOnValidatedDiskCatalogOk) commitOnValidatedDiskCatalogOkCount += 1;
        if (sameIdUrlDivergenceFailClosedOk) sameIdUrlDivergenceFailClosedOkCount += 1;

        runEvidence.push({
          attempt: i + 1,
          catalogWriteFail: {
            injectedFaultActivated: catFailActivated,
            httpStatus: catFailRes.status,
            code: catFailRes.json?.code ?? null,
            fileIntactImmediate: catFailFileIntactNow,
            getAfterRestartStatus: catGetAfterRestart.status,
            isMissingAfterRestart: catEntryAfterRestart?.isMissing ?? null,
            retryDeleteStatus: catRetryAfterRecover.status,
            ok: catFailStrictOk,
          },
          physicalFailAndRetry: {
            injectedFaultActivated: physFailActivated,
            failHttpStatus: physFailRes.status,
            fileIntactAfterFail: physFileIntactAfterFail,
            entryIntactAfterFail: physEntryIntactAfterFail,
            retry1Status: physRetry1.status,
            retry2Status: physRetry2.status,
            ok: physFailStrictOk,
          },
          deterministicRefFirst: {
            draftWriteStatus: rfDraftWrite.status,
            draftDeleteStatus: rfDraftDel.status,
            epWriteStatus: rfEpWrite.status,
            epDeleteStatus: rfEpDel.status,
            ok: refFirstStrictOk,
          },
          deterministicDeleteFirst: {
            draftDeleteStatus: dfDelDraft.status,
            lateDraftPatchStatus: dfLateDraftPatch.status,
            noDanglingDraft: noDanglingDraftAfterLate,
            epDeleteStatus: dfDelEp.status,
            lateEpLibStatus: dfLateEpLibPost.status,
            lateEpStationStatus: dfLateEpStationPatch.status,
            noDanglingEp: noDanglingEpAfterLate,
            ok: deleteFirstStrictOk,
          },
          nonInterferenceControl: { unrelatedPatchStatus: unrelatedPatchRes.status, ok: nonInterferenceOk },
          concurrentRace: {
            patchStatus: racePatchRes.status,
            deleteStatus: raceDelRes.status,
            refPresent: raceRefPresent,
            fileGetStatus: raceFileGet.status,
            outcome: raceOutcomeRefWon ? 'REF_WON' : raceOutcomeDelWon ? 'DELETE_WON' : 'INCOHERENT',
            ok: concurrentRaceSerializedOk,
          },
          crashRecovery: {
            preCommitOk,
            postCommitOk,
            preGetR1: preGetR1.status,
            preGetR2: preGetR2.status,
            postGetR1: postGetR1.status,
            postGetR2: postGetR2.status,
            residualTxR1,
            residualTxR2,
            controlUntouchedOk: ctrlGetR2.status === 200 && ctrlGetR2.sha256 === aControlUntouched.sha256,
          },
          lateAssetSaveAfterDelete: {
            deleteFirstStatus: r13DelFirst.status,
            lateAssetSaveStatus: r13LateAssetSave.status,
            lateAssetSaveCode: r13LateAssetSave.json?.code ?? null,
            ghostReappearedAfterRestart: Boolean(r13GhostEntryAfterRestart),
            ghostIsMissingAfterRestart: r13GhostEntryAfterRestart?.isMissing ?? null,
            renameFirstStatus: r13RenameFirst.status,
            deleteAfterRenameStatus: r13DelAfterRename.status,
            validAliasSaveStatus: r13ValidAliasSave.status,
            ok: lateAssetSaveAfterDeleteRejectedOk,
          },
          commitOnValidatedDiskCatalog: {
            mediaDeleteRenamePreserved: r22CommitMedia,
            libraryDeleteRenamePreserved: r22CommitLib,
            mediaDeleteNewDiskRefBlocked: r22NewRefMedia,
            libraryDeleteNewDiskRefBlocked: r22NewRefLib,
            ok: commitOnValidatedDiskCatalogOk,
          },
          sameIdUrlDivergenceFailClosed: {
            mediaDelete: closureUrlDivMedia,
            libraryAssetDelete: closureUrlDivLib,
            positiveControls: closureUrlDivControls,
            ok: sameIdUrlDivergenceFailClosedOk,
          },
        });
      } finally {
        try { fs.chmodSync(dirs.dataDir, 0o700); } catch { /* ignore */ }
        try { fs.chmodSync(path.join(dirs.dataDir, 'media'), 0o700); } catch { /* ignore */ }
        if (engine) await engine.stop();
        dirs.cleanup();
      }
    }

    const sufficientAttempts = validAttempts === attempts && validAttempts >= 1;
    const assertions = [
      makeAssertion({
        id: 'H02.2-A1-CATALOG-FAIL-ROLLBACK-AND-RECOVER',
        description: 'Fallo inyectado de catálogo (503 PERMISSION_DENIED) conserva archivo SHA-256 íntegro, registro legible (isMissing=false) tras reinicio y reintento posterior limpio',
        expected: `${attempts}/${attempts}`,
        actual: `${catalogFailStrictOkCount}/${validAttempts}`,
        status: sufficientAttempts && catalogFailStrictOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-fault-injection',
      }),
      makeAssertion({
        id: 'H02.2-A2-PHYSICAL-FAIL-AND-SINGLE-RETRY',
        description: 'Fallo físico (media/ solo lectura) devuelve error explícito manteniendo coherencia y el reintento completa una sola baja',
        expected: `${attempts}/${attempts}`,
        actual: `${physicalFailAndSingleRetryOkCount}/${validAttempts}`,
        status: sufficientAttempts && physicalFailAndSingleRetryOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-fault-injection',
      }),
      makeAssertion({
        id: 'H02.2-A3-CONCURRENT-REF-FIRST',
        description: 'Si se confirma primero la referencia (borrador y episodio), la escritura es 200, la baja es 409 y el archivo permanece íntegro',
        expected: `${attempts}/${attempts}`,
        actual: `${refFirstStrictOkCount}/${validAttempts}`,
        status: sufficientAttempts && refFirstStrictOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-concurrency',
      }),
      makeAssertion({
        id: 'H02.2-A4-CONCURRENT-DELETE-FIRST-LATE-WRITE-REJECTED',
        description: 'Si se confirma primero la baja (200), toda escritura tardía que introduzca la referencia eliminada (borrador o episodio) se rechaza con 409 sin referencias colgantes',
        expected: `${attempts}/${attempts}`,
        actual: `${deleteFirstStrictOkCount}/${validAttempts}`,
        status: sufficientAttempts && deleteFirstStrictOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-concurrency',
      }),
      makeAssertion({
        id: 'H02.2-A5-NON-INTERFERENCE-UNRELATED-WRITE',
        description: 'Escrituras sin relación no se bloquean y los demás recursos permanecen intactos',
        expected: `${attempts}/${attempts}`,
        actual: `${nonInterferenceControlOkCount}/${validAttempts}`,
        status: sufficientAttempts && nonInterferenceControlOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-concurrency',
      }),
      makeAssertion({
        id: 'H02.2-A6-TRUE-RACE-SERIALIZED-COHERENT',
        description: 'En carrera simultánea PATCH + media-delete, exactamente uno gana (200) y el otro recibe 409 en estado coherente (nunca doble rechazo ni referencia colgante)',
        expected: `${attempts}/${attempts}`,
        actual: `${concurrentRaceSerializedOkCount}/${validAttempts}`,
        status: sufficientAttempts && concurrentRaceSerializedOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-concurrency',
      }),
      makeAssertion({
        id: 'H02.2-A7-INTERRUPTION-PRE-COMMIT-RECOVERY',
        description: 'Interrupción antes de confirmar catálogo recupera el archivo original íntegro (SHA-256) y registro legible tras 1.º y 2.º reinicio',
        expected: `${attempts}/${attempts}`,
        actual: `${preCommitCrashRecoveryOkCount}/${validAttempts}`,
        status: sufficientAttempts && preCommitCrashRecoveryOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-crash-recovery',
      }),
      makeAssertion({
        id: 'H02.2-A8-INTERRUPTION-POST-COMMIT-RECOVERY',
        description: 'Interrupción después de confirmar catálogo completa la baja (404, sin temporales de baja) y el 2.º reinicio conserva el resultado',
        expected: `${attempts}/${attempts}`,
        actual: `${postCommitCrashRecoveryOkCount}/${validAttempts}`,
        status: sufficientAttempts && postCommitCrashRecoveryOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-crash-recovery',
      }),
      makeAssertion({
        id: 'H02.2-A9-LATE-ASSET-SAVE-AFTER-DELETE-REJECTED',
        description: 'Guardado tardío de metadatos (asset.save) tras baja rechaza con 409 MEDIA_REFERENCE_NOT_FOUND sin entrada fantasma isMissing=true tras reinicio, preservando edición normal, orden inverso y alias válido',
        expected: `${attempts}/${attempts}`,
        actual: `${lateAssetSaveAfterDeleteRejectedOkCount}/${validAttempts}`,
        status: sufficientAttempts && lateAssetSaveAfterDeleteRejectedOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-concurrency',
      }),
      makeAssertion({
        id: 'H02.2-A10-COMMIT-ON-VALIDATED-DISK-CATALOG',
        description: 'Confirmar la baja usa el catálogo validado en disco (conservando el nuevo nombre de B y asociaciones ajenas antes y tras reiniciar en ambas rutas) y bloquea con 409 si aparece una nueva referencia a A en disco',
        expected: `${attempts}/${attempts}`,
        actual: `${commitOnValidatedDiskCatalogOkCount}/${validAttempts}`,
        status: sufficientAttempts && commitOnValidatedDiskCatalogOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
      makeAssertion({
        id: 'H02.2-A11-SAME-ID-URL-DIVERGENCE-FAIL-CLOSED',
        description: 'Si para el mismo ID X la memoria apunta a A y library.json en disco apunta a C, ambas rutas responden 409 MEDIA_DELETE_STATE_UNKNOWN conservando A, C, vista activa y disco sin alterar, preservando los 4 controles positivos',
        expected: `${attempts}/${attempts}`,
        actual: `${sameIdUrlDivergenceFailClosedOkCount}/${validAttempts}`,
        status: sufficientAttempts && sameIdUrlDivergenceFailClosedOkCount === attempts ? 'PASS' : 'FAIL',
        level: 'integration-http-disk',
      }),
    ];

    const failedIds = assertions.filter((a) => a.status !== 'PASS').map((a) => a.id);
    const allOk = failedIds.length === 0;

    results.push(buildCaseRecord({
      caseId: 'V-H02.2',
      title: 'Coherencia transaccional ante fallos (catálogo/disco), concurrencia determinista, asset.save tardío, catálogo validado en disco, divergencia de URL mismo ID e interrupciones pre/post-commit',
      testLevel: 'integración HTTP + Graphics Engine real + fallos POSIX + fronteras deterministas de reinicio',
      scopeBoundary: 'Induce fallos y fronteras de interrupción exclusivamente sobre datos sintéticos en directorios temporales privados; verifica que cada fallo se activa efectivamente, cubre asset.save tardío, confirmación sobre catálogo validado en disco y divergencia de URL para un mismo ID.',
      precondition: 'Recursos sintéticos validados + recurso de control intacto en motor aislado.',
      stimulus: '1) Fallo de catálogo 503 + reinicio + reintento; 2) Fallo físico + reintento único; 3) Referencia primero vs baja primero (borrador y episodio) + carrera simultánea + control no interferencia; 4) Interrupción pre-commit y post-commit + doble reinicio; 5) asset.save tardío post-baja y orden inverso; 6) Edición externa válida en library.json (renombre de B y nueva referencia a A); 7) Divergencia de URL (X->A en memoria vs X->C en disco) en ambas rutas + 4 controles.',
      expected: 'Cero pérdidas irreversibles, cero referencias colgantes ni fantasmas isMissing=true, conservación del nombre nuevo de B, bloqueo 409 MEDIA_DELETE_STATE_UNKNOWN ante divergencia de URL para el mismo ID, serialización coherente y recuperación idempotente en 1.º y 2.º reinicio.',
      observed: allOk
        ? `Propiedad verificada en ${validAttempts}/${attempts} intentos: todos los fallos inyectados activados y recuperados coherentemente, concurrencia determinista, asset.save tardío rechazado (409), confirmación sobre catálogo validado en disco, divergencia de URL mismo ID bloqueada (409) y recuperación pre/post-commit idempotente en doble reinicio.`
        : `Incumplimientos en ${validAttempts}/${attempts} intentos: fallaron ${failedIds.length} aserciones (${failedIds.join(', ')}).`,
      harnessStatus: sufficientAttempts ? HARNESS_STATUS.PASS : HARNESS_STATUS.FAIL,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allOk ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allOk
        ? 'Coherencia transaccional, concurrencia determinista, bloqueo asset.save tardío, confirmación sobre catálogo validado en disco, cierre por divergencia de URL mismo ID y recuperación pre/post-commit verificados al 100%.'
        : `Violaciones detectadas: ${failedIds.join(', ')}.`,
      reproFrequency: allOk ? `0/${validAttempts} defectos` : `${validAttempts}/${validAttempts} intentos con violaciones`,
      assertions,
      attemptStats: { requestedAttempts: attempts, validAttempts, completedRuns: runEvidence.length },
      evidence: { runs: runEvidence },
    }));
  }

  // =========================================================================
  // V-H02.3 — Real SIGKILL interrupted upload + synthetic logo-tmp cleanup on restart (Out of B.1 scope; preserved)
  // =========================================================================
  if (wantCase('V-H02.3')) {
    let validAttempts = 0;
    let realSigkillPartialCleaned = 0;
    let syntheticLogoTmpCleaned = 0;
    let controlTmpCleanedCount = 0;
    let canonicalIntactCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16b1-h02-3-');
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
      scopeBoundary: 'Combina interrupción real por SIGKILL durante POST /api/station/media y temporal sintético de logoAsset (corresponde a OM-16B.2).',
      precondition: 'Archivo canónico válido, subida chunked en vuelo, temporal sintético de logo y temporal .tmp de control.',
      stimulus: 'SIGKILL al proceso motor durante la carga, reinicio del motor e inspección de media/ y assets/.',
      expected: 'Los temporales interrumpidos (.partial-* y .logo-tmp-*) deben limpiarse al reiniciar manteniendo intacto el archivo canónico.',
      observed: `En ${validAttempts}/${attempts} intentos: control .tmp limpiado=${controlTmpCleanedCount}/${validAttempts}, canónico SHA-256 intacto=${canonicalIntactCount}/${validAttempts}; .partial-* tras SIGKILL limpiado=${realSigkillPartialCleaned}/${validAttempts}; .logo-tmp-* limpiado=${syntheticLogoTmpCleaned}/${validAttempts}.`,
      harnessStatus: HARNESS_STATUS.PASS,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allCleaned ? PRODUCT_RESULT.PROPERTY_VERIFIED : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allCleaned
        ? 'Temporales interrumpidos limpiados al reiniciar conservando archivos canónicos.'
        : 'Fuera de alcance B.1 (corresponde a B.2): ORPHAN_FILE_PATTERN deja .partial-* y .logo-tmp-*.',
      reproFrequency: `${validAttempts - realSigkillPartialCleaned}/${validAttempts} (SIGKILL real) y ${validAttempts - syntheticLogoTmpCleaned}/${validAttempts} (logo-tmp sintético)`,
      assertions,
      evidence: { runs: runEvidence },
    }));
  }

  // V-H02.4 — Linked dynamically by runner to M4
  if (wantCase('V-H02.4')) {
    results.push(buildCaseRecord({
      caseId: 'V-H02.4',
      title: 'Vínculo de latencia de libraryStore y demora del bucle de eventos con M4',
      testLevel: 'integración con línea base M4 (Graphics Engine real, 100 / 1.000 / 2.000 recursos)',
      scopeBoundary: 'Enlazado dinámicamente a las mediciones reales de M4 en perfBenchmarks.mjs (fuera de alcance B.1).',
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
  }

  return results;
}
