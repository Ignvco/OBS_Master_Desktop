import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
