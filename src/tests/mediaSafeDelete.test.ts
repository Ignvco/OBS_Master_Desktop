import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EpisodeData, LibraryCatalog, MediaAsset } from '../types/index.ts';
import type { StudioPreset } from '../utils/studioPresets.ts';
import type { StationDocument } from '../server/persistenceSchema.ts';
import { TEMPLATE } from './fixtures/bannerTemplate.ts';

// Isolate STDQ_DATA_DIR per test file before importing stationBridge / mediaStore
const previousCwd = process.cwd();
const tempRoot = mkdtempSync(join(tmpdir(), 'stdq-om16b1-test-'));
const dataDir = join(tempRoot, '.stdq-runtime');
process.env.STDQ_DATA_DIR = dataDir;
process.chdir(tempRoot);

const { stationBridge, resetStationCache } = await import('../server/stationBridge.ts');
const { resetLibraryCache } = await import('../server/libraryStore.ts');
const { PersistenceError } = await import('../server/atomicStorage.ts');
const {
  assertAssetDeletable,
  canonicalMediaRefKey,
  countOtherCatalogEntriesWithUrl,
  executeSafeMediaDelete,
  extractGraphicMediaUrls,
  extractLocalMediaFilename,
  findAssetReferences,
  recoverPendingMediaDeletes,
  resolveComparableAssetTargetKey,
  resolveLocalMediaReference,
} = await import('../server/mediaStore.ts');
process.chdir(previousCwd);

const plugin = stationBridge();
let handler: (req: any, res: any, next: () => void) => void = () => {};
(plugin.configureServer as Function)({ middlewares: { use(fn: typeof handler) { handler = fn; } } });
const server = createServer((req, res) => handler(req, res, () => { res.statusCode = 404; res.end(); }));
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
const addr = server.address();
const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;

const BASE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRgAAAABJRU5ErkJggg==',
  'base64',
);

const VALID_LIB_SETTINGS = {
  startTab: 'episodes' as const,
  assetView: 'grid' as const,
  confirmDeletion: true,
  backupBeforeSwitch: true,
};

function makeBranding(assetUrl: string) {
  return {
    assetUrl,
    visible: true,
    width: 48,
    x: 0,
    y: 0,
    opacity: 1,
    rotation: 0,
  };
}

function makeGlyph(assetUrl: string) {
  return {
    mode: 'image' as const,
    assetUrl,
    size: 40,
    opacity: 1,
    radius: 0,
  };
}

