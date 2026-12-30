/**
 * OBS MASTER V10 — OM-16A.2 Deterministic Synthetic Fixture Generator (SEED=160421).
 * Validates generated episodes, components, media headers, and library catalogs
 * directly against production contracts without altering production code.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createSeededRng, DEFAULT_SEED, seededCustomGraphicId, seededUuid } from './stats.mjs';

export const SYNTHETIC_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRgAAAABJRU5ErkJggg==',
  'base64',
);

export const SYNTHETIC_WEBP_STUB = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x1a, 0x00, 0x00, 0x00]),
  Buffer.from('WEBP', 'ascii'),
  Buffer.from('VP8L', 'ascii'),
  Buffer.from([0x0d, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x07, 0x10, 0xfe, 0xff, 0x00]),
]);

export const SYNTHETIC_MP3_STUB = Buffer.concat([
  Buffer.from('ID3', 'ascii'),
  Buffer.from([0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0a]),
  Buffer.alloc(16, 0xff),
]);

export const SYNTHETIC_WAV_STUB = (() => {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(8000, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(0, 40);
  return buf;
})();

export const SYNTHETIC_MP4_STUB = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypisom', 'ascii'),
  Buffer.from([0x00, 0x00, 0x02, 0x00]),
  Buffer.from('isomiso2', 'ascii'),
]);

export function createSyntheticPngWithTag(tagText) {
  // Append a valid PNG tEXt-style trailing comment chunk? Keep strict PNG signature + IEND + unique bytes before IEND?
  // Simplest valid distinct PNG: 1x1 PNG with distinct tEXt chunk before IEND is non-trivial without CRC;
  // Instead, reuse valid 1x1 PNG bytes or append a valid CRC-32 tEXt chunk.
  const crcTable = createCrcTable();
  const key = Buffer.from('Comment\0' + String(tagText).slice(0, 64), 'latin1');
  const type = Buffer.from('tEXt', 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(key.length, 0);
  const crcInput = Buffer.concat([type, key]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput, crcTable), 0);
  const textChunk = Buffer.concat([len, type, key, crcBuf]);
  // Insert right before the 12-byte IEND chunk
  const iendOffset = SYNTHETIC_PNG_1X1.length - 12;
  return Buffer.concat([
    SYNTHETIC_PNG_1X1.subarray(0, iendOffset),
    textChunk,
    SYNTHETIC_PNG_1X1.subarray(iendOffset),
  ]);
}

function createCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
}

function crc32(buf, table) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

const SPANISH_WORDS = [
  'Apertura', 'Entrevista', 'Crónica', 'Edición', 'Análisis', 'Música', 'Cámara',
  'Titular', 'Transición', 'Especial', 'Debate', 'Cierre', 'Sección', 'Pausa',
  'Invitado', 'Resumen', 'Gráfica', 'Óptica', 'Señal', 'Producción',
];

const SPANISH_TAGS = [
  'Emisión', 'Titulación', 'Edición', 'Audio', 'Video', 'Fondo', 'Logo', 'Gráfica', 'Archivo', 'Música',
];

export function buildSyntheticEpisode(rng, index, overrides = {}) {
  const id = overrides.id ?? `ep-synth-${String(index).padStart(4, '0')}`;
  const blocksCount = overrides.blocksCount ?? 8;
  const scenes = ['PROGRAMA_LAB', 'ENTREVISTA_LAB', 'PAUSA_LAB'];
  const rundown = Array.from({ length: blocksCount }, (_, b) => ({
    id: `blk-${index}-${b + 1}`,
    order: b + 1,
    timePlanned: `21:${String(b * 5).padStart(2, '0')}:00`,
    title: `Bloque ${b + 1} · ${SPANISH_WORDS[(index + b) % SPANISH_WORDS.length]}`,
    presenter: `Conductor Sintético ${(b % 2) + 1}`,
    durationSeconds: 300,
    obsSceneTarget: scenes[b % scenes.length],
    graphicComponents: b % 2 === 0 ? ['lower-third'] : ['banner'],
    notes: `Nota sintética determinista ${index}.${b + 1}`,
    status: 'pending',
    introVideoAttached: b === 0,
  }));
  return {
    id,
    number: overrides.number ?? index,
    season: 1,
    title: overrides.title ?? `Episodio Sintético #${index} — ${SPANISH_WORDS[index % SPANISH_WORDS.length]}`,
    subtitle: overrides.subtitle ?? `Subtítulo de laboratorio #${index}`,
    date: '2026-12-30',
    description: `Descripción sintética generada con semilla ${DEFAULT_SEED} (#${index}).`,
    hosts: [
      { id: `host-${index}-1`, name: 'Operador Lab 1', role: 'Conductor', handle: '@lab.uno' },
      { id: `host-${index}-2`, name: 'Invitado Lab 2', role: 'Invitado', handle: '@lab.dos' },
    ],
    tags: [SPANISH_TAGS[index % SPANISH_TAGS.length], 'Sintético'],
    phrases: [`Frase sintética ${index}.1`, `Frase sintética ${index}.2`],
    questions: [`¿Pregunta sintética ${index}?`],
    scriptures: [{ reference: `Ref ${index}:1`, text: `Texto sintético ${index}`, reflection: 'Reflexión sintética' }],
    quotes: [{ quote: `Cita sintética ${index}`, author: 'Autor Lab', context: 'Contexto Lab' }],
    tickerNews: [`Titular sintético ${index}.A`, `Titular sintético ${index}.B`],
    assetIds: overrides.assetIds ?? [],
    rundown,
    preparation: { startTime: '21:00', manualChecks: {} },
    ...overrides,
  };
}

export function buildMixedLayers(rng, count, imageAssetUrl = '/assets/stdq-logo-oficial.png') {
  const layers = [];
  for (let i = 0; i < count; i += 1) {
    const kind = i % 3 === 0 ? 'text' : i % 3 === 1 ? 'shape' : 'image';
    const id = `layer-synth-${String(i + 1).padStart(2, '0')}`;
    const base = {
      id,
      kind,
      name: `Capa ${kind} ${i + 1}`,
      x: 40 + (i % 6) * 110,
      y: 20 + Math.floor(i / 6) * 65,
      width: kind === 'text' ? 280 : 120,
      height: kind === 'text' ? 48 : 80,
      rotation: (i % 4) * 5,
      opacity: 0.9,
      zIndex: 10 + i,
      hidden: false,
      locked: false,
      motion: {
        effect: i % 2 === 0 ? 'rise' : 'fade',
        delayMs: (i % 5) * 40,
        entryMs: 300,
        holdMs: 0,
        exitMs: 250,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
      },
    };
    if (kind === 'text') {
      layers.push({ ...base, text: `Texto capa ${i + 1}`, fontSize: 22, fontWeight: 700, color: '#FFFFFF' });
    } else if (kind === 'shape') {
      layers.push({ ...base, backgroundColor: '#FF6B00', borderRadius: 12, shapePreset: 'pill' });
    } else {
      layers.push({ ...base, assetUrl: imageAssetUrl, imageFit: 'contain', imagePosition: 'center' });
    }
  }
  return layers;
}

const ALL_COMPONENT_TYPES = [
  'banner', 'lower-third', 'chapter', 'section', 'question', 'quote', 'scripture',
  'social', 'social-pill', 'logo-bug', 'ticker', 'editorial', 'waiting', 'break', 'outro',
];

export function buildSyntheticTemplate(type, seedTag = 'om16a2') {
  const baseContentByType = {
    'lower-third': { badge: 'LAB', name: `Conductor Sintético (${seedTag})`, role: 'Rol Sintético', handle: '@lab.sintetico' },
    banner: { category: 'BLOQUE LAB', phrase: `Frase sintética (${seedTag})` },
    chapter: { number: '01', title: `Capítulo Sintético (${seedTag})`, subtitle: 'Subtítulo sintético' },
    section: { kicker: 'SECCIÓN', title: `Sección Sintética (${seedTag})` },
    question: { badge: 'PREGUNTA', question: `¿Pregunta sintética (${seedTag})?`, author: 'Audiencia Lab' },
    quote: { quote: `Cita sintética (${seedTag})`, author: 'Autor Lab', source: 'Fuente Lab' },
    scripture: { reference: 'Ref 1:1', text: `Texto sintético (${seedTag})` },
    social: { title: 'Redes Lab', handle: '@lab.sintetico' },
    'social-pill': { rotationMode: 'rotate', rotationIntervalSeconds: 6, networks: [{ platform: 'youtube', handle: '@lab.sintetico', enabled: true }] },
    'logo-bug': { title: 'LAB TV', showLiveLabel: true, showStatusDot: true, opacity: 100 },
    ticker: { items: [`Titular 1 (${seedTag})`, `Titular 2 (${seedTag})`], speedSeconds: 24, tickerDirection: 'left', tickerPaused: false },
    editorial: { kicker: 'EDITORIAL', headline: `Titular Editorial (${seedTag})`, body: 'Cuerpo sintético' },
    waiting: { title: 'INICIO PRONTO', subtitle: `Espera sintética (${seedTag})`, showCountdown: true },
    break: { title: 'PAUSA', subtitle: `Pausa sintética (${seedTag})`, showCountdown: true },
    outro: { title: 'CIERRE', subtitle: `Cierre sintético (${seedTag})`, social: '@lab.sintetico' },
  };
  return {
    id: type,
    type,
    name: `Plantilla ${type}`,
    visibleInOBS: false,
    content: baseContentByType[type] ?? { title: `Plantilla ${type}` },
    font: {
      family: 'Plus Jakarta Sans',
      size: 32,
      weight: 700,
      lineHeight: 1.2,
      letterSpacing: 0,
      color: '#FFFFFF',
      textTransform: 'none',
      align: 'left',
      shadowBlur: 0,
      shadowColor: 'rgba(0,0,0,0.6)',
    },
    geometry: {
      x: 80,
      y: 800,
      width: 720,
      height: 140,
      scale: 1,
      rotation: 0,
      opacity: 1,
      padding: 20,
      borderRadius: 16,
      borderWidth: 1,
      borderColor: 'rgba(255,255,255,0.12)',
      backgroundColor: '#12141A',
      boxShadow: 'none',
      flatMode: true,
    },
    animation: {
      preset: 'apple-spring',
      entryDurationMs: 350,
      exitDurationMs: 250,
      delayMs: 0,
      easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
      direction: 'up',
      staggerWords: false,
    },
    ...(type === 'logo-bug' ? { branding: { visible: true, assetUrl: '/assets/stdq-logo-oficial.png', width: 120, x: 18, y: 5, rotation: 0, opacity: 1 } } : {}),
    updatedAt: '2026-12-30T00:00:00.000Z',
  };
}

/**
 * Generates a validated synthetic station state (15 standard templates + custom graphics + active episode).
 */
