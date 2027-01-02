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
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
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

const createSyntheticJpgWithTag = (tag) => Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
  Buffer.from(`OM16B2-JPG:${tag}`, 'utf8'),
  Buffer.from([0xff, 0xd9]),
]);

const createSyntheticWebpWithTag = (tag) => {
  const payload = Buffer.from(`VP8 ${tag}`, 'utf8');
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(4 + payload.length, 4);
  header.write('WEBP', 8, 'ascii');
  return Buffer.concat([header, payload]);
};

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
  const compiledAtomicPath = buildRoot
    ? path.join(buildRoot, 'desktop-app', 'compiled', 'src', 'server', 'atomicStorage.js')
    : null;
  const atomicModuleUrl = compiledAtomicPath && fs.existsSync(compiledAtomicPath)
    ? pathToFileURL(compiledAtomicPath).href
    : new URL('../../../src/server/atomicStorage.ts', import.meta.url).href;
  const atomicStorage = await import(atomicModuleUrl);
  const { cleanupOrphanTemps, cleanupOrphanTempsSync, uniqueTempPath } = atomicStorage;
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
  // V-H02.3 — OM-16B.2 Interrupted temp recovery (real SIGKILL upload + real SIGKILL logo writer
  //           + PNG/JPG/WebP + 2nd restart idempotency + sync/async parity + symlink/dir/decoy
  //           boundaries + active upload/lock/recovery-locked/delete-error controls)
  // =========================================================================
  if (wantCase('V-H02.3')) {
    const spawnSigkillLogoWriter = async (assetsDir, ext, payloadBuf) => {
      const targetPath = path.join(assetsDir, `${crypto.randomUUID()}.${ext}`);
      const script = [
        `import path from 'node:path';`,
        `const mod = await import(${JSON.stringify(atomicModuleUrl)});`,
        `const payload = Buffer.from(${JSON.stringify(payloadBuf.toString('base64'))}, 'base64');`,
        `mod.atomicWriteFileSync(${JSON.stringify(targetPath)}, payload, {`,
        `  mode: 0o600,`,
        `  tag: 'logo-tmp',`,
        `  hooks: {`,
        `    beforeRename: (_t, temp) => {`,
        `      process.stdout.write('LOGO_TEMP:' + path.basename(temp) + '\\n');`,
        `      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15000);`,
        `    },`,
        `  },`,
        `});`,
      ].join('\n');

      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', script],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );

      let tempFilename = null;
      let stdoutBuf = '';
      try {
        tempFilename = await new Promise((resolveTemp, rejectTemp) => {
          const timer = setTimeout(() => rejectTemp(new Error(`Logo SIGKILL writer (${ext}) timed out waiting for temp`)), 6000);
          child.stdout.on('data', (chunk) => {
            stdoutBuf += chunk.toString('utf8');
            const m = /LOGO_TEMP:([^\r\n]+)/.exec(stdoutBuf);
            if (m) {
              clearTimeout(timer);
              resolveTemp(m[1].trim());
            }
          });
          child.once('error', (err) => { clearTimeout(timer); rejectTemp(err); });
          child.once('exit', (code, sig) => {
            if (!tempFilename) {
              clearTimeout(timer);
              rejectTemp(new Error(`Logo writer exited early (code=${code}, sig=${sig})`));
            }
          });
        });

        const existedBeforeKill = fs.existsSync(path.join(assetsDir, tempFilename));
        child.kill('SIGKILL');
        const exitSignal = await new Promise((resolveExit) => {
          const timer = setTimeout(() => resolveExit('TIMEOUT'), 4000);
          child.once('exit', (_code, sig) => {
            clearTimeout(timer);
            resolveExit(sig);
          });
        });
        const existsAfterKill = fs.existsSync(path.join(assetsDir, tempFilename));
        return {
          ext,
          kind: 'real-sigkill-child-writer',
          filename: tempFilename,
          existedBeforeKill,
          exitSignal,
          existsAfterKill,
        };
      } catch (err) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        return {
          ext,
          kind: 'real-sigkill-child-writer',
          filename: tempFilename,
          existedBeforeKill: false,
          exitSignal: null,
          existsAfterKill: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };

    const projectRoot = buildRoot ? path.resolve(buildRoot) : path.resolve(import.meta.dirname, '../../..');
    const viteEntryUrl = pathToFileURL(path.join(projectRoot, 'node_modules', 'vite', 'dist', 'node', 'index.js')).href;
    const viteConfigPath = path.join(projectRoot, 'vite.config.ts');
    const desktopServerUrl = pathToFileURL(path.join(projectRoot, 'desktop-app', 'compiled', 'desktop-app', 'server.js')).href;
    const distStaticDir = path.join(projectRoot, 'dist');

    /**
     * Spawns an isolated real instance ('dev' | 'preview' | 'desktop') importing the target version's
     * Vite config or compiled desktop server, with isolated HOME and STDQ_DATA_DIR and ephemeral loopback port.
     */
    const spawnR11Instance = async ({ kind, dataDir, homeDir, probeDir = null }) => {
      const childScript = [
        `import fs from 'node:fs';`,
        `import fsPromises from 'node:fs/promises';`,
        `import path from 'node:path';`,
        `const kind = ${JSON.stringify(kind)};`,
        `const projectRoot = ${JSON.stringify(projectRoot)};`,
        `const viteConfigPath = ${JSON.stringify(viteConfigPath)};`,
        `const distStaticDir = ${JSON.stringify(distStaticDir)};`,
        `const probeDir = ${JSON.stringify(probeDir)};`,
        `let lockReadSeen = false;`,
        `const origReadFile = fsPromises.readFile.bind(fsPromises);`,
        `fsPromises.readFile = async (...args) => {`,
        `  try { if (typeof args[0] === 'string' && args[0].endsWith('.writer.lock')) lockReadSeen = true; } catch {}`,
        `  return origReadFile(...args);`,
        `};`,
        `const origReadFileSync = fs.readFileSync.bind(fs);`,
        `fs.readFileSync = (...args) => {`,
        `  try { if (typeof args[0] === 'string' && args[0].endsWith('.writer.lock')) lockReadSeen = true; } catch {}`,
        `  return origReadFileSync(...args);`,
        `};`,
        `let closeFn = async () => {};`,
        `let port = 0;`,
        `try {`,
        `  if (kind === 'desktop') {`,
        `    const { startStationServer } = await import(${JSON.stringify(desktopServerUrl)});`,
        `    const servers = await startStationServer({ port: 0, staticDir: distStaticDir });`,
        `    const addr = servers[0]?.address();`,
        `    port = typeof addr === 'object' && addr ? addr.port : 0;`,
        `    closeFn = async () => {`,
        `      await Promise.all(servers.map((s) => new Promise((r) => { try { s.close(() => r()); } catch { r(); } })));`,
        `    };`,
        `    process.stdout.write('READY:' + port + '\\n');`,
        `    process.stdout.write('RECOVERED:desktop\\n');`,
        `  } else {`,
        `    const vite = await import(${JSON.stringify(viteEntryUrl)});`,
        `    if (kind === 'dev') {`,
        `      const srv = await vite.createServer({`,
        `        root: projectRoot,`,
        `        configFile: viteConfigPath,`,
        `        logLevel: 'error',`,
        `        clearScreen: false,`,
        `        server: { host: '127.0.0.1', port: 0, strictPort: false, hmr: false, watch: null },`,
        `      });`,
        `      await srv.listen();`,
        `      const addr = srv.httpServer?.address();`,
        `      port = typeof addr === 'object' && addr ? addr.port : 0;`,
        `      closeFn = async () => { await srv.close(); };`,
        `    } else {`,
        `      const srv = await vite.preview({`,
        `        root: projectRoot,`,
        `        configFile: viteConfigPath,`,
        `        logLevel: 'error',`,
        `        clearScreen: false,`,
        `        preview: { host: '127.0.0.1', port: 0, strictPort: false },`,
        `      });`,
        `      const addr = srv.httpServer?.address();`,
        `      port = typeof addr === 'object' && addr ? addr.port : 0;`,
        `      closeFn = async () => { await srv.close(); };`,
        `    }`,
        `    process.stdout.write('READY:' + port + '\\n');`,
        `    if (probeDir) {`,
        `      const deadline = Date.now() + 6000;`,
        `      let reason = null;`,
        `      while (Date.now() < deadline) {`,
        `        if (!fs.existsSync(probeDir)) { reason = 'probe-cleaned'; break; }`,
        `        if (lockReadSeen) {`,
        `          try {`,
        `            const r = await fetch('http://127.0.0.1:' + port + '/api/station/recovery', { headers: { Origin: 'http://127.0.0.1:' + port }, signal: AbortSignal.timeout(1500) });`,
        `            if (r.status === 200) { reason = 'lock-observed'; break; }`,
        `          } catch {}`,
        `        }`,
        `        await new Promise((r) => setTimeout(r, 15));`,
        `      }`,
        `      process.stdout.write((reason ? ('RECOVERED:' + reason) : 'RECOVERED_TIMEOUT') + '\\n');`,
        `    } else {`,
        `      const deadline = Date.now() + 6000;`,
        `      while (Date.now() < deadline) {`,
        `        try {`,
        `          const r = await fetch('http://127.0.0.1:' + port + '/api/station/recovery', { headers: { Origin: 'http://127.0.0.1:' + port }, signal: AbortSignal.timeout(1500) });`,
        `          if (r.status === 200) break;`,
        `        } catch {}`,
        `        await new Promise((r) => setTimeout(r, 15));`,
        `      }`,
        `      process.stdout.write('RECOVERED:vite-ready\\n');`,
        `    }`,
        `  }`,
        `} catch (err) {`,
        `  const code = String(err?.code || '');`,
        `  const msg = String(err?.message || err);`,
        `  if (code === 'WRITER_LOCKED' || err?.httpStatus === 423 || msg.includes('WRITER_LOCKED')) {`,
        `    process.stdout.write('REJECTED:WRITER_LOCKED:' + msg.replace(/[\\r\\n]+/g, ' ') + '\\n');`,
        `    process.exit(0);`,
        `  }`,
        `  process.stdout.write('INFRA_ERROR:' + (code || 'ERR') + ':' + msg.replace(/[\\r\\n]+/g, ' ') + '\\n');`,
        `  process.exit(1);`,
        `}`,
        `process.stdin.resume();`,
        `process.stdin.on('data', async (buf) => {`,
        `  if (buf.toString('utf8').includes('STOP')) {`,
        `    await closeFn();`,
        `    process.stdout.write('STOPPED\\n');`,
        `    process.exit(0);`,
        `  }`,
        `});`,
      ].join('\n');

      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '-e', childScript],
        {
          cwd: projectRoot,
          env: {
            ...process.env,
            HOME: homeDir,
            STDQ_DATA_DIR: dataDir,
            STDQ_STATIC_DIR: distStaticDir,
            DISABLE_HMR: 'true',
            NO_COLOR: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );

      let stdoutBuf = '';
      let stderrBuf = '';
      let readyPort = null;
      let pipeError;
      child.stdin.on('error', (err) => { pipeError = err; });
      let processError;
      child.on('error', (err) => { processError = err; });
      const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));

      const waitForOutcome = new Promise((resolveOutcome) => {
        const timer = setTimeout(() => {
          resolveOutcome({ status: 'timeout', port: readyPort, stderr: stderrBuf.slice(0, 400), stdout: stdoutBuf.slice(0, 400) });
        }, 15000);
        const checkLines = () => {
          const lines = stdoutBuf.split(/\r?\n/);
          for (const line of lines) {
            if (line.startsWith('READY:')) {
              const p = Number(line.slice(6).trim());
              if (Number.isInteger(p) && p > 0) readyPort = p;
            } else if (line.startsWith('RECOVERED:')) {
              clearTimeout(timer);
              resolveOutcome({ status: 'recovered', reason: line.slice(10).trim(), port: readyPort });
              return;
            } else if (line === 'RECOVERED_TIMEOUT') {
              clearTimeout(timer);
              resolveOutcome({ status: 'recovered_timeout', port: readyPort });
              return;
            } else if (line.startsWith('REJECTED:WRITER_LOCKED:')) {
              clearTimeout(timer);
              resolveOutcome({ status: 'rejected_writer_locked', reason: line.slice(23).trim(), port: null });
              return;
            } else if (line.startsWith('INFRA_ERROR:')) {
              clearTimeout(timer);
              resolveOutcome({ status: 'infra_error', error: line.slice(12).trim(), stderr: stderrBuf.slice(0, 400) });
              return;
            }
          }
        };
        child.stdout.on('data', (chunk) => { stdoutBuf += chunk.toString('utf8'); checkLines(); });
        child.stderr.on('data', (chunk) => { stderrBuf += chunk.toString('utf8'); });
        child.once('close', (code, sig) => {
          checkLines();
          clearTimeout(timer);
          resolveOutcome({ status: 'exited_early', code, sig, port: readyPort, stderr: stderrBuf.slice(0, 400), stdout: stdoutBuf.slice(0, 400) });
        });
      });

      const outcome = await waitForOutcome;
      // Rejected writers exit by themselves. Only a running server understands STOP.
      let stopping;
      const shutdown = async () => {
        const rejected = outcome.status === 'rejected_writer_locked';
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
        try {
          if (!rejected && child.exitCode === null && child.signalCode === null) {
            try { child.stdin.end('STOP\n'); } catch (err) { pipeError = err; }
          }
          const { code, signal } = await closed;
          if (processError || code !== 0 || signal ||
              (!rejected && !/^STOPPED$/m.test(stdoutBuf)) ||
              (pipeError && !(rejected && pipeError.code === 'EPIPE'))) {
            throw new Error(`Unexpected ${kind} shutdown (${outcome.status}, ${code}, ${signal}): ${processError || pipeError || stderrBuf.slice(-300)}`);
          }
        } finally {
          clearTimeout(timer);
        }
      };
      const stop = () => stopping ??= shutdown();

      return { kind, child, outcome, port: outcome.port, baseUrl: outcome.port ? `http://127.0.0.1:${outcome.port}` : null, stop };
    };

    const runR11PairScenario = async ({ name, firstKind, secondKind, attemptIdx }) => {
      const pairDirs = createIsolatedRuntimeDir(`om16b2r1-${name}-`);
      const homeDir = path.join(pairDirs.root, 'home');
      fs.mkdirSync(homeDir, { recursive: true });
      const mediaDir = path.join(pairDirs.dataDir, 'media');
      let inst1 = null;
      let inst2 = null;
      let instRestart = null;
      try {
        inst1 = await spawnR11Instance({ kind: firstKind, dataDir: pairDirs.dataDir, homeDir });
        if (inst1.outcome.status !== 'recovered' || !inst1.port) {
          return { name, preconditionOk: false, infraError: `inst1(${firstKind}): ${JSON.stringify(inst1.outcome)}`, ok: false };
        }

        const fullPng = createSyntheticPngWithTag(`om16b2r1-${name}-a${attemptIdx}`);
        const expectedSha = sha256Buf(fullPng);
        const u = new URL('/api/station/media', inst1.baseUrl);
        let reqErr = null;
        let finishUploadPromise = null;
        const uploadReq = http.request({
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: {
            Origin: inst1.baseUrl,
            'Content-Type': 'image/png',
            'X-File-Name': `r11-${name}-${attemptIdx}.png`,
            'Content-Length': String(fullPng.length),
          },
        });
        finishUploadPromise = new Promise((resolveRes) => {
          uploadReq.on('response', (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let parsed = null;
              try { parsed = JSON.parse(text); } catch { /* non-json */ }
              resolveRes({ status: res.statusCode ?? 0, json: parsed, text });
            });
          });
          uploadReq.on('error', (err) => {
            reqErr = err?.message || String(err);
            resolveRes({ status: 0, json: null, text: reqErr });
          });
        });

        // Send ONLY the first 16 bytes and keep the HTTP request open
        uploadReq.write(fullPng.subarray(0, 16));

        let observedTempName = null;
        let observedTempSize = 0;
        const waitDeadline = Date.now() + 6000;
        while (Date.now() < waitDeadline) {
          const entries = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : [];
          const cand = entries.find((f) => f.includes('.partial-')) ?? null;
          if (cand) {
            try {
              const st = fs.statSync(path.join(mediaDir, cand));
              if (st.size >= 16) {
                observedTempName = cand;
                observedTempSize = st.size;
                break;
              }
            } catch { /* retry */ }
          }
          await sleep(15);
        }

        if (!observedTempName || observedTempSize < 16) {
          try { uploadReq.destroy(); } catch { /* ignore */ }
          return {
            name,
            preconditionOk: false,
            infraError: `partial temp not observed with >=16 bytes (found=${observedTempName}, size=${observedTempSize})`,
            ok: false,
          };
        }

        let secondOutcome = null;
        if (secondKind === 'auxiliary') {
          const auxScript = [
            `const mod = await import(${JSON.stringify(atomicModuleUrl)});`,
            `const a = await mod.cleanupOrphanTemps(${JSON.stringify(pairDirs.dataDir)});`,
            `const s = mod.cleanupOrphanTempsSync(${JSON.stringify(pairDirs.dataDir)});`,
            `process.stdout.write(JSON.stringify({ asyncRemoved: a.length, syncRemoved: s.length }));`,
          ].join('\n');
          const auxOut = await new Promise((resAux, rejAux) => {
            const p = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', auxScript], {
              env: { ...process.env, HOME: homeDir, STDQ_DATA_DIR: pairDirs.dataDir },
              stdio: ['ignore', 'pipe', 'pipe'],
            });
            let out = '';
            let err = '';
            p.stdout.on('data', (d) => { out += d.toString('utf8'); });
            p.stderr.on('data', (d) => { err += d.toString('utf8'); });
            p.once('exit', (code) => {
              if (code !== 0) rejAux(new Error(`aux exit ${code}: ${err}`));
              else resAux(JSON.parse(out));
            });
          });
          secondOutcome = { status: 'auxiliary_ran', ...auxOut };
        } else if (secondKind) {
          const probeDir = path.join(pairDirs.dataDir, 'backups', '.creating-r11-probe');
          fs.mkdirSync(probeDir, { recursive: true });
          inst2 = await spawnR11Instance({ kind: secondKind, dataDir: pairDirs.dataDir, homeDir, probeDir });
          secondOutcome = inst2.outcome;
          if (!['rejected_writer_locked', 'recovered'].includes(secondOutcome.status)) {
            try { uploadReq.destroy(); } catch { /* ignore */ }
            return {
              name,
              preconditionOk: false,
              infraError: `inst2(${secondKind}) failed: ${JSON.stringify(secondOutcome)}`,
              ok: false,
            };
          }
        } else {
          secondOutcome = { status: 'single_instance' };
        }

        const tempStillPresent = fs.existsSync(path.join(mediaDir, observedTempName));
        const tempSizeAfterSecond = tempStillPresent ? fs.statSync(path.join(mediaDir, observedTempName)).size : 0;

        // Complete the upload with the remaining bytes
        uploadReq.end(fullPng.subarray(16));
        const uploadRes = await finishUploadPromise;

        let immediateGetOk = false;
        let immediateCatalogOk = false;
        let restartGetOk = false;
        let restartCatalogOk = false;
        const assetUrl = uploadRes.json?.asset?.url ?? null;
        const assetId = uploadRes.json?.asset?.id ?? null;

        if (uploadRes.status === 201 && assetUrl && assetId) {
          const g1 = await fetchMediaRaw(inst1, assetUrl);
          immediateGetOk = g1.status === 200 && g1.sha256 === expectedSha;
          const lib1 = await fetch(`${inst1.baseUrl}/api/station/library`, { headers: { Origin: inst1.baseUrl }, signal: AbortSignal.timeout(5000) });
          const lib1Json = lib1.status === 200 ? await lib1.json() : null;
          immediateCatalogOk = Boolean(lib1Json?.library?.assets?.some((a) => a.id === assetId && a.url === assetUrl && a.isMissing !== true));
        }

        // Cleanly stop inst2 and inst1, then perform a clean restart to verify persistence & lock release
        if (inst2) { await inst2.stop(); inst2 = null; }
        await inst1.stop();
        inst1 = null;

        let restartOutcome = null;
        if (uploadRes.status === 201 && assetUrl && assetId) {
          instRestart = await spawnR11Instance({ kind: 'desktop', dataDir: pairDirs.dataDir, homeDir });
          restartOutcome = instRestart.outcome;
          if (instRestart.outcome.status === 'recovered' && instRestart.port) {
            const g2 = await fetchMediaRaw(instRestart, assetUrl);
            restartGetOk = g2.status === 200 && g2.sha256 === expectedSha;
            const lib2 = await fetch(`${instRestart.baseUrl}/api/station/library`, { headers: { Origin: instRestart.baseUrl }, signal: AbortSignal.timeout(5000) });
            const lib2Json = lib2.status === 200 ? await lib2.json() : null;
            restartCatalogOk = Boolean(lib2Json?.library?.assets?.some((a) => a.id === assetId && a.url === assetUrl && a.isMissing !== true));
          }
          await instRestart.stop();
          instRestart = null;
        }

        const auxProtected = secondKind !== 'auxiliary'
          || (secondOutcome?.asyncRemoved === 0 && secondOutcome?.syncRemoved === 0);
        const ok = tempStillPresent
          && tempSizeAfterSecond >= 16
          && auxProtected
          && uploadRes.status === 201
          && immediateGetOk
          && immediateCatalogOk
          && restartGetOk
          && restartCatalogOk;

        return {
          name,
          firstKind,
          secondKind: secondKind ?? 'none',
          preconditionOk: true,
          observedTempName,
          observedTempSize,
          secondOutcome,
          tempStillPresent,
          tempSizeAfterSecond,
          uploadStatus: uploadRes.status,
          uploadCode: uploadRes.json?.code ?? null,
          immediateGetOk,
          immediateCatalogOk,
          restartOutcome: restartOutcome?.status ?? null,
          restartGetOk,
          restartCatalogOk,
          ok,
        };
      } finally {
        const stops = await Promise.allSettled([inst2, inst1, instRestart].filter(Boolean).map((i) => i.stop()));
        pairDirs.cleanup();
        const failed = stops.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
      }
    };

    let validAttempts = 0;
    let realPartialObservedCount = 0;
    let realPartialExistsAfterKillCount = 0;
    let realSigkillPartialCleaned = 0;
    let realLogoWriterObservedCount = 0;
    let logoTmpAllFormatsCleanedCount = 0;
    let controlTmpCleanedCount = 0;
    let canonicalAndLogosIntactCount = 0;
    let secondRestartAndParityOkCount = 0;
    let boundariesSafeOkCount = 0;
    let activeLockRecoveryAndDeleteErrOkCount = 0;
    let r11PreconditionsCompleteCount = 0;
    let r11AllScenariosOkCount = 0;
    let r12StrictWitnessesOkCount = 0;
    const runEvidence = [];

    for (let i = 0; i < attempts; i += 1) {
      const dirs = createIsolatedRuntimeDir('om16b2-h02-3-');
      let engine = null;
      const extraTempDirs = [];
      try {
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const mediaDir = path.join(dirs.dataDir, 'media');
        const assetsDir = path.join(dirs.dataDir, 'assets');
        const backupsDir = path.join(dirs.dataDir, 'backups');
        const quarantineDir = path.join(dirs.dataDir, 'quarantine');

        // 1. Seed canonical media + canonical PNG/JPG/WebP logos (record exact SHA-256 & catalog availability)
        const canonicalBytes = createSyntheticPngWithTag(`h023-canonical-media-${i}`);
        const canonicalSha = sha256Buf(canonicalBytes);
        const validUp = await engine.request('/api/station/media', {
          method: 'POST',
          headers: { 'Content-Type': 'image/png', 'X-File-Name': `canonical-${i}.png` },
          body: canonicalBytes,
        });
        if (validUp.status !== 201 || !validUp.json?.asset?.id) {
          throw new Error(`H02.3 canonical media upload failed: ${validUp.status}`);
        }
        const canonicalAsset = validUp.json.asset;
        const canonicalFile = canonicalAsset.url.split('/').pop();

        const uploadLogo = async (mime, bytes, ext) => {
          const r = await engine.request('/api/station/assets/logo', {
            method: 'POST',
            headers: { 'Content-Type': mime },
            body: bytes,
          });
          if (r.status !== 201 || !r.json?.url) {
            throw new Error(`H02.3 logo upload (${ext}) failed: ${r.status} ${r.text}`);
          }
          return { ext, url: r.json.url, filename: r.json.url.split('/').pop(), sha256: sha256Buf(bytes) };
        };
        const logoPng = await uploadLogo('image/png', createSyntheticPngWithTag(`h023-logo-png-${i}`), 'png');
        const logoJpg = await uploadLogo('image/jpeg', createSyntheticJpgWithTag(`h023-logo-jpg-${i}`), 'jpg');
        const logoWebp = await uploadLogo('image/webp', createSyntheticWebpWithTag(`h023-logo-webp-${i}`), 'webp');

        // 2. REAL SIGKILL during in-progress chunked POST /api/station/media upload
        const u = new URL('/api/station/media', engine.baseUrl);
        const slowReq = http.request({
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: {
            Origin: engine.baseUrl,
            'Content-Type': 'image/png',
            'X-File-Name': `interrupted-upload-${i}.png`,
            'Transfer-Encoding': 'chunked',
          },
        });
        slowReq.on('error', () => { /* expected ECONNRESET */ });
        slowReq.write(SYNTHETIC_PNG_1X1.subarray(0, 16));

        let realPartialFile = null;
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const entries = fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir) : [];
          realPartialFile = entries.find((f) => f.includes('.partial-')) ?? null;
          if (realPartialFile) break;
          await sleep(25);
        }

        const realPartialObservedBeforeKill = Boolean(realPartialFile && fs.existsSync(path.join(mediaDir, realPartialFile)));
        if (realPartialObservedBeforeKill) await engine.stop('SIGKILL');
        else await engine.stop('SIGTERM');
        try { slowReq.destroy(); } catch { /* ignore */ }
        engine = null;
        const realPartialExistsAfterKill = Boolean(realPartialFile && fs.existsSync(path.join(mediaDir, realPartialFile)));

        // 3. REAL SIGKILL on child logo writer (PNG) + producer-derived uniqueTempPath temps (JPG & WebP)
        fs.mkdirSync(assetsDir, { recursive: true });
        const realLogoPngKill = await spawnSigkillLogoWriter(assetsDir, 'png', createSyntheticPngWithTag(`h023-kill-logo-png-${i}`));
        const simLogoJpgPath = uniqueTempPath(path.join(assetsDir, `${crypto.randomUUID()}.jpg`), 'logo-tmp');
        const simLogoWebpPath = uniqueTempPath(path.join(assetsDir, `${crypto.randomUUID()}.webp`), 'logo-tmp');
        fs.writeFileSync(simLogoJpgPath, createSyntheticJpgWithTag(`h023-sim-logo-jpg-${i}`), { mode: 0o600 });
        fs.writeFileSync(simLogoWebpPath, createSyntheticWebpWithTag(`h023-sim-logo-webp-${i}`), { mode: 0o600 });
        const simLogoJpgName = path.basename(simLogoJpgPath);
        const simLogoWebpName = path.basename(simLogoWebpPath);

        const controlTmp = '.control-orphan.tmp';
        fs.writeFileSync(path.join(mediaDir, controlTmp), Buffer.from('control-tmp'));

        // 4. Boundary fixtures BEFORE Restart #1 (decoys, wrong dirs, matching-name dir, symlinks, external witness, quarantine/backups)
        const witnessFile = path.join(dirs.root, `external-witness-${i}.txt`);
        const witnessBytes = Buffer.from(`EXTERNAL-WITNESS-DO-NOT-DELETE-${i}`, 'utf8');
        const witnessSha = sha256Buf(witnessBytes);
        fs.writeFileSync(witnessFile, witnessBytes);

        const externalDir = path.join(dirs.root, `external-dir-${i}`);
        fs.mkdirSync(externalDir, { recursive: true });
        const externalDirFile = path.join(externalDir, 'keep-external.txt');
        fs.writeFileSync(externalDirFile, 'KEEP-EXTERNAL-DIR');

        const symlinkPartialInMedia = path.join(mediaDir, `.aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.partial-12345-1700000000000`);
        fs.symlinkSync(witnessFile, symlinkPartialInMedia);

        fs.mkdirSync(backupsDir, { recursive: true });
        const symlinkCreatingInBackups = path.join(backupsDir, '.creating-symlink-witness');
        fs.symlinkSync(externalDir, symlinkCreatingInBackups);

        const dirWithOrphanName = path.join(mediaDir, `.bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.partial-12345-1700000000000`);
        fs.mkdirSync(dirWithOrphanName, { recursive: true });
        const dirWithOrphanNested = path.join(dirWithOrphanName, 'nested-keep.txt');
        fs.writeFileSync(dirWithOrphanNested, 'DIR-MUST-NOT-BE-REMOVED');

        const decoyFiles = [
          // Similar names / missing dot / invalid UUID / invalid suffixes
          path.join(mediaDir, '11111111-2222-4333-8444-555555555555.partial-12345-1700000000000'),
          path.join(mediaDir, '.not-a-valid-uuid.partial-12345-1700000000000'),
          path.join(mediaDir, '.11111111-2222-4333-8444-555555555555.partial-0-1700000000000'),
          path.join(mediaDir, '.11111111-2222-4333-8444-555555555555.partial-12345-abc'),
          path.join(assetsDir, '.11111111-2222-4333-8444-555555555555.gif.logo-tmp-12345-1700000000000-deadbeef'),
          path.join(assetsDir, '.11111111-2222-4333-8444-555555555555.png.logo-tmp-12345-1700000000000-deadbee'),
          // Wrong directories (valid patterns placed in wrong subdir!)
          path.join(assetsDir, `.${crypto.randomUUID()}.partial-12345-1700000000000`),
          path.join(dirs.dataDir, `.${crypto.randomUUID()}.partial-12345-1700000000000`),
          path.join(mediaDir, `.${crypto.randomUUID()}.png.logo-tmp-12345-1700000000000-deadbeef`),
          path.join(dirs.dataDir, `.${crypto.randomUUID()}.png.logo-tmp-12345-1700000000000-deadbeef`),
          // Protected non-temp artifacts (backups & quarantine)
          path.join(quarantineDir, 'evidence-keep.json'),
          path.join(backupsDir, 'completed-backup-keep', 'manifest.json'),
        ];
        fs.mkdirSync(quarantineDir, { recursive: true });
        fs.mkdirSync(path.join(backupsDir, 'completed-backup-keep'), { recursive: true });
        for (const df of decoyFiles) {
          fs.writeFileSync(df, `DECOY-KEEP:${path.basename(df)}`);
        }

        // 5. AUTOMATIC Restart #1 — measure startup recovery BEFORE ANY manual cleanup!
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });

        const realPartialCleanedAuto = Boolean(realPartialFile && !fs.existsSync(path.join(mediaDir, realPartialFile)));
        const realLogoPngCleanedAuto = Boolean(realLogoPngKill.filename && !fs.existsSync(path.join(assetsDir, realLogoPngKill.filename)));
        const simLogoJpgCleanedAuto = !fs.existsSync(simLogoJpgPath);
        const simLogoWebpCleanedAuto = !fs.existsSync(simLogoWebpPath);
        const controlTmpCleanedAuto = !fs.existsSync(path.join(mediaDir, controlTmp));

        // Verify canonical media + catalog + all 3 canonical logos via HTTP & SHA-256
        const canGet1 = await fetchMediaRaw(engine, canonicalAsset.url);
        const libAfter1 = (await engine.request('/api/station/library')).json?.library;
        const canEntry1 = libAfter1?.assets?.find((a) => a.id === canonicalAsset.id);
        const lPngGet1 = await fetchMediaRaw(engine, logoPng.url);
        const lJpgGet1 = await fetchMediaRaw(engine, logoJpg.url);
        const lWebpGet1 = await fetchMediaRaw(engine, logoWebp.url);

        const canonicalAndLogosIntact1 = Boolean(
          fs.existsSync(path.join(mediaDir, canonicalFile))
          && canGet1.status === 200 && canGet1.sha256 === canonicalSha
          && canEntry1 && canEntry1.isMissing === false
          && lPngGet1.status === 200 && lPngGet1.sha256 === logoPng.sha256
          && lJpgGet1.status === 200 && lJpgGet1.sha256 === logoJpg.sha256
          && lWebpGet1.status === 200 && lWebpGet1.sha256 === logoWebp.sha256,
        );

        // Verify ALL boundaries preserved after Restart #1
        const safeLstat = (target) => {
          try { return fs.lstatSync(target); } catch { return null; }
        };
        const allDecoysPreserved = decoyFiles.every((df) => fs.existsSync(df));
        const symlinkPartialPreserved = Boolean(safeLstat(symlinkPartialInMedia)?.isSymbolicLink());
        const symlinkBackupPreserved = Boolean(safeLstat(symlinkCreatingInBackups)?.isSymbolicLink());
        const witnessIntact = fs.existsSync(witnessFile) && sha256Buf(fs.readFileSync(witnessFile)) === witnessSha;
        const externalDirIntact = fs.existsSync(externalDirFile);
        const orphanNamedDirIntact = Boolean(safeLstat(dirWithOrphanName)?.isDirectory()) && fs.existsSync(dirWithOrphanNested);
        const boundariesSafeOk = Boolean(
          allDecoysPreserved
          && symlinkPartialPreserved
          && symlinkBackupPreserved
          && witnessIntact
          && externalDirIntact
          && orphanNamedDirIntact,
        );

        // 6. Active upload protection WHILE engine is LIVE (second process calling cleanupOrphanTemps / Sync MUST NOT remove active partial!)
        const activeUploadBytes = createSyntheticPngWithTag(`h023-active-upload-${i}`);
        const activeUploadSha = sha256Buf(activeUploadBytes);
        const uActive = new URL('/api/station/media', engine.baseUrl);
        let activePartialFile = null;
        let secondProcAsyncRemoved = null;
        let secondProcSyncRemoved = null;
        let activePartialSurvivedClean = false;

        const activeUploadPromise = new Promise((resolveUp, rejectUp) => {
          const req = http.request({
            hostname: uActive.hostname,
            port: uActive.port,
            path: uActive.pathname,
            method: 'POST',
            headers: {
              Origin: engine.baseUrl,
              'Content-Type': 'image/png',
              'X-File-Name': `active-live-${i}.png`,
              'Transfer-Encoding': 'chunked',
            },
          }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let json = null;
              try { json = JSON.parse(text); } catch { /* ignore */ }
              resolveUp({ status: res.statusCode, json, text });
            });
          });
          req.on('error', rejectUp);
          req.write(activeUploadBytes.subarray(0, 16));

          (async () => {
            try {
              const dl = Date.now() + 4000;
              while (Date.now() < dl) {
                const entries = fs.readdirSync(mediaDir);
                activePartialFile = entries.find((f) => f.includes('.partial-')) ?? null;
                if (activePartialFile) break;
                await sleep(20);
              }
              if (activePartialFile) {
                // Simulate second process / auxiliary call while Engine #1 holds SingleWriterLock and streams upload
                secondProcAsyncRemoved = await cleanupOrphanTemps(dirs.dataDir);
                secondProcSyncRemoved = cleanupOrphanTempsSync(dirs.dataDir);
                activePartialSurvivedClean = fs.existsSync(path.join(mediaDir, activePartialFile));
              }
              req.end(activeUploadBytes.subarray(16));
            } catch (err) {
              req.destroy(err);
            }
          })();
        });

        const activeUploadRes = await activeUploadPromise;
        const activeUploadGet = activeUploadRes.status === 201 && activeUploadRes.json?.asset?.url
          ? await fetchMediaRaw(engine, activeUploadRes.json.asset.url)
          : { status: 0, sha256: null };
        const activeUploadProtectedOk = Boolean(
          activePartialFile
          && Array.isArray(secondProcAsyncRemoved) && secondProcAsyncRemoved.length === 0
          && Array.isArray(secondProcSyncRemoved) && secondProcSyncRemoved.length === 0
          && activePartialSurvivedClean
          && activeUploadRes.status === 201
          && activeUploadGet.status === 200
          && activeUploadGet.sha256 === activeUploadSha,
        );

        // 7. Second Restart (idempotency check)
        await engine.stop();
        engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
        const canGet2 = await fetchMediaRaw(engine, canonicalAsset.url);
        const activeGet2 = activeUploadRes.json?.asset?.url ? await fetchMediaRaw(engine, activeUploadRes.json.asset.url) : { status: 0, sha256: null };
        const lPngGet2 = await fetchMediaRaw(engine, logoPng.url);
        const lJpgGet2 = await fetchMediaRaw(engine, logoJpg.url);
        const lWebpGet2 = await fetchMediaRaw(engine, logoWebp.url);
        const secondRestartIdempotentOk = Boolean(
          canGet2.status === 200 && canGet2.sha256 === canonicalSha
          && activeGet2.status === 200 && activeGet2.sha256 === activeUploadSha
          && lPngGet2.status === 200 && lPngGet2.sha256 === logoPng.sha256
          && lJpgGet2.status === 200 && lJpgGet2.sha256 === logoJpg.sha256
          && lWebpGet2.status === 200 && lWebpGet2.sha256 === logoWebp.sha256
          && decoyFiles.every((df) => fs.existsSync(df))
          && fs.existsSync(witnessFile) && sha256Buf(fs.readFileSync(witnessFile)) === witnessSha,
        );
        await engine.stop();
        engine = null;

        // 8. Direct sync vs async parity + recovery-locked + privilege-independent delete error
        const setupParityDir = (prefix) => {
          const pDir = createIsolatedRuntimeDir(prefix);
          extraTempDirs.push(pDir);
          const m = path.join(pDir.dataDir, 'media');
          const a = path.join(pDir.dataDir, 'assets');
          const b = path.join(pDir.dataDir, 'backups');
          fs.mkdirSync(m, { recursive: true });
          fs.mkdirSync(a, { recursive: true });
          fs.mkdirSync(path.join(b, '.creating-999-abc'), { recursive: true });
          const u1 = '22222222-3333-4444-8555-666666666666';
          const u2 = '33333333-4444-4555-8666-777777777777';
          const u3 = '44444444-5555-4666-8777-888888888888';
          const u4 = '55555555-6666-4777-8888-999999999999';
          // Expected removed
          fs.writeFileSync(path.join(m, `.${u1}.partial-4242-1700000000000`), 'part');
          fs.writeFileSync(path.join(a, `.${u2}.png.logo-tmp-4242-1700000000000-a1b2c3d4`), 'png');
          fs.writeFileSync(path.join(a, `.${u3}.jpg.logo-tmp-4242-1700000000000-b2c3d4e5`), 'jpg');
          fs.writeFileSync(path.join(a, `.${u4}.webp.logo-tmp-4242-1700000000000-c3d4e5f6`), 'webp');
          fs.writeFileSync(path.join(pDir.dataDir, '.station.json.tmp-4242-1700000000000-12345678'), 'tmp');
          // Expected preserved (including active media-delete tx & staged!)
          fs.writeFileSync(path.join(m, `${u1}.png`), 'canonical');
          fs.writeFileSync(path.join(m, `.media-delete-tx-op123456.json`), '{"version":1}');
          fs.writeFileSync(path.join(m, `.media-delete-staged-op123456-${u1}.png`), 'staged');
          fs.writeFileSync(path.join(m, `.${u2}.png.logo-tmp-4242-1700000000000-a1b2c3d4`), 'wrong-dir');
          fs.writeFileSync(path.join(a, `.${u1}.partial-4242-1700000000000`), 'wrong-dir');
          return pDir;
        };
        const pSync = setupParityDir('om16b2-parity-sync-');
        const pAsync = setupParityDir('om16b2-parity-async-');
        const relRemovedSync = cleanupOrphanTempsSync(pSync.dataDir).map((p) => path.relative(pSync.dataDir, p)).sort();
        const relRemovedAsync = (await cleanupOrphanTemps(pAsync.dataDir)).map((p) => path.relative(pAsync.dataDir, p)).sort();
        const expectedRelRemoved = [
          'backups/.creating-999-abc',
          '.station.json.tmp-4242-1700000000000-12345678',
          'media/.22222222-3333-4444-8555-666666666666.partial-4242-1700000000000',
          'assets/.33333333-4444-4555-8666-777777777777.png.logo-tmp-4242-1700000000000-a1b2c3d4',
          'assets/.44444444-5555-4666-8777-888888888888.jpg.logo-tmp-4242-1700000000000-b2c3d4e5',
          'assets/.55555555-6666-4777-8888-999999999999.webp.logo-tmp-4242-1700000000000-c3d4e5f6',
        ].sort();
        const syncAsyncParityOk = JSON.stringify(relRemovedSync) === JSON.stringify(expectedRelRemoved)
          && JSON.stringify(relRemovedAsync) === JSON.stringify(expectedRelRemoved)
          && fs.existsSync(path.join(pSync.dataDir, 'media', '.media-delete-tx-op123456.json'))
          && fs.existsSync(path.join(pSync.dataDir, 'media', '.media-delete-staged-op123456-22222222-3333-4444-8555-666666666666.png'))
          && fs.existsSync(path.join(pAsync.dataDir, 'media', '.media-delete-tx-op123456.json'))
          && fs.existsSync(path.join(pAsync.dataDir, 'media', '.media-delete-staged-op123456-22222222-3333-4444-8555-666666666666.png'));

        // Recovery-locked control (.restore-journal.json present -> cleanup MUST remove 0 files)
        const pLocked = createIsolatedRuntimeDir('om16b2-rec-locked-');
        extraTempDirs.push(pLocked);
        fs.mkdirSync(path.join(pLocked.dataDir, 'media'), { recursive: true });
        fs.writeFileSync(path.join(pLocked.dataDir, '.restore-journal.json'), '{corrupt-journal');
        const lockedPartial = path.join(pLocked.dataDir, 'media', `.${crypto.randomUUID()}.partial-4242-1700000000000`);
        const lockedLegacyTmp = path.join(pLocked.dataDir, 'media', '.locked-legacy.tmp');
        fs.writeFileSync(lockedPartial, 'locked-temp');
        fs.writeFileSync(lockedLegacyTmp, 'locked-legacy-tmp');
        const lockedRemovedSync = cleanupOrphanTempsSync(pLocked.dataDir);
        const lockedRemovedAsync = await cleanupOrphanTemps(pLocked.dataDir);
        const recoveryLockedProtectedOk = lockedRemovedSync.length === 0
          && lockedRemovedAsync.length === 0
          && fs.existsSync(lockedPartial)
          && fs.existsSync(lockedLegacyTmp);

        // Privilege-independent delete-error control (inject EACCES on unlinkSync & fsPromises.unlink; must NOT report surviving file as removed!)
        const pErr = createIsolatedRuntimeDir('om16b2-del-err-');
        extraTempDirs.push(pErr);
        fs.mkdirSync(path.join(pErr.dataDir, 'media'), { recursive: true });
        const errPartial = path.join(pErr.dataDir, 'media', `.${crypto.randomUUID()}.partial-4242-1700000000000`);
        fs.writeFileSync(errPartial, 'cannot-delete');
        let syncMockHits = 0;
        let asyncMockHits = 0;
        const mSync = mock.method(fs, 'unlinkSync', () => {
          syncMockHits += 1;
          throw Object.assign(new Error('Injected EACCES sync'), { code: 'EACCES' });
        });
        const mAsync = mock.method(fsPromises, 'unlink', async () => {
          asyncMockHits += 1;
          throw Object.assign(new Error('Injected EACCES async'), { code: 'EACCES' });
        });
        let errRemovedSync = [];
        let errRemovedAsync = [];
        try {
          errRemovedSync = cleanupOrphanTempsSync(pErr.dataDir);
          errRemovedAsync = await cleanupOrphanTemps(pErr.dataDir);
        } finally {
          mSync.mock.restore();
          mAsync.mock.restore();
        }
        const deleteErrorHonestOk = syncMockHits > 0
          && asyncMockHits > 0
          && errRemovedSync.length === 0
          && errRemovedAsync.length === 0
          && fs.existsSync(errPartial);

        // 9. OM-16B.2-R1 (R1.1): Cross-instance active upload protection across Vite dev/preview and compiled desktop
        const r11Scenarios = [];
        for (const spec of [
          { name: 'preview_to_preview', firstKind: 'preview', secondKind: 'preview' },
          { name: 'dev_to_preview', firstKind: 'dev', secondKind: 'preview' },
          { name: 'preview_to_desktop', firstKind: 'preview', secondKind: 'desktop' },
          { name: 'desktop_to_preview', firstKind: 'desktop', secondKind: 'preview' },
          { name: 'single_instance_preview', firstKind: 'preview', secondKind: null },
          { name: 'vite_upload_auxiliary_proc', firstKind: 'preview', secondKind: 'auxiliary' },
        ]) {
          r11Scenarios.push(await runR11PairScenario({ ...spec, attemptIdx: i }));
        }

        // Control: post-release restart & legitimate abandoned temp recovery after clean Vite release
        const postReleaseDirs = createIsolatedRuntimeDir(`om16b2r1-post-release-${i}-`);
        extraTempDirs.push(postReleaseDirs);
        const prHome = path.join(postReleaseDirs.root, 'home');
        fs.mkdirSync(prHome, { recursive: true });
        let pr1 = null;
        let pr2 = null;
        let postReleaseResult = { preconditionOk: false, ok: false };
        try {
          pr1 = await spawnR11Instance({ kind: 'preview', dataDir: postReleaseDirs.dataDir, homeDir: prHome });
          const pr1Ready = pr1.outcome.status === 'recovered' && Boolean(pr1.port);
          await pr1.stop();
          pr1 = null;
          const lockGoneAfterClose = !fs.existsSync(path.join(postReleaseDirs.dataDir, '.writer.lock'));
          // Seed a legitimate abandoned upload temp to confirm post-release startup still recovers real orphans
          const prMediaDir = path.join(postReleaseDirs.dataDir, 'media');
          fs.mkdirSync(prMediaDir, { recursive: true });
          const prOrphanPath = path.join(prMediaDir, `.${crypto.randomUUID()}.partial-4242-1767190000000`);
          fs.writeFileSync(prOrphanPath, 'legitimate-abandoned-partial');
          pr2 = await spawnR11Instance({ kind: 'desktop', dataDir: postReleaseDirs.dataDir, homeDir: prHome });
          const pr2Ready = pr2.outcome.status === 'recovered' && Boolean(pr2.port);
          const prOrphanCleaned = !fs.existsSync(prOrphanPath);
          await pr2.stop();
          pr2 = null;
          postReleaseResult = {
            preconditionOk: pr1Ready,
            pr1Ready,
            lockGoneAfterClose,
            pr2Ready,
            prOrphanCleaned,
            ok: pr1Ready && lockGoneAfterClose && pr2Ready && prOrphanCleaned,
          };
        } finally {
          if (pr2) await pr2.stop();
          if (pr1) await pr1.stop();
        }

        const r11PreconditionsOk = r11Scenarios.every((s) => s.preconditionOk) && postReleaseResult.preconditionOk;
        const r11AllOk = r11PreconditionsOk && r11Scenarios.every((s) => s.ok) && postReleaseResult.ok;

        // 10. OM-16B.2-R1 (R1.2): Producer-strict UUID v4 (lowercase, version 4, variant 8/9/a/b) & canonical decimal numbers
        const r12WitnessSpecs = [
          {
            id: 'media-bad-version',
            relPath: 'media/.12345678-1234-0123-8123-123456789abc.partial-4242-1767190000000',
            content: Buffer.from(`R12-WITNESS-MEDIA-VER-${i}`),
          },
          {
            id: 'media-bad-variant',
            relPath: 'media/.12345678-1234-4123-1123-123456789abc.partial-4242-1767190000000',
            content: Buffer.from(`R12-WITNESS-MEDIA-VAR-${i}`),
          },
          {
            id: 'media-zero-ms',
            relPath: 'media/.12345678-1234-4123-8123-123456789abc.partial-4242-0000000000000',
            content: Buffer.from(`R12-WITNESS-MEDIA-MS0-${i}`),
          },
          {
            id: 'assets-bad-version',
            relPath: 'assets/.12345678-1234-0123-8123-123456789abc.png.logo-tmp-4242-1767190000000-deadbeef',
            content: Buffer.from(`R12-WITNESS-ASSETS-VER-${i}`),
          },
          {
            id: 'assets-bad-variant',
            relPath: 'assets/.12345678-1234-4123-1123-123456789abc.png.logo-tmp-4242-1767190000000-deadbeef',
            content: Buffer.from(`R12-WITNESS-ASSETS-VAR-${i}`),
          },
          {
            id: 'assets-zero-ms',
            relPath: 'assets/.12345678-1234-4123-8123-123456789abc.png.logo-tmp-4242-0000000000000-deadbeef',
            content: Buffer.from(`R12-WITNESS-ASSETS-MS0-${i}`),
          },
        ].map((w) => ({ ...w, sha256: sha256Buf(w.content) }));

        const seedR12Tree = (rootDataDir) => {
          fs.mkdirSync(path.join(rootDataDir, 'media'), { recursive: true });
          fs.mkdirSync(path.join(rootDataDir, 'assets'), { recursive: true });
          for (const w of r12WitnessSpecs) {
            fs.writeFileSync(path.join(rootDataDir, w.relPath), w.content);
          }
          // Valid producer controls (all 4 RFC 4122 variants 8/9/a/b + PNG/JPG/WebP)
          const validControls = [
            `media/.${crypto.randomUUID()}.partial-4242-1767190000000`,
            `assets/.${crypto.randomUUID()}.png.logo-tmp-4242-1767190000000-deadbeef`,
            `assets/.${crypto.randomUUID()}.jpg.logo-tmp-4242-1767190000000-deadbeef`,
            `assets/.${crypto.randomUUID()}.webp.logo-tmp-4242-1767190000000-deadbeef`,
          ];
          for (const rel of validControls) {
            fs.writeFileSync(path.join(rootDataDir, rel), 'valid-producer-orphan');
          }
          // Canonical assets PNG/JPG/WebP preserved
          const canonicalFiles = [
            { rel: `assets/${crypto.randomUUID()}.png`, buf: createSyntheticPngWithTag(`r12-keep-png-${i}`) },
            { rel: `assets/${crypto.randomUUID()}.jpg`, buf: createSyntheticJpgWithTag(`r12-keep-jpg-${i}`) },
            { rel: `assets/${crypto.randomUUID()}.webp`, buf: createSyntheticWebpWithTag(`r12-keep-webp-${i}`) },
          ].map((c) => ({ ...c, sha256: sha256Buf(c.buf) }));
          for (const c of canonicalFiles) {
            fs.writeFileSync(path.join(rootDataDir, c.rel), c.buf);
          }
          return { validControls, canonicalFiles };
        };

        const checkR12TreeState = (rootDataDir, validControls, canonicalFiles) => {
          const witnessesPreserved = r12WitnessSpecs.map((w) => {
            const fp = path.join(rootDataDir, w.relPath);
            const exists = fs.existsSync(fp);
            const bytesOk = exists && sha256Buf(fs.readFileSync(fp)) === w.sha256;
            return { id: w.id, relPath: w.relPath, exists, bytesOk };
          });
          const controlsCleanedCount = validControls.filter((rel) => !fs.existsSync(path.join(rootDataDir, rel))).length;
          const canonicalIntactCount = canonicalFiles.filter((c) => {
            const fp = path.join(rootDataDir, c.rel);
            return fs.existsSync(fp) && sha256Buf(fs.readFileSync(fp)) === c.sha256;
          }).length;
          return {
            witnessesPreservedCount: witnessesPreserved.filter((w) => w.exists && w.bytesOk).length,
            witnessesPreserved,
            controlsCleanedCount,
            canonicalIntactCount,
            ok: witnessesPreserved.every((w) => w.exists && w.bytesOk)
              && controlsCleanedCount === validControls.length
              && canonicalIntactCount === canonicalFiles.length,
          };
        };

        // R1.2a: Automatic startup #1 + second restart #2 on compiled engine
        const r12AutoDirs = createIsolatedRuntimeDir(`om16b2r1-r12-auto-${i}-`);
        extraTempDirs.push(r12AutoDirs);
        const r12SeedAuto = seedR12Tree(r12AutoDirs.dataDir);
        let r12Eng1 = null;
        let r12Eng2 = null;
        let r12Restart1State = null;
        let r12Restart2State = null;
        try {
          r12Eng1 = await spawnIsolatedEngine({ dataDir: r12AutoDirs.dataDir, keepDir: true, buildRoot });
          r12Restart1State = checkR12TreeState(r12AutoDirs.dataDir, r12SeedAuto.validControls, r12SeedAuto.canonicalFiles);
          await r12Eng1.stop();
          r12Eng1 = null;

          r12Eng2 = await spawnIsolatedEngine({ dataDir: r12AutoDirs.dataDir, keepDir: true, buildRoot });
          r12Restart2State = checkR12TreeState(r12AutoDirs.dataDir, r12SeedAuto.validControls, r12SeedAuto.canonicalFiles);
          await r12Eng2.stop();
          r12Eng2 = null;
        } finally {
          if (r12Eng2) await r12Eng2.stop();
          if (r12Eng1) await r12Eng1.stop();
        }

        // R1.2b: Direct sync & async cleanup parity on identical trees
        const r12SyncDir = createIsolatedRuntimeDir(`om16b2r1-r12-sync-${i}-`);
        const r12AsyncDir = createIsolatedRuntimeDir(`om16b2r1-r12-async-${i}-`);
        extraTempDirs.push(r12SyncDir, r12AsyncDir);
        const r12SeedSync = seedR12Tree(r12SyncDir.dataDir);
        const r12SeedAsync = seedR12Tree(r12AsyncDir.dataDir);
        const r12RemovedSync = cleanupOrphanTempsSync(r12SyncDir.dataDir).map((p) => path.relative(r12SyncDir.dataDir, p)).sort();
        const r12RemovedAsync = (await cleanupOrphanTemps(r12AsyncDir.dataDir)).map((p) => path.relative(r12AsyncDir.dataDir, p)).sort();
        const r12SyncState = checkR12TreeState(r12SyncDir.dataDir, r12SeedSync.validControls, r12SeedSync.canonicalFiles);
        const r12AsyncState = checkR12TreeState(r12AsyncDir.dataDir, r12SeedAsync.validControls, r12SeedAsync.canonicalFiles);
        const r12SyncRemovedExact = JSON.stringify(r12RemovedSync) === JSON.stringify([...r12SeedSync.validControls].sort());
        const r12AsyncRemovedExact = JSON.stringify(r12RemovedAsync) === JSON.stringify([...r12SeedAsync.validControls].sort());
        const r12StrictOk = Boolean(r12Restart1State?.ok)
          && Boolean(r12Restart2State?.ok)
          && r12SyncState.ok
          && r12AsyncState.ok
          && r12SyncRemovedExact
          && r12AsyncRemovedExact;

        const allLogoFormatsCleaned = realLogoPngKill.existedBeforeKill
          && realLogoPngKill.existsAfterKill
          && realLogoPngCleanedAuto
          && simLogoJpgCleanedAuto
          && simLogoWebpCleanedAuto;
        const secondRestartAndParityOk = secondRestartIdempotentOk && syncAsyncParityOk;
        const activeLockRecoveryAndDeleteErrOk = activeUploadProtectedOk && recoveryLockedProtectedOk && deleteErrorHonestOk;

        validAttempts += 1;
        if (realPartialObservedBeforeKill) realPartialObservedCount += 1;
        if (realPartialExistsAfterKill) realPartialExistsAfterKillCount += 1;
        if (realPartialObservedBeforeKill && realPartialExistsAfterKill && realPartialCleanedAuto) realSigkillPartialCleaned += 1;
        if (realLogoPngKill.existedBeforeKill && realLogoPngKill.existsAfterKill) realLogoWriterObservedCount += 1;
        if (allLogoFormatsCleaned) logoTmpAllFormatsCleanedCount += 1;
        if (controlTmpCleanedAuto) controlTmpCleanedCount += 1;
        if (canonicalAndLogosIntact1) canonicalAndLogosIntactCount += 1;
        if (secondRestartAndParityOk) secondRestartAndParityOkCount += 1;
        if (boundariesSafeOk) boundariesSafeOkCount += 1;
        if (activeLockRecoveryAndDeleteErrOk) activeLockRecoveryAndDeleteErrOkCount += 1;
        if (r11PreconditionsOk) r11PreconditionsCompleteCount += 1;
        if (r11AllOk) r11AllScenariosOkCount += 1;
        if (r12StrictOk) r12StrictWitnessesOkCount += 1;

        runEvidence.push({
          attempt: i + 1,
          realUploadSigkill: {
            kind: 'real-sigkill-graphics-engine-upload',
            filename: realPartialFile,
            observedBeforeKill: realPartialObservedBeforeKill,
            existsAfterKill: realPartialExistsAfterKill,
            cleanedAutomaticallyOnRestart1: realPartialCleanedAuto,
          },
          logoTemps: {
            realSigkillPngWriter: {
              ...realLogoPngKill,
              cleanedAutomaticallyOnRestart1: realLogoPngCleanedAuto,
            },
            simulatedViaUniqueTempPathJpg: {
              kind: 'simulated-via-uniqueTempPath',
              filename: simLogoJpgName,
              cleanedAutomaticallyOnRestart1: simLogoJpgCleanedAuto,
            },
            simulatedViaUniqueTempPathWebp: {
              kind: 'simulated-via-uniqueTempPath',
              filename: simLogoWebpName,
              cleanedAutomaticallyOnRestart1: simLogoWebpCleanedAuto,
            },
            allCleanedAutomaticallyOnRestart1: allLogoFormatsCleaned,
          },
          controlTmpCleanedByRestart1: controlTmpCleanedAuto,
          canonicalMediaAndLogosIntact: canonicalAndLogosIntact1,
          secondRestartIdempotentOk,
          syncAsyncParity: {
            ok: syncAsyncParityOk,
            syncRemovedCount: relRemovedSync.length,
            asyncRemovedCount: relRemovedAsync.length,
          },
          boundaries: {
            allDecoysPreserved,
            symlinkPartialPreserved,
            symlinkBackupPreserved,
            witnessIntact,
            externalDirIntact,
            orphanNamedDirIntact,
            ok: boundariesSafeOk,
          },
          activeUploadLockAndControls: {
            activePartialObserved: Boolean(activePartialFile),
            secondProcAsyncRemovedCount: secondProcAsyncRemoved?.length ?? null,
            secondProcSyncRemovedCount: secondProcSyncRemoved?.length ?? null,
            activePartialSurvivedClean,
            activeUploadCompletedStatus: activeUploadRes.status,
            activeUploadShaMatches: activeUploadGet.sha256 === activeUploadSha,
            activeUploadProtectedOk,
            recoveryLockedProtectedOk,
            deleteErrorHonestOk,
            deleteErrorMockHits: { sync: syncMockHits, async: asyncMockHits },
            ok: activeLockRecoveryAndDeleteErrOk,
          },
          r11CrossInstance: {
            preconditionsOk: r11PreconditionsOk,
            allOk: r11AllOk,
            scenarios: r11Scenarios,
            postReleaseRecovery: postReleaseResult,
          },
          r12StrictProducerWitnesses: {
            ok: r12StrictOk,
            restart1WitnessesPreserved: r12Restart1State?.witnessesPreservedCount ?? 0,
            restart2WitnessesPreserved: r12Restart2State?.witnessesPreservedCount ?? 0,
            restart1ControlsCleaned: r12Restart1State?.controlsCleanedCount ?? 0,
            syncWitnessesPreserved: r12SyncState.witnessesPreservedCount,
            asyncWitnessesPreserved: r12AsyncState.witnessesPreservedCount,
            syncRemovedExact: r12SyncRemovedExact,
            asyncRemovedExact: r12AsyncRemovedExact,
            restart1Details: r12Restart1State?.witnessesPreserved ?? [],
          },
        });
      } finally {
        if (engine) await engine.stop();
        for (const extra of extraTempDirs) extra.cleanup();
        dirs.cleanup();
      }
    }

    const sufficientAttempts = validAttempts === attempts && validAttempts >= 1;
    const partialObservationComplete = sufficientAttempts && realPartialObservedCount === attempts && realPartialExistsAfterKillCount === attempts;
    const logoWriterObservationComplete = sufficientAttempts && realLogoWriterObservedCount === attempts;
    const r11ObservationComplete = sufficientAttempts && r11PreconditionsCompleteCount === attempts;

    const assertions = [
      makeAssertion({
        id: 'H02.3-A1-CANONICAL-AND-CONTROL-TMP',
        description: 'Control positivo/negativo: .tmp de control limpiado automáticamente al reiniciar y medios + logos canónicos (PNG/JPG/WebP) preservados con SHA-256 y catálogo íntegros',
        expected: `${attempts}/${attempts}`,
        actual: `controlTmpCleaned=${controlTmpCleanedCount}/${validAttempts}, canonicalAndLogosIntact=${canonicalAndLogosIntactCount}/${validAttempts}`,
        status: (sufficientAttempts && controlTmpCleanedCount === attempts && canonicalAndLogosIntactCount === attempts) ? 'PASS' : 'FAIL',
        level: 'process-restart',
      }),
      makeAssertion({
        id: 'H02.3-A2-SIGKILL-PARTIAL-CLEANED',
        description: 'Temporal real de uploadMedia observado antes y después de SIGKILL (media/.<uuid>.partial-<pid>-<ms>) limpiado automáticamente al reiniciar',
        expected: `${attempts}/${attempts} observados y limpiados`,
        actual: `observed=${realPartialObservedCount}/${validAttempts}, afterKill=${realPartialExistsAfterKillCount}/${validAttempts}, cleaned=${realSigkillPartialCleaned}/${validAttempts}`,
        status: !partialObservationComplete
          ? 'INCONCLUSIVE'
          : (realSigkillPartialCleaned === attempts ? 'PASS' : 'FAIL'),
        level: 'process-sigkill-restart',
      }),
      makeAssertion({
        id: 'H02.3-A3-LOGO-TMP-CLEANED',
        description: 'Temporales de logoAsset (PNG por SIGKILL real de escritor hijo + JPG/WebP derivados de uniqueTempPath en assets/) limpiados automáticamente al reiniciar',
        expected: `${attempts}/${attempts} (PNG/JPG/WebP)`,
        actual: `realPngWriterObserved=${realLogoWriterObservedCount}/${validAttempts}, allFormatsCleaned=${logoTmpAllFormatsCleanedCount}/${validAttempts}`,
        status: !logoWriterObservationComplete
          ? 'INCONCLUSIVE'
          : (logoTmpAllFormatsCleanedCount === attempts ? 'PASS' : 'FAIL'),
        level: 'process-sigkill-restart',
      }),
      makeAssertion({
        id: 'H02.3-A4-SECOND-RESTART-IDEMPOTENT-AND-PARITY',
        description: 'Segundo reinicio idempotente conservando medios, logos y catálogo + paridad exacta entre cleanupOrphanTempsSync y cleanupOrphanTemps (preservando .media-delete-tx/staged)',
        expected: `${attempts}/${attempts}`,
        actual: `${secondRestartAndParityOkCount}/${validAttempts}`,
        status: (sufficientAttempts && secondRestartAndParityOkCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-idempotency-parity',
      }),
      makeAssertion({
        id: 'H02.3-A5-STRICT-NAME-DIR-SYMLINK-BOUNDARIES',
        description: 'Preserva nombres parecidos, UUID/sufijos inválidos, ubicación incorrecta, directorios con nombre coincidente, symlinks de archivo/directorio, testigo externo, respaldos y cuarentena',
        expected: `${attempts}/${attempts}`,
        actual: `${boundariesSafeOkCount}/${validAttempts}`,
        status: (sufficientAttempts && boundariesSafeOkCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-security-boundary',
      }),
      makeAssertion({
        id: 'H02.3-A6-ACTIVE-UPLOAD-LOCK-AND-RECOVERY-PROTECTED',
        description: 'Un segundo proceso/llamada auxiliar no retira una carga activa bajo .writer.lock, respeta recuperación bloqueada (.restore-journal.json) y no declara eliminado un archivo ante fallo de borrado',
        expected: `${attempts}/${attempts}`,
        actual: `${activeLockRecoveryAndDeleteErrOkCount}/${validAttempts}`,
        status: (sufficientAttempts && activeLockRecoveryAndDeleteErrOkCount === attempts) ? 'PASS' : 'FAIL',
        level: 'integration-concurrency-fault',
      }),
      makeAssertion({
        id: 'H02.3-A7-CROSS-INSTANCE-ACTIVE-UPLOAD-PROTECTED',
        description: 'Autoridad única de escritura entre Vite (dev/preview), escritorio compilado y proceso auxiliar: protege subidas activas en las 4 combinaciones (preview->preview, dev->preview, preview->desktop, desktop->preview), instancia única, llamada auxiliar y liberación limpia',
        expected: `${attempts}/${attempts} intentos completos`,
        actual: `preconditions=${r11PreconditionsCompleteCount}/${validAttempts}, allScenariosOk=${r11AllScenariosOkCount}/${validAttempts}`,
        status: !r11ObservationComplete
          ? 'INCONCLUSIVE'
          : (r11AllScenariosOkCount === attempts ? 'PASS' : 'FAIL'),
        level: 'multi-process-vite-desktop',
      }),
      makeAssertion({
        id: 'H02.3-A8-PRODUCER-STRICT-UUIDV4-AND-CANONICAL-NUMBERS',
        description: 'Reglas nuevas restringidas a UUID v4 minúsculas (versión 4, variante 8/9/a/b) y decimales canónicos sin ceros a la izquierda: preserva 6/6 testigos por intento (18/18) en arranque, 2.º reinicio y paridad sync/async, limpiando controles válidos',
        expected: `${attempts}/${attempts} (6/6 testigos preservados y 4/4 controles limpiados por intento)`,
        actual: `${r12StrictWitnessesOkCount}/${validAttempts}`,
        status: (sufficientAttempts && r12StrictWitnessesOkCount === attempts) ? 'PASS' : 'FAIL',
        level: 'process-restart-and-parity',
      }),
    ];

    const hasInconclusive = assertions.some((a) => a.status === 'INCONCLUSIVE');
    const failedIds = assertions.filter((a) => a.status === 'FAIL').map((a) => a.id);
    const allPassed = assertions.every((a) => a.status === 'PASS');

    results.push(buildCaseRecord({
      caseId: 'V-H02.3',
      title: 'Limpieza segura en arranque de temporales interrumpidos (.partial-* por SIGKILL real y .logo-tmp-* PNG/JPG/WebP), límites, autoridad única Vite/escritorio y testigos estrictos UUID v4',
      testLevel: 'proceso hijo real con SIGKILL + multi-proceso Vite/escritorio + doble reinicio + paridad sync/async + límites de filesystem',
      scopeBoundary: 'Distingue interrupción real por SIGKILL en POST /api/station/media y escritor hijo PNG de temporales JPG/WebP derivados de uniqueTempPath; verifica autoridad única multi-proceso Vite dev/preview y escritorio compilado y 6 testigos por intento.',
      precondition: 'Medios y logos canónicos (PNG/JPG/WebP), subida en vuelo con Content-Length, escritor hijo logo-tmp, matriz multi-proceso Vite/escritorio, testigos UUID versión/variante/ms=0, señuelos, symlinks y controles de concurrencia/bloqueo.',
      stimulus: 'SIGKILL en carga activa y escritor hijo logo-tmp, Reinicio #1 automático, matriz de 2.ª instancia durante carga activa, proceso auxiliar, Reinicio #2 idempotente, paridad sync/async, recuperación bloqueada y fallo de borrado.',
      expected: 'Limpieza automática de .partial-* (media/) y .logo-tmp-* PNG/JPG/WebP (assets/) restringida a UUID v4 y decimales canónicos, conservando cargas activas entre instancias, 6/6 testigos por intento, canónicos, señuelos, symlinks y recuperación bloqueada.',
      observed: allPassed
        ? `Propiedad verificada en ${validAttempts}/${attempts} intentos: .partial-* tras SIGKILL real (${realSigkillPartialCleaned}/${validAttempts}) y .logo-tmp-* PNG/JPG/WebP (${logoTmpAllFormatsCleanedCount}/${validAttempts}) limpiados automáticamente, autoridad única Vite/escritorio OK (${r11AllScenariosOkCount}/${validAttempts}), testigos UUID v4/decimal preservados (${r12StrictWitnessesOkCount}/${validAttempts}), 2.º reinicio idempotente y paridad sync/async OK.`
        : `En ${validAttempts}/${attempts} intentos: fallaron [${failedIds.join(', ') || 'ninguno'}]${hasInconclusive ? ' (con observaciones inconclusas)' : ''}.`,
      harnessStatus: sufficientAttempts ? HARNESS_STATUS.PASS : HARNESS_STATUS.FAIL,
      executionStatus: EXECUTION_STATUS.EXECUTED,
      productResult: allPassed
        ? PRODUCT_RESULT.PROPERTY_VERIFIED
        : hasInconclusive && failedIds.length === 0
          ? PRODUCT_RESULT.INCONCLUSIVE
          : PRODUCT_RESULT.DEFECT_REPRODUCED,
      productStatusReason: allPassed
        ? 'Recuperación segura de temporales interrumpidos (OM-16B.2 + R1 / H02.3) verificada en los 8 contratos obligatorios.'
        : `Violaciones detectadas en H02.3: ${failedIds.join(', ') || 'observación inconclusa'}.`,
      reproFrequency: allPassed ? `0/${validAttempts} defectos` : `${validAttempts}/${validAttempts} intentos con violaciones`,
      assertions,
      attemptStats: { requestedAttempts: attempts, validAttempts, completedRuns: runEvidence.length },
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