function taggedPng(tag: string): Buffer {
  return Buffer.concat([BASE_PNG, Buffer.from(`OM16B1:${tag}`)]);
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeEpisode(id: string, overrides: Partial<EpisodeData> = {}): EpisodeData {
  return {
    id,
    number: 1,
    season: 1,
    title: `Episodio ${id}`,
    subtitle: 'Subtítulo',
    date: '2026-12-30',
    description: '',
    hosts: [],
    tags: [],
    phrases: [],
    questions: [],
    scriptures: [],
    quotes: [],
    tickerNews: [],
    rundown: [],
    assetIds: [],
    ...overrides,
  };
}

async function uploadTestPng(tag: string): Promise<{ asset: MediaAsset; bytes: Buffer; hash: string; filename: string }> {
  const bytes = taggedPng(tag);
  const res = await fetch(`${base}/api/station/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-File-Name': `${tag}.png` },
    body: new Uint8Array(bytes),
  });
  assert.equal(res.status, 201);
  const body = await res.json();
  const asset = body.asset as MediaAsset;
  const filename = asset.url.split('/').pop()!;
  return { asset, bytes, hash: sha256(bytes), filename };
}

test.after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(tempRoot, { recursive: true, force: true });
});

// =============================================================================
// 1. UNIT TESTS: Structured reference scanning & exact URL/ID identity (H02.1)
// =============================================================================

test('extractLocalMediaFilename valida formato UUID y rechaza traversal, query y rutas de sistema', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';
  assert.equal(extractLocalMediaFilename(`/api/station/media/${uuid}.png`), `${uuid}.png`);
  assert.equal(extractLocalMediaFilename('/assets/stdq-logo-oficial.png'), null);
  assert.equal(extractLocalMediaFilename('https://example.com/media.png'), null);
  assert.equal(extractLocalMediaFilename(`/api/station/media/../${uuid}.png`), null);
  assert.equal(extractLocalMediaFilename(`/api/station/media/${uuid}.png?v=1`), null);
  assert.equal(extractLocalMediaFilename(`/api/station/media/${uuid}.exe`), null);
});

test('findAssetReferences detecta las 7 categorías por modelo real e ignora señuelos en texto libre y subcadenas', () => {
  const mkAsset = (n: number): MediaAsset => ({
    id: `asset-${n}`,
    name: `Recurso ${n}`,
    type: 'image',
    url: `/api/station/media/00000000-0000-4000-8000-00000000000${n}.png`,
    sizeBytes: 128,
    uploadedAt: '2026-12-30T00:00:00.000Z',
    tags: [],
  });
  const aPub = mkAsset(1);
  const aDraftStd = mkAsset(2);
  const aDraftCust = mkAsset(3);
  const aPinned = mkAsset(4);
  const aPreset = mkAsset(5);
  const aEpActive = mkAsset(6);
  const aEpArch = mkAsset(7);
  const aFree = mkAsset(8);
  const aLegacyLogo = mkAsset(9);

  const station = {
    episode: makeEpisode('ep-active', {
      title: `No debe coincidir con ${aFree.url} ni ${aFree.id}`,
      assetIds: [aEpActive.id],
    }),
    components: {
      lowerThird: {
        ...TEMPLATE,
        content: { headline: aFree.url, subtitle: `${aFree.url} extra` },
        branding: makeBranding(aPub.url),
      },
      quote: {
        ...TEMPLATE,
        customLogoUrl: aLegacyLogo.url,
      },
    },
    customComponents: {},
    draftComponents: {
      section: {
        ...TEMPLATE,
        glyph: makeGlyph(aDraftStd.url),
      },
    },
    draftCustomComponents: {
      'gfx-11112222333344445555666677778888': {
        ...TEMPLATE,
        layers: [{ id: 'l1', kind: 'image', name: 'img', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 1, assetUrl: aDraftCust.url }],
      },
    },
    publicationHistory: {
      lowerThird: {
        slotId: 'lowerThird',
        revisions: [{
          version: 1,
          createdAt: '2026-12-30T00:00:00.000Z',
          label: 'Fijada',
          pinned: true,
          config: { ...TEMPLATE, branding: makeBranding(aPinned.url) },
        }],
      },
    },
  } as unknown as StationDocument;

  const library: LibraryCatalog = {
    version: 1,
    assets: [aPub, aDraftStd, aDraftCust, aPinned, aPreset, aEpActive, aEpArch, aFree, aLegacyLogo],
    episodes: [
      makeEpisode('ep-active', { assetIds: [aEpActive.id] }),
      makeEpisode('ep-archived', { assetIds: [aEpArch.id] }),
    ],
    settings: VALID_LIB_SETTINGS,
  };

  const studioPresets: StudioPreset[] = [{
    id: 'preset-test-1',
    name: 'Composición test',
    kind: 'composition',
    sourceType: 'banner',
    createdAt: '2026-12-30T00:00:00.000Z',
    composition: {
      content: TEMPLATE.content,
      font: TEMPLATE.font,
      geometry: TEMPLATE.geometry,
      animation: TEMPLATE.animation,
      branding: makeBranding(aPreset.url),
    },
  }];

  const ctx = { station, library, studioPresets };

  assert.equal(findAssetReferences(aPub, ctx).some(u => u.category === 'published'), true);
  assert.equal(findAssetReferences(aLegacyLogo, ctx).some(u => u.category === 'published' && u.field === 'customLogoUrl'), true);
  assert.equal(findAssetReferences(aDraftStd, ctx).some(u => u.category === 'draft_standard'), true);
  assert.equal(findAssetReferences(aDraftCust, ctx).some(u => u.category === 'draft_custom'), true);
  assert.equal(findAssetReferences(aPinned, ctx).some(u => u.category === 'pinned_history'), true);
  assert.equal(findAssetReferences(aPreset, ctx).some(u => u.category === 'studio_preset'), true);
  assert.equal(findAssetReferences(aEpActive, ctx).some(u => u.category === 'episode_active'), true);
  assert.equal(findAssetReferences(aEpArch, ctx).some(u => u.category === 'episode_archived'), true);
  assert.deepEqual(findAssetReferences(aFree, ctx), []);

  // Verify exact error codes preserved by assertAssetDeletable
  assert.throws(
    () => assertAssetDeletable(aPub, ctx),
    (err: unknown) => err instanceof PersistenceError && err.httpStatus === 409 && err.code === 'MEDIA_IN_USE_PUBLISHED',
  );
  assert.throws(
    () => assertAssetDeletable(aDraftStd, ctx),
    (err: unknown) => err instanceof PersistenceError && err.httpStatus === 409 && err.code === 'MEDIA_IN_USE',
  );
  assert.doesNotThrow(() => assertAssetDeletable(aFree, ctx));
  assert.equal(extractGraphicMediaUrls({ content: { headline: aFree.url, quote: aPub.url } }).length, 0);
});

// =============================================================================
// 2. UNIT TESTS: Two-phase delete rollback, crash recovery & idempotency (H02.2)
// =============================================================================

test('executeSafeMediaDelete revierte archivo y journal cuando falla la persistencia del catálogo', async () => {
  const isoDir = mkdtempSync(join(tmpdir(), 'stdq-tx-rollback-'));
  try {
    const mediaDir = join(isoDir, 'media');
    mkdirSync(mediaDir, { recursive: true });
    const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const filename = `${uuid}.png`;
    const filePath = join(mediaDir, filename);
    const bytes = taggedPng('rollback-unit');
    writeFileSync(filePath, bytes);
    const asset: MediaAsset = {
      id: uuid,
      name: 'Rollback test',
      type: 'image',
      url: `/api/station/media/${filename}`,
      sizeBytes: bytes.length,
      uploadedAt: '2026-12-30T00:00:00.000Z',
      tags: [],
    };
    const library: LibraryCatalog = {
      version: 1,
      assets: [asset],
      episodes: [],
      settings: VALID_LIB_SETTINGS,
    };

    let stagedObservedBeforeCommit = false;
    await assert.rejects(
      () => executeSafeMediaDelete({
        dataDir: isoDir,
        asset,
        station: null,
        library,
        studioPresets: [],
        hooks: {
          beforeCatalogCommit: (tx) => {
            stagedObservedBeforeCommit = existsSync(join(mediaDir, tx.stagedFilename)) && !existsSync(filePath);
          },
        },
        commitCatalogDelete: () => {
          throw new PersistenceError('PERMISSION_DENIED', 'Simulación de error de catálogo', 503);
        },
      }),
      (err: unknown) => err instanceof PersistenceError && err.httpStatus === 503 && err.code === 'PERMISSION_DENIED',
    );

    assert.equal(stagedObservedBeforeCommit, true, 'El archivo debió estar en staging antes del commit');
    assert.equal(existsSync(filePath), true, 'Rollback inmediato debe restaurar el archivo original');
    assert.equal(sha256(readFileSync(filePath)), sha256(bytes), 'SHA-256 debe permanecer íntegro');
    assert.deepEqual(readdirSync(mediaDir).filter(f => f.startsWith('.media-delete-')), []);
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
});

test('recoverPendingMediaDeletes recupera interrupciones PRE-COMMIT y POST-COMMIT de forma idempotente sin tocar temporales ajenos', () => {
  const isoDir = mkdtempSync(join(tmpdir(), 'stdq-tx-recover-'));
  try {
    const mediaDir = join(isoDir, 'media');
    mkdirSync(mediaDir, { recursive: true });

    const preId = '11111111-1111-4111-8111-111111111111';
    const preFile = `${preId}.png`;
    const preBytes = taggedPng('pre-commit-unit');
    const preStaged = `.media-delete-staged-pre1-${preFile}`;
    writeFileSync(join(mediaDir, preStaged), preBytes);
    writeFileSync(join(mediaDir, '.media-delete-tx-pre1.json'), JSON.stringify({
      version: 1,
      opId: 'pre1',
      assetId: preId,
      url: `/api/station/media/${preFile}`,
      filename: preFile,
      stagedFilename: preStaged,
      createdAt: '2026-12-30T00:00:00.000Z',
    }));

    const postId = '22222222-2222-4222-8222-222222222222';
    const postFile = `${postId}.png`;
    const postBytes = taggedPng('post-commit-unit');
    const postStaged = `.media-delete-staged-post1-${postFile}`;
    writeFileSync(join(mediaDir, postStaged), postBytes);
    writeFileSync(join(mediaDir, '.media-delete-tx-post1.json'), JSON.stringify({
      version: 1,
      opId: 'post1',
      assetId: postId,
      url: `/api/station/media/${postFile}`,
      filename: postFile,
      stagedFilename: postStaged,
      createdAt: '2026-12-30T00:00:00.000Z',
    }));

    // Unrelated B.2 upload partial MUST NOT be touched by B.1 recovery
    const unrelatedPartial = join(mediaDir, '.9999.partial-1234-5678');
    writeFileSync(unrelatedPartial, Buffer.from('partial-upload'));

    // Authoritative library.json STILL has preId (pre-commit) and NO LONGER has postId (post-commit)
    const library: LibraryCatalog = {
      version: 1,
      assets: [{
        id: preId,
        name: 'Pre',
        type: 'image',
        url: `/api/station/media/${preFile}`,
        sizeBytes: preBytes.length,
        uploadedAt: '2026-12-30T00:00:00.000Z',
        tags: [],
      }],
      episodes: [],
      settings: VALID_LIB_SETTINGS,
    };
    writeFileSync(join(isoDir, 'library.json'), JSON.stringify(library));

    // Recovery run #1
    const r1 = recoverPendingMediaDeletes(isoDir);
    assert.equal(r1.recoveredCount, 2);
    assert.deepEqual(r1.rolledBack, ['pre1']);
    assert.deepEqual(r1.rolledForward, ['post1']);
    assert.equal(r1.errors.length, 0);
    assert.equal(existsSync(join(mediaDir, preFile)), true);
    assert.equal(sha256(readFileSync(join(mediaDir, preFile))), sha256(preBytes));
    assert.equal(existsSync(join(mediaDir, postFile)), false);
    assert.equal(existsSync(join(mediaDir, postStaged)), false);
    assert.equal(existsSync(unrelatedPartial), true, 'Temporales de carga .partial-* quedan fuera de B.1');
    assert.deepEqual(readdirSync(mediaDir).filter(f => f.startsWith('.media-delete-')), []);

    // Recovery run #2 (idempotency check)
    const r2 = recoverPendingMediaDeletes(isoDir);
    assert.equal(r2.recoveredCount, 0);
    assert.equal(r2.errors.length, 0);
    assert.equal(existsSync(join(mediaDir, preFile)), true);
    assert.equal(sha256(readFileSync(join(mediaDir, preFile))), sha256(preBytes));
    assert.equal(existsSync(join(mediaDir, postFile)), false);
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
});

test('archivo físico compartido por dos entradas del catálogo se conserva hasta eliminar la última entrada libre', async () => {
  const isoDir = mkdtempSync(join(tmpdir(), 'stdq-tx-shared-'));
  try {
    const mediaDir = join(isoDir, 'media');
    mkdirSync(mediaDir, { recursive: true });
    const uuid = '33333333-3333-4333-8333-333333333333';
    const filename = `${uuid}.png`;
    const filePath = join(mediaDir, filename);
    const bytes = taggedPng('shared-file');
    writeFileSync(filePath, bytes);
    const url = `/api/station/media/${filename}`;
    const entry1: MediaAsset = { id: 'entry-1', name: 'E1', type: 'image', url, sizeBytes: bytes.length, uploadedAt: '2026-12-30T00:00:00.000Z', tags: [] };
    const entry2: MediaAsset = { id: 'entry-2', name: 'E2', type: 'image', url, sizeBytes: bytes.length, uploadedAt: '2026-12-30T00:00:00.000Z', tags: [] };
    let currentLib: LibraryCatalog = {
      version: 1,
      assets: [entry1, entry2],
      episodes: [makeEpisode('ep-shared', { assetIds: ['entry-2'] })],
      settings: VALID_LIB_SETTINGS,
    };

    assert.equal(countOtherCatalogEntriesWithUrl(currentLib, 'entry-1', url), 1);

    // Deleting unreferenced entry-1 removes ONLY entry-1 and preserves physical file
    currentLib = await executeSafeMediaDelete({
      dataDir: isoDir,
      asset: entry1,
      station: null,
      library: currentLib,
      studioPresets: [],
      commitCatalogDelete: (id) => ({ ...currentLib, assets: currentLib.assets.filter(a => a.id !== id) }),
    });
    assert.equal(existsSync(filePath), true);
    assert.equal(sha256(readFileSync(filePath)), sha256(bytes));
    assert.equal(currentLib.assets.some(a => a.id === 'entry-1'), false);
    assert.equal(currentLib.assets.some(a => a.id === 'entry-2'), true);

    // Deleting entry-2 while linked to episode MUST fail with 409
    await assert.rejects(
      () => executeSafeMediaDelete({
        dataDir: isoDir,
        asset: entry2,
        station: null,
        library: currentLib,
        studioPresets: [],
        commitCatalogDelete: () => currentLib,
      }),
      (err: unknown) => err instanceof PersistenceError && err.httpStatus === 409,
    );

    // After unlinking entry-2 from episode, deleting last entry unlinks physical file too
    currentLib = { ...currentLib, episodes: [makeEpisode('ep-shared', { assetIds: [] })] };
    currentLib = await executeSafeMediaDelete({
      dataDir: isoDir,
      asset: entry2,
      station: null,
      library: currentLib,
      studioPresets: [],
      commitCatalogDelete: (id) => ({ ...currentLib, assets: currentLib.assets.filter(a => a.id !== id) }),
    });
    assert.equal(existsSync(filePath), false);
    assert.equal(currentLib.assets.length, 0);
  } finally {
    rmSync(isoDir, { recursive: true, force: true });
  }
});

// =============================================================================
// 3. HTTP INTEGRATION TESTS against live stationBridge
// =============================================================================

test('HTTP integración H02.1: media-delete y library asset.delete protegen las 7 categorías, permiten borrar libre y preservan contratos', async () => {
  const pub = await uploadTestPng('http-pub');
  const draftStd = await uploadTestPng('http-draft-std');
  const draftCust = await uploadTestPng('http-draft-cust');
  const pinned = await uploadTestPng('http-pinned');
  const presetMedia = await uploadTestPng('http-preset');
  const epActiveMedia = await uploadTestPng('http-ep-active');
  const epArchivedMedia = await uploadTestPng('http-ep-archived');
  const freeMedia = await uploadTestPng('http-free');

  const epActive = makeEpisode('ep-http-active', { assetIds: [epActiveMedia.asset.id] });
  const epArchived = makeEpisode('ep-http-archived', { assetIds: [epArchivedMedia.asset.id] });
  const customId = 'gfx-11112222333344445555666677778888';

  // Confirm OBS visibility first so operational publication guard allows publishing
  const visRes = await fetch(`${base}/api/station/obs-visibility`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      clientSessionId: 'test-session-om16b1',
      clientSessionStartedAt: Date.now(),
      connectionGeneration: 1,
      sequence: 1,
      reason: 'test_seed',
      programScene: 'ESCENA_TEST',
      verifiedSourceCount: 1,
      reconciled: true,
    }),
  });
  assert.equal(visRes.status, 200);

  // Seed initial station with baseline published banner (no media) and draft with pinned media
  const basePatch = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      episode: epActive,
      components: {
        banner: { ...TEMPLATE },
      },
      draftComponents: {
        banner: { ...TEMPLATE, branding: makeBranding(pinned.asset.url) },
        section: { ...TEMPLATE, id: 'section', type: 'section', glyph: makeGlyph(draftStd.asset.url) },
      },
      draftCustomComponents: {
        [customId]: {
          ...TEMPLATE,
          id: customId,
          instanceId: customId,
          name: 'Custom HTTP',
          visibleInOBS: false,
          layers: [{ id: 'l-c', kind: 'image', name: 'C', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 1, assetUrl: draftCust.asset.url }],
        },
      },
    }),
  });
  assert.equal(basePatch.status, 200);

  // Save snapshot v1 (pinned.asset.url) and pin it, then update draft & publish pub.asset.url
  const saveV1 = await fetch(`${base}/api/station/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'save', id: 'banner', label: 'Versión fijada' }),
  });
  assert.equal(saveV1.status, 200);
  const v1 = (await saveV1.json()).history.revisions[0].version;
  const pinV1 = await fetch(`${base}/api/station/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'pin', id: 'banner', version: v1 }),
  });
  assert.equal(pinV1.status, 200);

  const patchV2 = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftComponents: {
        banner: {
          ...TEMPLATE,
          content: { phrase: `Texto libre con señuelo ${freeMedia.asset.url}` },
          branding: makeBranding(pub.asset.url),
        },
        section: { ...TEMPLATE, id: 'section', type: 'section', glyph: makeGlyph(draftStd.asset.url) },
      },
    }),
  });
  assert.equal(patchV2.status, 200);
  const pubV2 = await fetch(`${base}/api/station/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
  });
  assert.equal(pubV2.status, 200);

  // Save reusable studio preset + episodes in library
  const presetRes = await fetch(`${base}/api/station/studio-presets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'save',
      preset: {
        id: 'preset-http-1',
        name: 'Preset HTTP',
        kind: 'composition',
        sourceType: 'banner',
        createdAt: '2026-12-30T00:00:00.000Z',
        composition: {
          content: TEMPLATE.content,
          font: TEMPLATE.font,
          geometry: TEMPLATE.geometry,
          animation: TEMPLATE.animation,
          branding: makeBranding(presetMedia.asset.url),
        },
      },
    }),
  });
  assert.equal(presetRes.status, 200);

  for (const ep of [epActive, epArchived]) {
    const r = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: ep }),
    });
    assert.equal(r.status, 200);
  }

  // All 7 protected categories MUST return 409 on BOTH /media-delete AND /library (asset.delete)
  const protectedAssets = [
    { item: pub, expectedCode: 'MEDIA_IN_USE_PUBLISHED' },
    { item: draftStd, expectedCode: 'MEDIA_IN_USE' },
    { item: draftCust, expectedCode: 'MEDIA_IN_USE' },
    { item: pinned, expectedCode: 'MEDIA_IN_USE' },
    { item: presetMedia, expectedCode: 'MEDIA_IN_USE' },
    { item: epActiveMedia, expectedCode: 'MEDIA_IN_USE' },
    { item: epArchivedMedia, expectedCode: 'MEDIA_IN_USE' },
  ];

  for (const { item, expectedCode } of protectedAssets) {
    const delMedia = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: item.asset.id }),
    });
    assert.equal(delMedia.status, 409, `media-delete debió devolver 409 para ${item.asset.name}`);
    const delBody = await delMedia.json();
    assert.equal(delBody.code, expectedCode);

    const delLib = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: item.asset.id }),
    });
    assert.equal(delLib.status, 409, `library asset.delete no debe eludir protección para ${item.asset.name}`);

    const getRes = await fetch(`${base}${item.asset.url}`);
    assert.equal(getRes.status, 200);
    assert.equal(sha256(Buffer.from(await getRes.arrayBuffer())), item.hash);
  }

  // Free resource (even with decoy URL in phrase) MUST delete cleanly (200 -> 404)
  const delFree = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: freeMedia.asset.id }),
  });
  assert.equal(delFree.status, 200);
  const getFreeAfter = await fetch(`${base}${freeMedia.asset.url}`);
  assert.equal(getFreeAfter.status, 404);

  // asset.save metadata edit & library.replace preserve physical files on disk
  const renameRes = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.save', asset: { ...pub.asset, name: 'Renombrado válido', tags: ['vivo'] } }),
  });
  assert.equal(renameRes.status, 200);
  assert.equal((await fetch(`${base}${pub.asset.url}`)).status, 200);

  // Episode links preserved in library
  const libNow = (await (await fetch(`${base}/api/station/library`)).json()).library as LibraryCatalog;
  assert.equal(libNow.episodes.find(e => e.id === epActive.id)?.assetIds?.includes(epActiveMedia.asset.id), true);
  assert.equal(libNow.episodes.find(e => e.id === epArchived.id)?.assetIds?.includes(epArchivedMedia.asset.id), true);
});

test('HTTP integración H02.2: escritura tardía tras baja devuelve 409 y escritura no relacionada no se bloquea', async () => {
  const victimDraft = await uploadTestPng('late-draft-victim');
  const victimEp = await uploadTestPng('late-ep-victim');
  const victimPreset = await uploadTestPng('late-preset-victim');

  // Delete all three free resources first
  for (const v of [victimDraft, victimEp, victimPreset]) {
    const d = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: v.asset.id }),
    });
    assert.equal(d.status, 200);
  }

  // Late draft PATCH introducing deleted URL -> 409 MEDIA_REFERENCE_NOT_FOUND
  const lateDraft = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftComponents: {
        quote: {
          ...TEMPLATE,
          layers: [{ id: 'l-dead', kind: 'image', name: 'Dead', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 2, assetUrl: victimDraft.asset.url }],
        },
      },
    }),
  });
  assert.equal(lateDraft.status, 409);
  assert.equal((await lateDraft.json()).code, 'MEDIA_REFERENCE_NOT_FOUND');

  // Late episode.save introducing deleted assetId -> 409 MEDIA_REFERENCE_NOT_FOUND
  const lateEpLib = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'episode.save', episode: makeEpisode('ep-late-lib', { assetIds: [victimEp.asset.id] }) }),
  });
  assert.equal(lateEpLib.status, 409);
  assert.equal((await lateEpLib.json()).code, 'MEDIA_REFERENCE_NOT_FOUND');

  // Late station PATCH episode introducing deleted assetId -> 409 MEDIA_REFERENCE_NOT_FOUND
  const lateEpStation = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ episode: makeEpisode('ep-late-station', { assetIds: [victimEp.asset.id] }) }),
  });
  assert.equal(lateEpStation.status, 409);
  assert.equal((await lateEpStation.json()).code, 'MEDIA_REFERENCE_NOT_FOUND');

  // Late preset save introducing deleted URL -> 409 MEDIA_REFERENCE_NOT_FOUND
  const latePreset = await fetch(`${base}/api/station/studio-presets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'save',
      preset: {
        id: 'preset-late-dead',
        name: 'Preset muerto',
        kind: 'composition',
        sourceType: 'banner',
        createdAt: '2026-12-30T00:00:00.000Z',
        composition: {
          content: TEMPLATE.content,
          font: TEMPLATE.font,
          geometry: TEMPLATE.geometry,
          animation: TEMPLATE.animation,
          branding: makeBranding(victimPreset.asset.url),
        },
      },
    }),
  });
  assert.equal(latePreset.status, 409);
  assert.equal((await latePreset.json()).code, 'MEDIA_REFERENCE_NOT_FOUND');

  // Unrelated write (countdown) MUST succeed (200) — non-interference control
  const unrelated = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ countdown: { isRunning: false, remainingSeconds: 99, durationSeconds: 120 } }),
  });
  assert.equal(unrelated.status, 200);
});