export async function buildSyntheticStation(seed = DEFAULT_SEED, options = {}) {
  const rng = createSeededRng(seed);
  const { createCustomGraphic, isCustomRegistry } = await import('../../../src/utils/componentRegistry.ts');
  const { isValidGraphicRecord } = await import('../../../src/server/persistenceSchema.ts');
  const { isEpisode } = await import('../../../src/utils/libraryCatalog.ts');

  const components = {};
  for (const type of ALL_COMPONENT_TYPES) {
    const comp = buildSyntheticTemplate(type, `s${seed}`);
    assert.equal(isValidGraphicRecord(comp), true, `Invalid template ${type}`);
    components[type] = comp;
  }
  const draftComponents = structuredClone(components);

  const customCount = options.customCount ?? 5;
  const customComponents = {};
  const draftCustomComponents = {};
  for (let i = 0; i < customCount; i += 1) {
    const baseType = i === 0 ? 'lower-third' : i % 2 === 0 ? 'banner' : 'editorial';
    const created = createCustomGraphic(components[baseType], `Gráfica Sintética ${i + 1}`);
    const deterministicId = seededCustomGraphicId(rng);
    created.id = deterministicId;
    created.instanceId = deterministicId;
    created.visibleInOBS = false;
    draftCustomComponents[deterministicId] = structuredClone(created);
    if (i < Math.min(2, customCount)) {
      customComponents[deterministicId] = structuredClone(created);
    }
  }
  assert.equal(isCustomRegistry(draftCustomComponents), true);
  assert.equal(isCustomRegistry(customComponents), true);

  const episode = buildSyntheticEpisode(rng, 100);
  assert.equal(isEpisode(episode), true);

  return {
    episode,
    components,
    draftComponents,
    customComponents,
    draftCustomComponents,
    countdown: {
      durationSeconds: 300,
      remainingSeconds: 300,
      isRunning: false,
      isPaused: false,
      message: 'Inicio sintético',
      style: 'minimal',
    },
  };
}