test('HTTP integración H02.1/H02.2: fallo de catálogo (503) conserva archivo físico íntegro y estado corrupto bloquea baja (409 fail-closed)', async () => {
  const target = await uploadTestPng('http-cat-503');
  const filePath = join(dataDir, 'media', target.filename);

  // Inject real EACCES on dataDir (library.json atomic rename fails, media/ remains writable)
  chmodSync(dataDir, 0o500);
  let res503: Response;
  try {
    res503 = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: target.asset.id }),
    });
  } finally {
    chmodSync(dataDir, 0o700);
  }
  assert.equal(res503.status, 503);
  assert.equal((await res503.json()).code, 'PERMISSION_DENIED');
  assert.equal(existsSync(filePath), true, 'El archivo original debe conservarse tras 503');
  assert.equal(sha256(readFileSync(filePath)), target.hash);
  const getAfter503 = await fetch(`${base}${target.asset.url}`);
  assert.equal(getAfter503.status, 200);

  // Fail-closed check when studio-presets.json is corrupt
  const presetsPath = join(dataDir, 'studio-presets.json');
  const presetsBackup = existsSync(presetsPath) ? readFileSync(presetsPath) : null;
  writeFileSync(presetsPath, '{corrupt-json');
  try {
    const blockedMediaDel = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: target.asset.id }),
    });
    assert.equal(blockedMediaDel.status, 409);
    assert.equal((await blockedMediaDel.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    const blockedLibDel = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: target.asset.id }),
    });
    assert.equal(blockedLibDel.status, 409);
    assert.equal((await blockedLibDel.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');
    assert.equal(existsSync(filePath), true);
  } finally {
    if (presetsBackup) writeFileSync(presetsPath, presetsBackup);
    else rmSync(presetsPath, { force: true });
    resetStationCache();
    resetLibraryCache();
  }

  // Clean retry succeeds once healthy
  const retryDel = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: target.asset.id }),
  });
  assert.equal(retryDel.status, 200);
  assert.equal(existsSync(filePath), false);
});

test('HTTP integración H02.2: carrera concurrente PATCH vs media-delete resuelve en exactamente un resultado coherente', async () => {
  const racer = await uploadTestPng('http-race');
  const [patchRes, delRes] = await Promise.all([
    fetch(`${base}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftComponents: {
          chapter: {
            ...TEMPLATE,
            layers: [{ id: 'l-racer', kind: 'image', name: 'Racer', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 3, assetUrl: racer.asset.url }],
          },
        },
      }),
    }),
    fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: racer.asset.id }),
    }),
  ]);

  const st = (await (await fetch(`${base}/api/station/state`)).json()).state;
  const hasRef = Boolean(st?.draftComponents?.chapter?.layers?.some((l: any) => l.assetUrl === racer.asset.url));
  const getRes = await fetch(`${base}${racer.asset.url}`);

  const refWon = patchRes.status === 200 && delRes.status === 409 && hasRef && getRes.status === 200;
  const delWon = delRes.status === 200 && patchRes.status === 409 && !hasRef && getRes.status === 404;
  assert.equal(refWon || delWon, true, `Carrera incoherente: patch=${patchRes.status} del=${delRes.status} hasRef=${hasRef} get=${getRes.status}`);
});

// =============================================================================
// 4. OM-16B.1-R1 REGRESSION TESTS (R1.1, R1.2, R1.3, R1.4)
// =============================================================================

test('R1.1 unitario: resolveLocalMediaReference soporta ?v=2/#frag manteniendo estricto extractLocalMediaFilename y rechazando dominios externos o rutas parecidas', () => {
  const uuid = '11111111-2222-4333-8444-555555555555';
  const baseUrl = `/api/station/media/${uuid}.png`;

  // extractLocalMediaFilename MUST stay strict (no query/fragment)
  assert.equal(extractLocalMediaFilename(baseUrl), `${uuid}.png`);
  assert.equal(extractLocalMediaFilename(`${baseUrl}?v=2`), null);
  assert.equal(extractLocalMediaFilename(`${baseUrl}#top`), null);

  // resolveLocalMediaReference resolves same local route with query/fragment
  assert.deepEqual(resolveLocalMediaReference(baseUrl), { canonicalUrl: baseUrl, filename: `${uuid}.png` });
  assert.deepEqual(resolveLocalMediaReference(`${baseUrl}?v=2`), { canonicalUrl: baseUrl, filename: `${uuid}.png` });
  assert.deepEqual(resolveLocalMediaReference(`${baseUrl}#hero`), { canonicalUrl: baseUrl, filename: `${uuid}.png` });
  assert.deepEqual(resolveLocalMediaReference(`${baseUrl}?v=2&cache=1#frag`), { canonicalUrl: baseUrl, filename: `${uuid}.png` });

  // External domains, similar prefixes, traversal, percent-encoding, and system assets MUST NOT match
  assert.equal(resolveLocalMediaReference(`https://evil.example${baseUrl}`), null);
  assert.equal(resolveLocalMediaReference(`http://localhost:3000${baseUrl}`), null);
  assert.equal(resolveLocalMediaReference(`//evil.example${baseUrl}`), null);
  assert.equal(resolveLocalMediaReference(`/api/station/media-other/${uuid}.png`), null);
  assert.equal(resolveLocalMediaReference(`/api/station/media/../${uuid}.png`), null);
  assert.equal(resolveLocalMediaReference(`/api/station/media/${uuid}.png.bak`), null);
  assert.equal(resolveLocalMediaReference('/assets/stdq-logo-oficial.png?v=2'), null);

  // canonicalMediaRefKey normalizes local query/fragment variants without touching external domains
  assert.equal(canonicalMediaRefKey(`${baseUrl}?v=2`), baseUrl);
  assert.equal(canonicalMediaRefKey(`https://evil.example${baseUrl}`), `https://evil.example${baseUrl}`);
});

test('R1.1 HTTP integración: medio local publicado con ?v=2 protegido con 409 en ambas rutas y escritura tardía con variante rechazada con 409', async () => {
  const pubQ1 = await uploadTestPng('r11-http-pub-v2');
  const pubQ2 = await uploadTestPng('r11-http-lib-v2');
  const lateQ = await uploadTestPng('r11-http-late-v2');

  const queryUrl1 = `${pubQ1.asset.url}?v=2`;
  const queryUrl2 = `${pubQ2.asset.url}?v=2#hero`;

  const patchRes = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftComponents: {
        banner: {
          ...TEMPLATE,
          layers: [
            { id: 'l-q1', kind: 'image', name: 'Q1', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 2, assetUrl: queryUrl1 },
            { id: 'l-q2', kind: 'image', name: 'Q2', x: 10, y: 10, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 3, assetUrl: queryUrl2 },
          ],
        },
      },
    }),
  });
  assert.equal(patchRes.status, 200);

  const visRes = await fetch(`${base}/api/station/obs-visibility`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      visibilityState: 'OBS_VISIBILITY_CONFIRMED',
      obsConnected: true,
      clientSessionId: 'test-session-om16b1-r11',
      clientSessionStartedAt: Date.now() + 1000,
      connectionGeneration: 1,
      sequence: 1,
      reason: 'test_r11',
      programScene: 'ESCENA_TEST',
      verifiedSourceCount: 1,
      reconciled: true,
    }),
  });
  assert.equal(visRes.status, 200);

  const curSt = (await (await fetch(`${base}/api/station/state`)).json()).state;
  const confirmCompRes = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ components: curSt.components }),
  });
  assert.equal(confirmCompRes.status, 200);

  const pubRes = await fetch(`${base}/api/station/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
  });
  assert.equal(pubRes.status, 200);

  // Confirm GET with query parameter serves 200 + exact SHA-256
  const getQ1 = await fetch(`${base}${queryUrl1}`);
  assert.equal(getQ1.status, 200);
  assert.equal(sha256(Buffer.from(await getQ1.arrayBuffer())), pubQ1.hash);

  // Independent delete checks: media-delete on pubQ1, library asset.delete on pubQ2
  const delMedia = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: pubQ1.asset.id }),
  });
  assert.equal(delMedia.status, 409);
  assert.equal((await delMedia.json()).code, 'MEDIA_IN_USE_PUBLISHED');

  const delLib = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.delete', id: pubQ2.asset.id }),
  });
  assert.equal(delLib.status, 409);
  assert.equal((await delLib.json()).code, 'MEDIA_IN_USE_PUBLISHED');

  // Late write introducing ?v=9#frag for a deleted local resource MUST return 409
  const delLate = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: lateQ.asset.id }),
  });
  assert.equal(delLate.status, 200);

  const latePatch = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftComponents: {
        quote: {
          ...TEMPLATE,
          id: 'quote',
          type: 'quote',
          layers: [{ id: 'l-late-q', kind: 'image', name: 'LateQ', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 2, assetUrl: `${lateQ.asset.url}?v=9#frag` }],
        },
      },
    }),
  });
  assert.equal(latePatch.status, 409);
  assert.equal((await latePatch.json()).code, 'MEDIA_REFERENCE_NOT_FOUND');
});