/**
 * Materializes a validated synthetic M4 catalog (100 / 1000 / 2000 resources) in `dataDir`:
 * - 50% PNG, 25% WebP, 15% audio (MP3/WAV), 10% video (MP4)
 * - 5% intentionally missing physical files (isMissing = true)
 * - 10% linked to the active episode
 * Validates against production `isLibrary()`, `isMediaAsset()`, `isEpisode()`, and `sniffMedia()`.
 */
export async function seedSyntheticLibraryCatalog(dataDir, assetCount, seed = DEFAULT_SEED) {
  const rng = createSeededRng(seed + assetCount);
  const { isLibrary, isEpisode, isMediaAsset } = await import('../../../src/utils/libraryCatalog.ts');
  const { sniffMedia } = await import('../../../src/server/mediaStore.ts');

  // Verify every synthetic binary stub passes production sniffMedia()
  assert.equal(sniffMedia(SYNTHETIC_PNG_1X1), 'image/png');
  assert.equal(sniffMedia(SYNTHETIC_WEBP_STUB), 'image/webp');
  assert.equal(sniffMedia(SYNTHETIC_MP3_STUB), 'audio/mpeg');
  assert.equal(sniffMedia(SYNTHETIC_WAV_STUB), 'audio/wav');
  assert.equal(sniffMedia(SYNTHETIC_MP4_STUB), 'video/mp4');

  const mediaDir = path.join(dataDir, 'media');
  await fs.mkdir(mediaDir, { recursive: true });

  const assets = [];
  const linkedIds = [];
  let missingCount = 0;
  let presentFiles = 0;
  const baseTime = Date.parse('2026-12-01T12:00:00.000Z');

  for (let i = 0; i < assetCount; i += 1) {
    const id = seededUuid(rng);
    const mod = i % 20;
    let type;
    let ext;
    let bytes;
    if (mod < 10) {
      type = 'image';
      ext = 'png';
      bytes = SYNTHETIC_PNG_1X1;
    } else if (mod < 15) {
      type = 'image';
      ext = 'webp';
      bytes = SYNTHETIC_WEBP_STUB;
    } else if (mod < 18) {
      type = 'audio';
      ext = mod === 17 ? 'wav' : 'mp3';
      bytes = ext === 'wav' ? SYNTHETIC_WAV_STUB : SYNTHETIC_MP3_STUB;
    } else {
      type = 'video';
      ext = 'mp4';
      bytes = SYNTHETIC_MP4_STUB;
    }

    const isMissing = i % 20 === 19; // exact 5%
    const filename = `${id}.${ext}`;
    if (!isMissing) {
      await fs.writeFile(path.join(mediaDir, filename), bytes);
      presentFiles += 1;
    } else {
      missingCount += 1;
    }

    const w1 = SPANISH_WORDS[i % SPANISH_WORDS.length];
    const w2 = SPANISH_WORDS[(i * 7 + 3) % SPANISH_WORDS.length];
    const asset = {
      id,
      name: `${w1} ${w2} ${String(i + 1).padStart(4, '0')}.${ext}`,
      type,
      url: `/api/station/media/${filename}`,
      sizeBytes: bytes.length + (i % 17) * 1024,
      uploadedAt: new Date(baseTime + i * 60_000).toISOString(),
      tags: [SPANISH_TAGS[i % SPANISH_TAGS.length], `Lote-${Math.floor(i / 50) + 1}`],
      notes: `Recurso sintético ${i + 1} (${w1.toLowerCase()})`,
    };
    assert.equal(isMediaAsset(asset), true, `Invalid synthetic media asset #${i}`);
    assets.push(asset);
    if (i % 10 === 0) linkedIds.push(id); // exact 10%
  }

  const episodes = Array.from({ length: 10 }, (_, idx) =>
    buildSyntheticEpisode(rng, idx + 1, {
      assetIds: idx === 0 ? linkedIds : [],
    }),
  );
  for (const ep of episodes) {
    assert.equal(isEpisode(ep), true);
  }

  const catalog = {
    version: 1,
    episodes,
    assets,
    settings: {
      startTab: 'episodes',
      assetView: 'grid',
      confirmDeletion: true,
      backupBeforeSwitch: true,
    },
  };
  assert.equal(isLibrary(catalog), true, `Generated catalog (${assetCount}) failed isLibrary() validation`);

  await fs.writeFile(path.join(dataDir, 'library.json'), JSON.stringify(catalog), { mode: 0o600 });

  return {
    catalog,
    activeEpisode: episodes[0],
    stats: {
      assetCount: assets.length,
      presentFiles,
      missingCount,
      linkedCount: linkedIds.length,
      episodeCount: episodes.length,
    },
  };
}