test('R1.2 HTTP integración: con motor vivo y caché poblada, truncar library.json o station.json por separado devuelve 409 MEDIA_DELETE_STATE_UNKNOWN sin sobrescribir ni borrar archivo', async () => {
  const freeTarget = await uploadTestPng('r12-hot-trunc');
  const filePath = join(dataDir, 'media', freeTarget.filename);
  const libPath = join(dataDir, 'library.json');
  const stationPath = join(dataDir, 'station.json');

  // Ensure both files exist on disk AND both in-memory caches are warm
  assert.equal((await fetch(`${base}/api/station/state`)).status, 200);
  assert.equal((await fetch(`${base}/api/station/library`)).status, 200);
  const libBackup = readFileSync(libPath);
  const stationBackup = readFileSync(stationPath);

  // 1) Truncate library.json ONLY (without resetting cache!)
  const truncLib = '{"version":1,"assets":[';
  writeFileSync(libPath, truncLib, 'utf8');
  try {
    const rMedia = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: freeTarget.asset.id }),
    });
    assert.equal(rMedia.status, 409);
    assert.equal((await rMedia.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    const rLib = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: freeTarget.asset.id }),
    });
    assert.equal(rLib.status, 409);
    assert.equal((await rLib.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    assert.equal(existsSync(filePath), true);
    assert.equal(sha256(readFileSync(filePath)), freeTarget.hash);
    assert.equal(readFileSync(libPath, 'utf8'), truncLib, 'library.json truncado no debe sobrescribirse');
  } finally {
    writeFileSync(libPath, libBackup);
  }

  // 2) Truncate station.json ONLY (without resetting cache!)
  const truncStation = '{"_persistence":';
  writeFileSync(stationPath, truncStation, 'utf8');
  try {
    const rMedia = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: freeTarget.asset.id }),
    });
    assert.equal(rMedia.status, 409);
    assert.equal((await rMedia.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    const rLib = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: freeTarget.asset.id }),
    });
    assert.equal(rLib.status, 409);
    assert.equal((await rLib.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    assert.equal(existsSync(filePath), true);
    assert.equal(sha256(readFileSync(filePath)), freeTarget.hash);
    assert.equal(readFileSync(stationPath, 'utf8'), truncStation, 'station.json truncado no debe alterarse');
  } finally {
    writeFileSync(stationPath, stationBackup);
  }

  // 3) Unexpected disappearance of already-persisted station.json also fails closed (409)
  rmSync(stationPath, { force: true });
  try {
    const rMissing = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: freeTarget.asset.id }),
    });
    assert.equal(rMissing.status, 409);
    assert.equal((await rMissing.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');
    assert.equal(existsSync(filePath), true);
  } finally {
    writeFileSync(stationPath, stationBackup);
  }

  // Once restored, deleting the genuinely free asset succeeds (200)
  const okDel = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: freeTarget.asset.id }),
  });
  assert.equal(okDel.status, 200);
  assert.equal(existsSync(filePath), false);
});

test('R1.3 HTTP integración: asset.save tardío tras baja devuelve 409 sin fantasma isMissing=true, preservando orden inverso, edición normal y alias existente', async () => {
  // Order 1: delete FIRST -> late asset.save with renamed metadata copy MUST return 409
  const victim = await uploadTestPng('r13-http-del-first');
  const metadataCopy = { ...victim.asset };
  const delRes = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: victim.asset.id }),
  });
  assert.equal(delRes.status, 200);

  const lateSave = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.save', asset: { ...metadataCopy, name: 'Fantasma tardío' } }),
  });
  assert.equal(lateSave.status, 409);
  assert.equal((await lateSave.json()).code, 'MEDIA_REFERENCE_NOT_FOUND');

  const libCheck = (await (await fetch(`${base}/api/station/library`)).json()).library as LibraryCatalog;
  assert.equal(libCheck.assets.some(a => a.id === victim.asset.id), false);

  // Order 2: rename via asset.save FIRST (200) -> media-delete AFTER (200)
  const renameFirst = await uploadTestPng('r13-http-rename-first');
  const saveOk = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.save', asset: { ...renameFirst.asset, name: 'Renombrado válido' } }),
  });
  assert.equal(saveOk.status, 200);
  const delAfter = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: renameFirst.asset.id }),
  });
  assert.equal(delAfter.status, 200);

  // Alias of an existing physical file via asset.save MUST still succeed (200)
  const existing = await uploadTestPng('r13-http-existing-alias');
  const aliasOk = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'asset.save',
      asset: { ...existing.asset, id: 'r13-http-alias-id', name: 'Alias existente' },
    }),
  });
  assert.equal(aliasOk.status, 200);
});

test('R1.4 unitario: contrato independiente OM16B1 rechaza attempts<3, aserción omitida, duplicada, fallo real, error técnico y 0 aserciones, y aprueba solo el conjunto íntegro', async () => {
  const statusModel: any = await import('../../tests-lab/om16a2/lib/statusModel.mjs');
  const { OM16B1_PHASE_CONTRACT, buildCaseRecord, makeAssertion, summarizeRunResults, HARNESS_STATUS, PRODUCT_RESULT, EXIT_CODES } = statusModel;

  const makeValidObs = () => ({
    allControlsPassed: true,
    controls: OM16B1_PHASE_CONTRACT.requiredObsControlIds.map((id: string) => ({ id, passed: true })),
  });

  const makeValidCases = (attempts = 3) => OM16B1_PHASE_CONTRACT.expectedCaseIds.map((caseId: string) => buildCaseRecord({
    caseId,
    title: caseId,
    testLevel: 'integration',
    scopeBoundary: 'test',
    precondition: 'pre',
    stimulus: 'stim',
    expected: 'exp',
    observed: 'obs',
    harnessStatus: HARNESS_STATUS.PASS,
    productResult: PRODUCT_RESULT.PROPERTY_VERIFIED,
    productStatusReason: 'ok',
    reproFrequency: `0/${attempts}`,
    attemptStats: { requestedAttempts: attempts, validAttempts: attempts, completedRuns: attempts },
    assertions: OM16B1_PHASE_CONTRACT.requiredCaseAssertions[caseId].map((id: string) => makeAssertion({
      id,
      description: id,
      expected: `${attempts}/${attempts}`,
      actual: `${attempts}/${attempts}`,
      status: 'PASS',
    })),
    evidence: { runs: Array.from({ length: attempts }, (_, idx) => ({ attempt: idx + 1 })) },
  }));

  const expectedTotal = OM16B1_PHASE_CONTRACT.requiredCaseAssertions['V-H02.1'].length
    + OM16B1_PHASE_CONTRACT.requiredCaseAssertions['V-H02.2'].length;

  // 1. Valid complete set (3 attempts, all unique assertions, 5/5 OBS controls) -> APPROVED & exit 0
  const okSummary = summarizeRunResults({ allCases: makeValidCases(3), obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(okSummary.phaseVerdicts.OM16B1.approved, true);
  assert.equal(okSummary.phaseVerdicts.OM16B1.status, 'APPROVED');
  assert.equal(okSummary.phaseVerdicts.OM16B1.mandatoryAssertionsPassed, expectedTotal);
  assert.equal(okSummary.phaseVerdicts.OM16B1.mandatoryAssertionsTotal, expectedTotal);
  assert.equal(okSummary.exitCode, EXIT_CODES.OK);

  // 2. Removing ONLY H02.1-PROTECT-PUBLISHED from in-memory copy -> INCOMPLETE_EVIDENCE (never 24/24 APPROVED!)
  const missingPublishedCases = makeValidCases(3);
  missingPublishedCases[0].assertions = missingPublishedCases[0].assertions.filter((a: any) => a.id !== 'H02.1-PROTECT-PUBLISHED');
  const missingSummary = summarizeRunResults({ allCases: missingPublishedCases, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(missingSummary.phaseVerdicts.OM16B1.approved, false);
  assert.equal(missingSummary.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(missingSummary.phaseVerdicts.OM16B1.mandatoryAssertionsTotal, expectedTotal);
  assert.equal(missingSummary.phaseVerdicts.OM16B1.mandatoryAssertionsPassed, expectedTotal - 1);
  assert.deepEqual(missingSummary.phaseVerdicts.OM16B1.missingAssertionIds, ['H02.1-PROTECT-PUBLISHED']);
  assert.equal(missingSummary.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 3. Attempts = 1 in strict mode -> INCOMPLETE_EVIDENCE & exit 3; in quick/diagnostic mode -> exit 0 technically, approved=false
  const att1Strict = summarizeRunResults({ allCases: makeValidCases(1), obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(att1Strict.phaseVerdicts.OM16B1.approved, false);
  assert.equal(att1Strict.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(att1Strict.phaseVerdicts.OM16B1.insufficientAttemptsCases.length, 2);
  assert.equal(att1Strict.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  const att1Quick = summarizeRunResults({ allCases: makeValidCases(1), obsControlsReport: makeValidObs(), strictMode: false });
  assert.equal(att1Quick.exitCode, EXIT_CODES.OK, 'Modo diagnóstico rápido termina técnicamente en 0');
  assert.equal(att1Quick.phaseVerdicts.OM16B1.approved, false, 'Pero jamás certifica OM-16B.1 con 1 intento');

  // 4. Incomplete attempt (requested 3, only 2 valid) -> INCOMPLETE_EVIDENCE & exit 3
  const partialAttemptCases = makeValidCases(3);
  partialAttemptCases[1].attemptStats = { requestedAttempts: 3, validAttempts: 2, completedRuns: 2 };
  const partialSummary = summarizeRunResults({ allCases: partialAttemptCases, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(partialSummary.phaseVerdicts.OM16B1.approved, false);
  assert.equal(partialSummary.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(partialSummary.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 5. Duplicate assertion ID -> INCOMPLETE_EVIDENCE & exit 3
  const dupCases = makeValidCases(3);
  dupCases[0].assertions.push({ ...dupCases[0].assertions[0] });
  const dupSummary = summarizeRunResults({ allCases: dupCases, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(dupSummary.phaseVerdicts.OM16B1.approved, false);
  assert.equal(dupSummary.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(dupSummary.phaseVerdicts.OM16B1.duplicateAssertionIds.length, 1);
  assert.equal(dupSummary.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 6. Real product violation (1 FAIL) -> PRODUCT_VIOLATION & exit 1
  const failCases = makeValidCases(3);
  failCases[0].assertions[1].status = 'FAIL';
  const failSummary = summarizeRunResults({ allCases: failCases, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(failSummary.phaseVerdicts.OM16B1.approved, false);
  assert.equal(failSummary.phaseVerdicts.OM16B1.status, 'PRODUCT_VIOLATION');
  assert.equal(failSummary.exitCode, EXIT_CODES.STRICT_PRODUCT_VIOLATION);

  // 7. Harness / technical error -> HARNESS_ERROR & exit 2
  const errCases = makeValidCases(3);
  errCases[1].harnessStatus = HARNESS_STATUS.FAIL;
  const errSummary = summarizeRunResults({ allCases: errCases, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(errSummary.phaseVerdicts.OM16B1.approved, false);
  assert.equal(errSummary.phaseVerdicts.OM16B1.status, 'HARNESS_ERROR');
  assert.equal(errSummary.exitCode, EXIT_CODES.HARNESS_OR_INFRA_ERROR);

  // 8. Missing OBS control -> INCOMPLETE_EVIDENCE & approved=false
  const obsMissing = makeValidObs();
  obsMissing.controls = obsMissing.controls.slice(0, 4);
  const obsMissingSummary = summarizeRunResults({ allCases: makeValidCases(3), obsControlsReport: obsMissing, strictMode: true });
  assert.equal(obsMissingSummary.phaseVerdicts.OM16B1.approved, false);
  assert.equal(obsMissingSummary.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');

  // 9. Zero mandatory checks in strict mode -> exit 3
  const emptyStrict = summarizeRunResults({ allCases: [], obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(emptyStrict.phaseVerdicts.OM16B1.approved, false);
  assert.equal(emptyStrict.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);
});

// =============================================================================
// 5. OM-16B.1-R2 REGRESSION TESTS (R2.1, R2.2, R2.3, R2.4)
// =============================================================================

test('R2.1 HTTP integración: divergencia válida station.json memoria vs disco protege ambas versiones (409) sin recargar al aire ni alterar disco, y conserva baja libre coherente', async () => {
  const imgA = await uploadTestPng('r21-http-published');
  const filePathA = join(dataDir, 'media', imgA.filename);
  const stationPath = join(dataDir, 'station.json');

  // Ensure station.json exists on disk WITHOUT imgA, then capture its valid bytes
  const preStateRes = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftComponents: {
        banner: { ...TEMPLATE, layers: [] },
      },
    }),
  });
  assert.equal(preStateRes.status, 200);
  const olderStationBytes = readFileSync(stationPath);

  // Attach imgA to banner draft and publish
  const linkRes = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draftComponents: {
        banner: {
          ...TEMPLATE,
          layers: [{ id: 'l-r21', kind: 'image', name: 'R21Pub', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 2, assetUrl: imgA.asset.url }],
        },
      },
    }),
  });
  assert.equal(linkRes.status, 200);

  const pubRes = await fetch(`${base}/api/station/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
  });
  assert.equal(pubRes.status, 200);
  const newerStationBytes = readFileSync(stationPath);

  // Verify active GET state and GET media 200 before inducing divergence
  const preActive = (await (await fetch(`${base}/api/station/state`)).json()).state;
  assert.equal(preActive.components.banner.layers[0].assetUrl, imgA.asset.url);
  assert.equal((await fetch(`${base}${imgA.asset.url}`)).status, 200);

  // Forward divergence: restore ONLY older valid station.json on disk while engine is live
  writeFileSync(stationPath, olderStationBytes);
  try {
    const delMedia = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: imgA.asset.id }),
    });
    assert.equal(delMedia.status, 409);
    assert.equal((await delMedia.json()).code, 'MEDIA_IN_USE_PUBLISHED');

    const delLib = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: imgA.asset.id }),
    });
    assert.equal(delLib.status, 409);
    assert.equal((await delLib.json()).code, 'MEDIA_IN_USE_PUBLISHED');

    // Active state BEFORE restart must still have imgA published (never silently reloaded older disk version!)
    const activeAfter = (await (await fetch(`${base}/api/station/state`)).json()).state;
    assert.equal(activeAfter.components.banner.layers[0].assetUrl, imgA.asset.url);
    const getAfter = await fetch(`${base}${imgA.asset.url}`);
    assert.equal(getAfter.status, 200);
    assert.equal(sha256(Buffer.from(await getAfter.arrayBuffer())), imgA.hash);
    assert.equal(existsSync(filePathA), true);
    assert.equal(Buffer.compare(readFileSync(stationPath), olderStationBytes), 0, 'station.json en disco no debe alterarse');
  } finally {
    writeFileSync(stationPath, newerStationBytes);
  }

  // Inverse divergence: clear imgA from memory/disk via PATCH + publish, then put newerStationBytes back ONLY on disk
  const clearDraft = await fetch(`${base}/api/station/state`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draftComponents: { banner: { ...TEMPLATE, layers: [] } } }),
  });
  assert.equal(clearDraft.status, 200);
  const pubClear = await fetch(`${base}/api/station/publications`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR' }),
  });
  assert.equal(pubClear.status, 200);
  const cleanStationBytes = readFileSync(stationPath);

  writeFileSync(stationPath, newerStationBytes);
  try {
    const invMedia = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: imgA.asset.id }),
    });
    assert.equal(invMedia.status, 409);

    const invLib = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: imgA.asset.id }),
    });
    assert.equal(invLib.status, 409);
    assert.equal(existsSync(filePathA), true);
  } finally {
    writeFileSync(stationPath, cleanStationBytes);
  }

  // Coherent free resource control: once memory and disk match cleanly and A is unreferenced, delete succeeds (200 -> 404)
  const delFree = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: imgA.asset.id }),
  });
  assert.equal(delFree.status, 200);
  assert.equal((await fetch(`${base}${imgA.asset.url}`)).status, 404);
});

test('R2.2 HTTP integración: confirmar baja sobre el catálogo validado en disco conserva el nuevo nombre de B en ambas rutas y bloquea si aparece nueva referencia a A', async () => {
  const libPath = join(dataDir, 'library.json');
  const { isLibrary } = await import('../utils/libraryCatalog.ts');

  // Part 1: media-delete commits on validated disk catalog -> preserves B's external disk rename + episode link
  const imgA = await uploadTestPng('r22-http-a1');
  const imgB = await uploadTestPng('r22-http-b1');
  const epB = makeEpisode('ep-r22-b1', {
    title: 'Episodio R2.2 B1',
    assetIds: [imgB.asset.id],
  });
  assert.equal((await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'episode.save', episode: epB }),
  })).status, 200);
  // Warm cache
  assert.equal((await fetch(`${base}/api/station/library`)).status, 200);

  const diskLib1 = JSON.parse(readFileSync(libPath, 'utf8'));
  const renamedB1 = 'Nombre-nuevo-en-disco-B1';
  diskLib1.assets = diskLib1.assets.map((entry: MediaAsset) => (entry.id === imgB.asset.id ? { ...entry, name: renamedB1 } : entry));
  assert.equal(isLibrary(diskLib1), true, 'library.json editado debe ser aceptado por isLibrary');
  writeFileSync(libPath, JSON.stringify(diskLib1, null, 2), 'utf8');

  const delA1 = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: imgA.asset.id }),
  });
  assert.equal(delA1.status, 200);
  const libAfter1 = (await delA1.json()).library as LibraryCatalog;
  assert.equal(libAfter1.assets.some(a => a.id === imgA.asset.id), false);
  assert.equal(libAfter1.assets.find(a => a.id === imgB.asset.id)?.name, renamedB1);
  assert.equal(libAfter1.episodes.find(e => e.id === epB.id)?.assetIds?.includes(imgB.asset.id), true);

  // Confirm disk itself persisted B's new name (simulating restart)
  resetLibraryCache();
  const libRestart1 = (await (await fetch(`${base}/api/station/library`)).json()).library as LibraryCatalog;
  assert.equal(libRestart1.assets.find(a => a.id === imgB.asset.id)?.name, renamedB1);

  // Part 2: POST /api/station/library (asset.delete) also commits on validated disk catalog
  const imgC = await uploadTestPng('r22-http-c2');
  const imgD = await uploadTestPng('r22-http-d2');
  assert.equal((await fetch(`${base}/api/station/library`)).status, 200);
  const diskLib2 = JSON.parse(readFileSync(libPath, 'utf8'));
  const renamedD2 = 'Nombre-nuevo-en-disco-D2';
  diskLib2.assets = diskLib2.assets.map((entry: MediaAsset) => (entry.id === imgD.asset.id ? { ...entry, name: renamedD2 } : entry));
  assert.equal(isLibrary(diskLib2), true);
  writeFileSync(libPath, JSON.stringify(diskLib2, null, 2), 'utf8');

  const delC2 = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.delete', id: imgC.asset.id }),
  });
  assert.equal(delC2.status, 200);
  const libAfter2 = (await delC2.json()).library as LibraryCatalog;
  assert.equal(libAfter2.assets.some(a => a.id === imgC.asset.id), false);
  assert.equal(libAfter2.assets.find(a => a.id === imgD.asset.id)?.name, renamedD2);

  // Part 3: New reference to E added on disk library.json blocks BOTH routes (409) without clobbering disk
  const imgE = await uploadTestPng('r22-http-e3');
  assert.equal((await fetch(`${base}/api/station/library`)).status, 200);
  const diskLib3 = JSON.parse(readFileSync(libPath, 'utf8'));
  const renamedD3 = 'Nombre-D-con-ref-E';
  diskLib3.assets = diskLib3.assets.map((entry: MediaAsset) => (entry.id === imgD.asset.id ? { ...entry, name: renamedD3 } : entry));
  diskLib3.episodes = diskLib3.episodes.map((e: EpisodeData) => (e.id === epB.id ? { ...e, assetIds: [imgB.asset.id, imgE.asset.id] } : e));
  assert.equal(isLibrary(diskLib3), true);
  writeFileSync(libPath, JSON.stringify(diskLib3, null, 2), 'utf8');

  const blockEMedia = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: imgE.asset.id }),
  });
  assert.equal(blockEMedia.status, 409);
  const blockELib = await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.delete', id: imgE.asset.id }),
  });
  assert.equal(blockELib.status, 409);

  const diskLib3After = JSON.parse(readFileSync(libPath, 'utf8')) as LibraryCatalog;
  assert.equal(diskLib3After.assets.some(a => a.id === imgE.asset.id), true);
  assert.equal(diskLib3After.assets.find(a => a.id === imgD.asset.id)?.name, renamedD3);
  assert.equal(diskLib3After.episodes.find(e => e.id === epB.id)?.assetIds?.includes(imgE.asset.id), true);
  assert.equal((await fetch(`${base}${imgE.asset.url}`)).status, 200);
});

test('R2.3 HTTP integración: studio-presets.json apartado temporalmente en sesión activa devuelve 409 MEDIA_DELETE_STATE_UNKNOWN en ambas rutas, y borrar el último preset legítimamente permite la baja', async () => {
  const presetsPath = join(dataDir, 'studio-presets.json');
  const presetsAside = join(dataDir, 'studio-presets.json.r23-aside');
  const imgP = await uploadTestPng('r23-http-preset');
  const presetId = 'preset_r23_http_1';

  // Remove any pre-existing presets from earlier tests via API so presetId is the ONLY preset
  const existingPresets = (await (await fetch(`${base}/api/station/studio-presets`)).json()).presets as StudioPreset[];
  for (const p of existingPresets) {
    assert.equal((await fetch(`${base}/api/station/studio-presets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', id: p.id }),
    })).status, 200);
  }

  // Save composition preset referencing imgP
  const saveRes = await fetch(`${base}/api/station/studio-presets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'save',
      preset: {
        id: presetId,
        name: 'Composición R2.3',
        kind: 'composition',
        createdAt: new Date().toISOString(),
        sourceType: 'banner',
        composition: {
          content: TEMPLATE.content,
          font: TEMPLATE.font,
          geometry: TEMPLATE.geometry,
          animation: TEMPLATE.animation,
          layerOverrides: {},
          layers: [{ id: 'l-r23-http', kind: 'image', name: 'PImg', x: 0, y: 0, width: 100, height: 100, rotation: 0, opacity: 1, zIndex: 2, assetUrl: imgP.asset.url }],
        },
      },
    }),
  });
  assert.equal(saveRes.status, 200);

  // Confirm initially blocked (409)
  assert.equal((await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: imgP.asset.id }),
  })).status, 409);

  // Move studio-presets.json aside within the same session -> BOTH routes MUST fail closed 409 MEDIA_DELETE_STATE_UNKNOWN
  renameSync(presetsPath, presetsAside);
  try {
    const delMedia = await fetch(`${base}/api/station/media-delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: imgP.asset.id }),
    });
    assert.equal(delMedia.status, 409);
    assert.equal((await delMedia.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    const delLib = await fetch(`${base}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'asset.delete', id: imgP.asset.id }),
    });
    assert.equal(delLib.status, 409);
    assert.equal((await delLib.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');
  } finally {
    renameSync(presetsAside, presetsPath);
  }

  // Verify entry, preset association, and SHA-256 intact after restoring
  const getImg = await fetch(`${base}${imgP.asset.url}`);
  assert.equal(getImg.status, 200);
  assert.equal(sha256(Buffer.from(await getImg.arrayBuffer())), imgP.hash);

  // Legitimately delete the last preset -> studio-presets.json exists with `[]` -> deleting imgP succeeds (200 -> 404)
  const delPreset = await fetch(`${base}/api/station/studio-presets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'delete', id: presetId }),
  });
  assert.equal(delPreset.status, 200);

  const delNowFree = await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: imgP.asset.id }),
  });
  assert.equal(delNowFree.status, 200);
  assert.equal((await fetch(`${base}${imgP.asset.url}`)).status, 404);
});

test('R2.4 unitario: evaluador OM16B1 contrasta evidence.runs frente a attemptStats, rechaza [1,2], [1,1,3], runs ausentes e inválidos con exit 3, y aprueba 3 o 4 intentos coherentes con las 29 aserciones', async () => {
  const statusModel: any = await import('../../tests-lab/om16a2/lib/statusModel.mjs');
  const { OM16B1_PHASE_CONTRACT, buildCaseRecord, makeAssertion, summarizeRunResults, HARNESS_STATUS, PRODUCT_RESULT, EXIT_CODES } = statusModel;

  // Verify all 29 assertions (28 previous + closure A11) are present in the independent static contract
  const h021Req: string[] = OM16B1_PHASE_CONTRACT.requiredCaseAssertions['V-H02.1'];
  const h022Req: string[] = OM16B1_PHASE_CONTRACT.requiredCaseAssertions['V-H02.2'];
  assert.equal(h021Req.length, 18);
  assert.equal(h022Req.length, 11);
  assert.equal(h021Req.includes('H02.1-STATION-MEMORY-DISK-DIVERGENCE-SAFE'), true);
  assert.equal(h021Req.includes('H02.1-PRESETS-FILE-DISAPPEARED-FAIL-CLOSED'), true);
  assert.equal(h022Req.includes('H02.2-A10-COMMIT-ON-VALIDATED-DISK-CATALOG'), true);
  assert.equal(h022Req.includes('H02.2-A11-SAME-ID-URL-DIVERGENCE-FAIL-CLOSED'), true);

  const makeValidObs = () => ({
    allControlsPassed: true,
    controls: OM16B1_PHASE_CONTRACT.requiredObsControlIds.map((id: string) => ({ id, passed: true })),
  });

  const makeCases = (attempts = 3) => OM16B1_PHASE_CONTRACT.expectedCaseIds.map((caseId: string) => buildCaseRecord({
    caseId,
    title: caseId,
    testLevel: 'integration',
    scopeBoundary: 'test',
    precondition: 'pre',
    stimulus: 'stim',
    expected: 'exp',
    observed: 'obs',
    harnessStatus: HARNESS_STATUS.PASS,
    productResult: PRODUCT_RESULT.PROPERTY_VERIFIED,
    productStatusReason: 'ok',
    reproFrequency: `0/${attempts}`,
    attemptStats: { requestedAttempts: attempts, validAttempts: attempts, completedRuns: attempts },
    assertions: OM16B1_PHASE_CONTRACT.requiredCaseAssertions[caseId].map((id: string) => makeAssertion({
      id,
      description: id,
      expected: `${attempts}/${attempts}`,
      actual: `${attempts}/${attempts}`,
      status: 'PASS',
    })),
    evidence: { runs: Array.from({ length: attempts }, (_, idx) => ({ attempt: idx + 1 })) },
  }));

  // 1. Keep attemptStats=3, mutate V-H02.1 evidence.runs to [1, 2] -> INCOMPLETE_EVIDENCE & exit 3
  const runs12 = makeCases(3);
  runs12[0].evidence.runs = [{ attempt: 1 }, { attempt: 2 }];
  const s12 = summarizeRunResults({ allCases: runs12, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(s12.phaseVerdicts.OM16B1.approved, false);
  assert.equal(s12.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(s12.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 2. Keep attemptStats=3, mutate V-H02.1 evidence.runs to [1, 1, 3] (duplicate attempt ID) -> INCOMPLETE_EVIDENCE & exit 3
  const runs113 = makeCases(3);
  runs113[0].evidence.runs = [{ attempt: 1 }, { attempt: 1 }, { attempt: 3 }];
  const s113 = summarizeRunResults({ allCases: runs113, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(s113.phaseVerdicts.OM16B1.approved, false);
  assert.equal(s113.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(s113.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 3. Same check on V-H02.2 (missing evidence.runs, duplicate [1, 1, 3], invalid attempt ID) -> INCOMPLETE_EVIDENCE & exit 3
  const h22MissingRuns = makeCases(3);
  delete h22MissingRuns[1].evidence.runs;
  const s22Miss = summarizeRunResults({ allCases: h22MissingRuns, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(s22Miss.phaseVerdicts.OM16B1.approved, false);
  assert.equal(s22Miss.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(s22Miss.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  const h22InvalidId = makeCases(3);
  h22InvalidId[1].evidence.runs = [{ attempt: 1 }, { attempt: 0 }, { attempt: 3 }];
  const s22Inv = summarizeRunResults({ allCases: h22InvalidId, obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(s22Inv.phaseVerdicts.OM16B1.approved, false);
  assert.equal(s22Inv.phaseVerdicts.OM16B1.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(s22Inv.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 4. Coherent 3 attempts and 4 attempts -> APPROVED & exit 0
  const s3 = summarizeRunResults({ allCases: makeCases(3), obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(s3.phaseVerdicts.OM16B1.approved, true);
  assert.equal(s3.phaseVerdicts.OM16B1.status, 'APPROVED');
  assert.equal(s3.phaseVerdicts.OM16B1.mandatoryAssertionsPassed, 29);
  assert.equal(s3.exitCode, EXIT_CODES.OK);

  const s4 = summarizeRunResults({ allCases: makeCases(4), obsControlsReport: makeValidObs(), strictMode: true });
  assert.equal(s4.phaseVerdicts.OM16B1.approved, true);
  assert.equal(s4.phaseVerdicts.OM16B1.status, 'APPROVED');
  assert.equal(s4.exitCode, EXIT_CODES.OK);

  // 5. Quick diagnostic mode with tampered runs still exits 0 technically while keeping OM16B1 approved=false
  const sQuick = summarizeRunResults({ allCases: runs113, obsControlsReport: makeValidObs(), strictMode: false });
  assert.equal(sQuick.exitCode, EXIT_CODES.OK);
  assert.equal(sQuick.phaseVerdicts.OM16B1.approved, false);
});

// =============================================================================
// 6. OM-16B.1 CLOSURE REGRESSION TESTS (Same-ID memory A vs disk C URL divergence)
// =============================================================================

test('Cierre OM-16B.1 unitario: resolveComparableAssetTargetKey normaliza medios locales válidos, marca malformados como no verificables y conserva no locales', () => {
  const uuidA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const uuidC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const urlA = `/api/station/media/${uuidA}.png`;
  const urlC = `/api/station/media/${uuidC}.png`;

  assert.equal(resolveComparableAssetTargetKey(urlA), urlA);
  assert.equal(resolveComparableAssetTargetKey(`${urlA}?v=2#hero`), urlA);
  assert.notEqual(resolveComparableAssetTargetKey(urlA), resolveComparableAssetTargetKey(urlC));

  // Malformed local paths MUST return null (unverifiable -> fail closed 409)
  assert.equal(resolveComparableAssetTargetKey('/api/station/media/../escape.png'), null);
  assert.equal(resolveComparableAssetTargetKey('/api/station/media/not-a-uuid.png'), null);
  assert.equal(resolveComparableAssetTargetKey('/api/station/media/%2e%2e/a.png'), null);
  assert.equal(resolveComparableAssetTargetKey(''), null);
  assert.equal(resolveComparableAssetTargetKey('   '), null);
  assert.equal(resolveComparableAssetTargetKey(null), null);

  // Non-local / system assets compare verbatim and never collide with local media
  assert.equal(resolveComparableAssetTargetKey('/assets/stdq-logo-oficial.png'), '/assets/stdq-logo-oficial.png');
  assert.equal(resolveComparableAssetTargetKey('https://example.com/banner.png'), 'https://example.com/banner.png');
  assert.notEqual(resolveComparableAssetTargetKey(urlA), resolveComparableAssetTargetKey('/assets/stdq-logo-oficial.png'));
});

test('Cierre OM-16B.1 HTTP integración: entrada X apuntando a A en memoria y a C en disco devuelve 409 MEDIA_DELETE_STATE_UNKNOWN en ambas vías sin alterar A, C, vista activa ni disco, y preserva los 4 controles', async () => {
  const libPath = join(dataDir, 'library.json');
  const { isLibrary } = await import('../utils/libraryCatalog.ts');

  const verifyRouteDivergence = async (routeKind: 'media-delete' | 'library-asset-delete') => {
    const imgA = await uploadTestPng(`closure-http-A-${routeKind}`);
    // Populate warm cache so memory sees entry X -> A
    assert.equal((await fetch(`${base}/api/station/library`)).status, 200);

    // Create distinct local PNG C with valid UUID path in media/ (keeping A untouched)
    const cUuid = randomUUID();
    const cFilename = `${cUuid}.png`;
    const cUrl = `/api/station/media/${cFilename}`;
    const cBytes = taggedPng(`closure-http-C-${routeKind}-${cUuid}`);
    const cHash = sha256(cBytes);
    assert.notEqual(imgA.hash, cHash);
    writeFileSync(join(dataDir, 'media', cFilename), cBytes, { mode: 0o600 });

    // Edit ONLY X.url on disk library.json -> C (same X.id, no other entry shares C)
    const diskLib = JSON.parse(readFileSync(libPath, 'utf8'));
    diskLib.assets = diskLib.assets.map((entry: MediaAsset) => (entry.id === imgA.asset.id ? { ...entry, url: cUrl } : entry));
    assert.equal(isLibrary(diskLib), true);
    const mutatedBytes = Buffer.from(JSON.stringify(diskLib, null, 2), 'utf8');
    writeFileSync(libPath, mutatedBytes);

    // Pre-delete assertions: GET /library still shows X -> A, GET A 200 + SHA, GET C 200 + SHA
    const preLib = (await (await fetch(`${base}/api/station/library`)).json()).library as LibraryCatalog;
    assert.equal(preLib.assets.find(a => a.id === imgA.asset.id)?.url, imgA.asset.url);
    const preGetA = await fetch(`${base}${imgA.asset.url}`);
    assert.equal(preGetA.status, 200);
    assert.equal(sha256(Buffer.from(await preGetA.arrayBuffer())), imgA.hash);
    const preGetC = await fetch(`${base}${cUrl}`);
    assert.equal(preGetC.status, 200);
    assert.equal(sha256(Buffer.from(await preGetC.arrayBuffer())), cHash);

    // Execute delete on the route under test
    const delRes = routeKind === 'media-delete'
      ? await fetch(`${base}/api/station/media-delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: imgA.asset.id }),
        })
      : await fetch(`${base}/api/station/library`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'asset.delete', id: imgA.asset.id }),
        });
    assert.equal(delRes.status, 409);
    assert.equal((await delRes.json()).code, 'MEDIA_DELETE_STATE_UNKNOWN');

    // Immediate post-reject assertions: active view still X -> A, disk bytes untouched, both A & C intact
    const immLib = (await (await fetch(`${base}/api/station/library`)).json()).library as LibraryCatalog;
    assert.equal(immLib.assets.find(a => a.id === imgA.asset.id)?.url, imgA.asset.url);
    assert.equal(Buffer.compare(readFileSync(libPath), mutatedBytes), 0, 'library.json en disco no debe alterarse');
    const immGetA = await fetch(`${base}${imgA.asset.url}`);
    assert.equal(immGetA.status, 200);
    assert.equal(sha256(Buffer.from(await immGetA.arrayBuffer())), imgA.hash);
    const immGetC = await fetch(`${base}${cUrl}`);
    assert.equal(immGetC.status, 200);
    assert.equal(sha256(Buffer.from(await immGetC.arrayBuffer())), cHash);

    // Simulate restart (resetLibraryCache): engine reads unaltered legitimate disk version X -> C, both files intact
    resetLibraryCache();
    const restartLib = (await (await fetch(`${base}/api/station/library`)).json()).library as LibraryCatalog;
    const restartEntry = restartLib.assets.find(a => a.id === imgA.asset.id);
    assert.equal(restartEntry?.url, cUrl);
    assert.equal(restartEntry?.isMissing, false);
    assert.equal((await fetch(`${base}${imgA.asset.url}`)).status, 200);
    assert.equal((await fetch(`${base}${cUrl}`)).status, 200);
  };

  await verifyRouteDivergence('media-delete');
  await verifyRouteDivergence('library-asset-delete');

  // Control 1: Name edited on disk without changing URL -> delete succeeds (200 -> 404)
  const ctrlRen = await uploadTestPng('closure-ctrl-rename');
  assert.equal((await fetch(`${base}/api/station/library`)).status, 200);
  const libRen = JSON.parse(readFileSync(libPath, 'utf8'));
  libRen.assets = libRen.assets.map((e: MediaAsset) => (e.id === ctrlRen.asset.id ? { ...e, name: 'Solo-cambio-nombre' } : e));
  writeFileSync(libPath, JSON.stringify(libRen, null, 2), 'utf8');
  assert.equal((await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: ctrlRen.asset.id }),
  })).status, 200);
  assert.equal((await fetch(`${base}${ctrlRen.asset.url}`)).status, 404);

  // Control 2: Two legitimate IDs sharing same physical file -> deleting X succeeds while physical file stays for Y
  const ctrlSh = await uploadTestPng('closure-ctrl-shared');
  assert.equal((await fetch(`${base}/api/station/library`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'asset.save', asset: { ...ctrlSh.asset, id: 'closure-http-shared-Y', name: 'Alias Y' } }),
  })).status, 200);
  assert.equal((await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: ctrlSh.asset.id }),
  })).status, 200);
  assert.equal((await fetch(`${base}${ctrlSh.asset.url}`)).status, 200);

  // Control 3: Coherent free resource -> delete succeeds (200 -> 404)
  const ctrlFree = await uploadTestPng('closure-ctrl-free');
  assert.equal((await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: ctrlFree.asset.id }),
  })).status, 200);
  assert.equal((await fetch(`${base}${ctrlFree.asset.url}`)).status, 404);

  // Control 4: Cold start without warm cache -> resetLibraryCache() then delete immediately -> 200 -> 404
  const ctrlCold = await uploadTestPng('closure-ctrl-cold');
  resetLibraryCache();
  assert.equal((await fetch(`${base}/api/station/media-delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: ctrlCold.asset.id }),
  })).status, 200);
  assert.equal((await fetch(`${base}${ctrlCold.asset.url}`)).status, 404);
});
