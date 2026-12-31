import { randomUUID } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { DATA_DIRECTORY } from './runtimePaths.ts';
import {
  PersistenceError,
  atomicWriteFileSync,
  classifyFsError,
  registerActiveTempPath,
  syncDirectory,
  syncDirectorySync,
  unregisterActiveTempPath,
} from './atomicStorage.ts';
import { isLibrary } from '../utils/libraryCatalog.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EpisodeData, LibraryCatalog, MediaAsset } from '../types/index.ts';
import type { StudioPreset } from '../utils/studioPresets.ts';
import type { StationDocument } from './persistenceSchema.ts';

const DIRECTORY = resolve(DATA_DIRECTORY, 'media');
export const MAX_MEDIA_BYTES = 150 * 1024 * 1024;
export const MAX_MEDIA_STAT_CACHE = 256;

interface CachedMediaMeta {
  path: string;
  size: number;
  mtimeMs: number;
  etag: string;
  mime: string;
}

/** Bounded LRU-like stat metadata cache for media assets (Checkpoint 07.10 & 07.18). */
const mediaStatCache = new Map<string, CachedMediaMeta>();

export function getMediaStatCacheSize(): number {
  return mediaStatCache.size;
}

export function clearMediaStatCache(): void {
  mediaStatCache.clear();
}

export function invalidateMediaStatCache(filename: string): void {
  mediaStatCache.delete(filename);
}

const FORMATS: Record<string, { ext: string, kind: MediaAsset['type'] }> = {
  'image/png': { ext: 'png', kind: 'image' },
  'image/jpeg': { ext: 'jpg', kind: 'image' },
  'image/webp': { ext: 'webp', kind: 'image' },
  'video/mp4': { ext: 'mp4', kind: 'video' },
  'video/webm': { ext: 'webm', kind: 'video' },
  'audio/mpeg': { ext: 'mp3', kind: 'audio' },
  'audio/wav': { ext: 'wav', kind: 'audio' },
  'audio/x-wav': { ext: 'wav', kind: 'audio' },
};

export function sniffMedia(bytes: Uint8Array): string | null {
  if (bytes.length >= 8 && [137,80,78,71,13,10,26,10].every((v,i) => bytes[i] === v)) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start,end));
  if (bytes.length >= 12 && ascii(0,4) === 'RIFF' && ascii(8,12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 12 && ascii(4,8) === 'ftyp') return 'video/mp4';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'video/webm';
  if (bytes.length >= 3 && ascii(0,3) === 'ID3') return 'audio/mpeg';
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  if (bytes.length >= 12 && ascii(0,4) === 'RIFF' && ascii(8,12) === 'WAVE') return 'audio/wav';
  return null;
}

export async function uploadMedia(req: IncomingMessage): Promise<MediaAsset> {
  const mime = String(req.headers['content-type'] || '').split(';')[0].toLowerCase();
  const expected = FORMATS[mime];
  if (!expected) throw new Error('Formato no permitido. PNG, JPG, WebP, MP4, WebM, MP3 o WAV.');
  const expectedSize = Number(req.headers['content-length']);
  if (expectedSize > MAX_MEDIA_BYTES) throw new Error('Máximo 150 MB por archivo.');
  let name = 'Recurso multimedia';
  try { name = decodeURIComponent(String(req.headers['x-file-name'] || 'Recurso multimedia')); }
  catch { /* Ignore invalid filename encoding */ }
  name = name.replace(/[\\/<>\x00-\x1f]/g, '').slice(0, 180).trim() || 'Recurso multimedia';
  mkdirSync(DIRECTORY, { recursive: true });
  const id = randomUUID();
  const temp = resolve(DIRECTORY, `.${id}.partial-${process.pid}-${Date.now()}`);
  registerActiveTempPath(temp);
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(temp, 'wx', 0o600);
  } catch (err) {
    unregisterActiveTempPath(temp);
    throw classifyFsError(err, `media/${id}`);
  }
  let size = 0;
  let beginning = Buffer.alloc(0);
  let validationError: Error | null = null;
  try {
    for await (const piece of req) {
      const chunk = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      size += chunk.length;
      if (size > MAX_MEDIA_BYTES) {
        validationError = new Error('Máximo 150 MB por archivo.');
        throw validationError;
      }
      if (beginning.length < 16) beginning = Buffer.concat([beginning, chunk.subarray(0, 16 - beginning.length)]);
      let written = 0;
      while (written < chunk.length) {
        const result = await file.write(chunk, written, chunk.length - written);
        if (result.bytesWritten < 1) throw new Error('No se pudo completar la escritura del archivo.');
        written += result.bytesWritten;
      }
    }
    if (size === 0) {
      validationError = new Error('Archivo vacío.');
      throw validationError;
    }
    const realMime = sniffMedia(beginning);
    if (!realMime || FORMATS[realMime]?.ext !== expected.ext) {
      validationError = new Error('El contenido no coincide con el formato declarado.');
      throw validationError;
    }
    await file.sync();
    await file.close();
    const filename = `${id}.${expected.ext}`;
    await rename(temp, resolve(DIRECTORY, filename));
    await syncDirectory(DIRECTORY);
    mediaStatCache.delete(filename);
    return { id, name, type: expected.kind, url: `/api/station/media/${filename}`, sizeBytes: size, uploadedAt: new Date().toISOString(), tags: [] };
  } catch (err) {
    await file.close().catch(() => undefined);
    await unlink(temp).catch(() => undefined);
    if (err === validationError) throw err;
    throw classifyFsError(err, `media/${id}`);
  } finally {
    unregisterActiveTempPath(temp);
  }
}

export function mediaFile(filename: string): { path: string, size: number, mtimeMs: number, etag: string, mime: string } | null {
  if (!/^[0-9a-f-]{36}\.(png|jpg|webp|mp4|webm|mp3|wav)$/.test(filename)) return null;
  const cached = mediaStatCache.get(filename);
  const path = resolve(DIRECTORY, filename);
  if (!existsSync(path)) {
    mediaStatCache.delete(filename);
    return null;
  }
  const st = statSync(path);
  const size = st.size;
  const mtimeMs = Math.trunc(st.mtimeMs);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) {
    return cached;
  }
  const ext = filename.split('.').pop();
  const mime = Object.entries(FORMATS).find(([_,v]) => v.ext === ext)?.[0] || 'application/octet-stream';
  const entry: CachedMediaMeta = { path, size, mtimeMs, etag: `W/"${size}-${mtimeMs}"`, mime };
  mediaStatCache.set(filename, entry);
  if (mediaStatCache.size > MAX_MEDIA_STAT_CACHE) {
    const oldest = mediaStatCache.keys().next().value;
    if (oldest) mediaStatCache.delete(oldest);
  }
  return entry;
}

export function serveMedia(req: IncomingMessage, res: ServerResponse, filename: string): void {
  const item = mediaFile(filename);
  if (!item) { res.writeHead(404); res.end('Recurso no encontrado'); return; }
  const range = req.headers.range;
  // Conditional ETag validation (304 Not Modified) for non-Range requests (Checkpoint 07.15)
  const ifNoneMatch = req.headers['if-none-match'];
  if (!range && typeof ifNoneMatch === 'string' && ifNoneMatch.trim() === item.etag) {
    res.writeHead(304, {
      ETag: item.etag,
      'Cache-Control': 'private, max-age=120',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end();
    return;
  }
  let start = 0;
  let end = item.size - 1;
  if (typeof range === 'string') {
    const matched = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!matched) { res.writeHead(416, { 'Content-Range': `bytes */${item.size}` }); res.end(); return; }
    if (matched[1] === '' && matched[2] !== '') {
      const suffix = Number(matched[2]);
      start = Math.max(0, item.size - suffix);
    } else {
      start = Number(matched[1]);
      end = matched[2] ? Math.min(item.size - 1, Number(matched[2])) : end;
    }
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= item.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${item.size}` }); res.end(); return;
    }
  }
  const headers: Record<string,string|number> = {
    'Content-Type': item.mime, 'Content-Length': end - start + 1,
    'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=120',
    ETag: item.etag,
  };
  if (range) headers['Content-Range'] = `bytes ${start}-${end}/${item.size}`;
  res.writeHead(range ? 206 : 200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  const stream = createReadStream(item.path, { start, end });
  stream.on('error', () => { if (!res.headersSent) res.writeHead(500); res.end(); });
  stream.pipe(res);
}

export async function deleteMediaFile(url: string): Promise<void> {
  const file = url.split('/').pop() || '';
  const item = mediaFile(file);
  mediaStatCache.delete(file);
  if (url.startsWith('/api/station/media/') && item) await unlink(item.path);
}

// =============================================================================
// OM-16B.1 — Media reference integrity & crash-safe transactional deletion
// (H02.1 + H02.2, colocated in mediaStore.ts to preserve exact 54-file runtime)
// =============================================================================

export const LOCAL_MEDIA_PREFIX = '/api/station/media/';
export const LOCAL_MEDIA_FILENAME_RE = /^[0-9a-f-]{36}\.(png|jpg|webp|mp4|webm|mp3|wav)$/;
export const MEDIA_DELETE_TX_PREFIX = '.media-delete-tx-';
export const MEDIA_DELETE_TX_RE = /^\.media-delete-tx-[a-zA-Z0-9_-]{1,80}\.json$/;
export const MEDIA_DELETE_STAGED_RE = /^\.media-delete-staged-[a-zA-Z0-9_-]{1,80}-[0-9a-f-]{36}\.(png|jpg|webp|mp4|webm|mp3|wav)$/;

/** Explicit structured media URL keys permitted inside `config.content`; excludes all free-text fields. */
const STRUCTURED_CONTENT_MEDIA_KEYS = new Set([
  'avatar',
  'logoUrl',
  'imageUrl',
  'mediaUrl',
  'assetUrl',
]);

export type MediaReferenceCategory =
  | 'published'
  | 'draft_standard'
  | 'draft_custom'
  | 'pinned_history'
  | 'publication_history'
  | 'studio_preset'
  | 'episode_active'
  | 'episode_archived';

export interface MediaReferenceUsage {
  category: MediaReferenceCategory;
  ownerId: string;
  field: string;
}

export interface MediaReferenceContext {
  station: StationDocument | null;
  library: LibraryCatalog;
  studioPresets: StudioPreset[];
}

export interface MediaDeleteJournal {
  version: 1;
  opId: string;
  assetId: string;
  url: string;
  filename: string;
  stagedFilename: string;
  createdAt: string;
}

export interface SafeMediaDeleteHooks {
  /** Deterministic test hook invoked after staging the physical file and BEFORE committing library.json. */
  beforeCatalogCommit?: (tx: MediaDeleteJournal) => Promise<void> | void;
  /** Deterministic test hook invoked AFTER committing library.json and BEFORE unlinking staged file / journal. */
  afterCatalogCommit?: (tx: MediaDeleteJournal) => Promise<void> | void;
}

export interface MediaDeleteRecoveryResult {
  recoveredCount: number;
  rolledBack: string[];
  rolledForward: string[];
  skipped: string[];
  errors: string[];
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Extracts the validated `<uuid>.<ext>` filename from a strict canonical local `/api/station/media/<uuid>.<ext>` URL.
 * Rejects path traversal, query strings, fragments, external URLs, and static system assets like `/assets/stdq-logo-oficial.png`.
 */
export function extractLocalMediaFilename(url: unknown): string | null {
  const normalized = asNonEmptyString(url);
  if (!normalized || !normalized.startsWith(LOCAL_MEDIA_PREFIX)) return null;
  const remainder = normalized.slice(LOCAL_MEDIA_PREFIX.length);
  if (!LOCAL_MEDIA_FILENAME_RE.test(remainder)) return null;
  return remainder;
}

/**
 * Resolves a structured local media reference (including query parameters like `?v=2` and/or
 * fragments like `#top`) to its canonical `/api/station/media/<uuid>.<ext>` identity and filename.
 * Rejects external domains, protocol-relative URLs, path traversal, percent-encoded paths,
 * similar prefixes (`/api/station/media-other/...`), and non-UUID filenames.
 */
export function resolveLocalMediaReference(url: unknown): { canonicalUrl: string; filename: string } | null {
  const normalized = asNonEmptyString(url);
  if (!normalized || !normalized.startsWith(LOCAL_MEDIA_PREFIX)) return null;
  if (normalized.startsWith('//') || normalized.includes('\\')) return null;
  const pathPart = normalized.split(/[?#]/, 1)[0];
  if (!pathPart.startsWith(LOCAL_MEDIA_PREFIX) || pathPart.includes('..') || pathPart.includes('%')) return null;
  const remainder = pathPart.slice(LOCAL_MEDIA_PREFIX.length);
  if (!LOCAL_MEDIA_FILENAME_RE.test(remainder)) return null;
  return {
    canonicalUrl: `${LOCAL_MEDIA_PREFIX}${remainder}`,
    filename: remainder,
  };
}

/**
 * Returns the canonical comparison key for a structured media URL reference:
 * - Local media URLs (`/api/station/media/<uuid>.<ext>[?query][#hash]`) normalize to `/api/station/media/<uuid>.<ext>`.
 * - Non-local / static asset URLs (e.g. `/assets/stdq-logo-oficial.png`) compare verbatim.
 */
export function canonicalMediaRefKey(url: unknown): string | null {
  const localRef = resolveLocalMediaReference(url);
  if (localRef) return localRef.canonicalUrl;
  return asNonEmptyString(url);
}

/**
 * Resolves the authoritative comparable target identity of a catalog asset entry for delete-time
 * memory-vs-disk coherence verification (OM-16B.1 Closure):
 * - Reuses `resolveLocalMediaReference()` for `/api/station/media/...` so query/fragment variants
 *   map to the same canonical local file while malformed/traversal/non-UUID local paths return `null` (unverifiable).
 * - Preserves non-local / system URL comparison via `canonicalMediaRefKey()` without expanding physical delete scope.
 */
export function resolveComparableAssetTargetKey(url: unknown): string | null {
  const normalized = asNonEmptyString(url);
  if (!normalized) return null;
  if (normalized.startsWith(LOCAL_MEDIA_PREFIX)) {
    return resolveLocalMediaReference(normalized)?.canonicalUrl ?? null;
  }
  return canonicalMediaRefKey(normalized);
}

/**
 * Extracts exact structured media URL references from an EditorialComponentConfig (or preset composition).
 * Never inspects free-text fields (name, headline, subtitle, title, quote, text, notes, label, tags, etc.).
 */
export function extractGraphicMediaUrls(config: unknown): Array<{ url: string; field: string }> {
  const refs: Array<{ url: string; field: string }> = [];
  if (!config || typeof config !== 'object' || Array.isArray(config)) return refs;
  const c = config as Record<string, unknown>;

  if (c.branding && typeof c.branding === 'object' && !Array.isArray(c.branding)) {
    const url = asNonEmptyString((c.branding as Record<string, unknown>).assetUrl);
    if (url) refs.push({ url, field: 'branding.assetUrl' });
  }
  if (c.glyph && typeof c.glyph === 'object' && !Array.isArray(c.glyph)) {
    const url = asNonEmptyString((c.glyph as Record<string, unknown>).assetUrl);
    if (url) refs.push({ url, field: 'glyph.assetUrl' });
  }
  if (Array.isArray(c.layers)) {
    for (let idx = 0; idx < c.layers.length; idx += 1) {
      const layer = c.layers[idx];
      if (!layer || typeof layer !== 'object' || Array.isArray(layer)) continue;
      const url = asNonEmptyString((layer as Record<string, unknown>).assetUrl);
      if (url) {
        const layerId = asNonEmptyString((layer as Record<string, unknown>).id) ?? String(idx);
        refs.push({ url, field: `layers[${layerId}].assetUrl` });
      }
    }
  }
  // Legacy / compatibility custom logo field verified by existing Broadcast Guardian tests
  const customLogo = asNonEmptyString(c.customLogoUrl);
  if (customLogo) {
    refs.push({ url: customLogo, field: 'customLogoUrl' });
  }
  if (c.content && typeof c.content === 'object' && !Array.isArray(c.content)) {
    for (const [key, val] of Object.entries(c.content as Record<string, unknown>)) {
      if (!STRUCTURED_CONTENT_MEDIA_KEYS.has(key)) continue;
      const url = asNonEmptyString(val);
      if (url) refs.push({ url, field: `content.${key}` });
    }
  }
  return refs;
}

function collectMapLocalMediaCanonicalUrls(map: unknown): Set<string> {
  const urls = new Set<string>();
  if (!map || typeof map !== 'object' || Array.isArray(map)) return urls;
  for (const cfg of Object.values(map as Record<string, unknown>)) {
    for (const ref of extractGraphicMediaUrls(cfg)) {
      const resolved = resolveLocalMediaReference(ref.url);
      if (resolved) urls.add(resolved.canonicalUrl);
    }
  }
  return urls;
}

function collectEpisodeLocalMediaCanonicalUrls(episode: unknown): Set<string> {
  const urls = new Set<string>();
  if (!episode || typeof episode !== 'object' || Array.isArray(episode)) return urls;
  const hosts = (episode as Record<string, unknown>).hosts;
  if (Array.isArray(hosts)) {
    for (const host of hosts) {
      if (!host || typeof host !== 'object' || Array.isArray(host)) continue;
      const resolved = resolveLocalMediaReference((host as Record<string, unknown>).avatar);
      if (resolved) urls.add(resolved.canonicalUrl);
    }
  }
  return urls;
}

function collectEpisodeAssetIds(episode: unknown): Set<string> {
  const ids = new Set<string>();
  if (!episode || typeof episode !== 'object' || Array.isArray(episode)) return ids;
  const raw = (episode as Record<string, unknown>).assetIds;
  if (Array.isArray(raw)) {
    for (const id of raw) {
      const normalized = asNonEmptyString(id);
      if (normalized) ids.add(normalized);
    }
  }
  return ids;
}

/**
 * Finds all real structured references to a given catalog asset across station, library, and studio presets.
 * Compares canonical local media identity (honoring `?query` and `#fragment` variants on the exact local route
 * without matching free text, similar routes, or external domains) and exact ID equality for episode assetIds.
 */
export function findAssetReferences(
  asset: Pick<MediaAsset, 'id' | 'url'>,
  context: MediaReferenceContext,
): MediaReferenceUsage[] {
  const usages: MediaReferenceUsage[] = [];
  const targetId = asNonEmptyString(asset.id);
  const targetKey = canonicalMediaRefKey(asset.url);
  if (!targetId) return usages;

  const { station, library, studioPresets } = context;

  const scanGraphicRecord = (
    record: unknown,
    category: MediaReferenceCategory,
  ) => {
    if (!targetKey || !record || typeof record !== 'object' || Array.isArray(record)) return;
    for (const [ownerId, cfg] of Object.entries(record as Record<string, unknown>)) {
      for (const ref of extractGraphicMediaUrls(cfg)) {
        if (canonicalMediaRefKey(ref.url) === targetKey) {
          usages.push({ category, ownerId, field: ref.field });
        }
      }
    }
  };

  if (station) {
    // 1. Published graphics
    scanGraphicRecord(station.components, 'published');
    scanGraphicRecord(station.customComponents, 'published');
    // 2. Standard drafts
    scanGraphicRecord(station.draftComponents, 'draft_standard');
    // 3. Custom drafts
    scanGraphicRecord(station.draftCustomComponents, 'draft_custom');

    // 4. Publication history (pinned and recent revisions)
    const history = (station as Record<string, unknown>).publicationHistory;
    if (targetKey && history && typeof history === 'object' && !Array.isArray(history)) {
      for (const [slotId, timeline] of Object.entries(history as Record<string, unknown>)) {
        if (!timeline || typeof timeline !== 'object' || Array.isArray(timeline)) continue;
        const revisions = (timeline as Record<string, unknown>).revisions;
        if (!Array.isArray(revisions)) continue;
        for (const rev of revisions) {
          if (!rev || typeof rev !== 'object' || Array.isArray(rev)) continue;
          const r = rev as Record<string, unknown>;
          const version = typeof r.version === 'number' ? r.version : 'unknown';
          const category: MediaReferenceCategory = r.pinned === true ? 'pinned_history' : 'publication_history';
          for (const ref of extractGraphicMediaUrls(r.config)) {
            if (canonicalMediaRefKey(ref.url) === targetKey) {
              usages.push({ category, ownerId: `${slotId}@v${version}`, field: ref.field });
            }
          }
        }
      }
    }

    // 6a. Active episode on station.json
    const stationEp = station.episode as EpisodeData | undefined;
    if (stationEp && typeof stationEp === 'object') {
      const epId = asNonEmptyString(stationEp.id) ?? 'station.episode';
      if (Array.isArray(stationEp.assetIds) && stationEp.assetIds.includes(targetId)) {
        usages.push({ category: 'episode_active', ownerId: `station:${epId}`, field: 'episode.assetIds' });
      }
      if (targetKey && Array.isArray(stationEp.hosts)) {
        for (const host of stationEp.hosts) {
          if (host && canonicalMediaRefKey(host.avatar) === targetKey) {
            usages.push({ category: 'episode_active', ownerId: `station:${epId}`, field: `episode.hosts[${host.id || 'host'}].avatar` });
          }
        }
      }
    }
  }

  // 5. Studio presets / reusable compositions
  if (targetKey && Array.isArray(studioPresets)) {
    for (const preset of studioPresets) {
      if (!preset || typeof preset !== 'object') continue;
      for (const ref of extractGraphicMediaUrls(preset.composition)) {
        if (canonicalMediaRefKey(ref.url) === targetKey) {
          usages.push({ category: 'studio_preset', ownerId: preset.id, field: `composition.${ref.field}` });
        }
      }
    }
  }

  // 6b & 7. Library episodes (active vs archived/non-active episodes in catalog)
  const activeStationEpisodeId = asNonEmptyString((station?.episode as EpisodeData | undefined)?.id);
  if (library && Array.isArray(library.episodes)) {
    for (const ep of library.episodes) {
      if (!ep || typeof ep !== 'object') continue;
      const category: MediaReferenceCategory =
        activeStationEpisodeId && ep.id === activeStationEpisodeId
          ? 'episode_active'
          : 'episode_archived';
      if (Array.isArray(ep.assetIds) && ep.assetIds.includes(targetId)) {
        usages.push({ category, ownerId: `library:${ep.id}`, field: 'episode.assetIds' });
      }
      if (targetKey && Array.isArray(ep.hosts)) {
        for (const host of ep.hosts) {
          if (host && canonicalMediaRefKey(host.avatar) === targetKey) {
            usages.push({ category, ownerId: `library:${ep.id}`, field: `episode.hosts[${host.id || 'host'}].avatar` });
          }
        }
      }
    }
  }

  return usages;
}

/**
 * Counts how many OTHER distinct catalog entries share the same canonical media URL.
 * When > 0, deleting `assetId` removes only its catalog row and preserves the shared physical file.
 */
export function countOtherCatalogEntriesWithUrl(
  library: LibraryCatalog,
  assetId: string,
  url: string,
): number {
  const targetKey = canonicalMediaRefKey(url);
  if (!targetKey || !library || !Array.isArray(library.assets)) return 0;
  let count = 0;
  for (const entry of library.assets) {
    if (entry.id !== assetId && canonicalMediaRefKey(entry.url) === targetKey) {
      count += 1;
    }
  }
  return count;
}

/**
 * Throws a structured 409 PersistenceError if `asset` has any active or recoverable references.
 * Preserves existing `MEDIA_IN_USE_PUBLISHED` code when referenced by published graphics.
 */
export function assertAssetDeletable(
  asset: Pick<MediaAsset, 'id' | 'url'>,
  context: MediaReferenceContext,
): void {
  const usages = findAssetReferences(asset, context);
  if (usages.length === 0) return;

  const categories = Array.from(new Set(usages.map(u => u.category)));
  const isPublished = categories.includes('published');
  if (isPublished) {
    throw new PersistenceError(
      'MEDIA_IN_USE_PUBLISHED',
      'No se puede eliminar un recurso multimedia referenciado por una gráfica publicada.',
      409,
      { categories, usages },
    );
  }
  throw new PersistenceError(
    'MEDIA_IN_USE',
    'No se puede eliminar un recurso multimedia porque sigue referenciado en borradores, historial, estilos o episodios.',
    409,
    { categories, usages },
  );
}

function isLocalMediaUrlAvailable(url: string, library: LibraryCatalog, dataDir: string): boolean {
  const localRef = resolveLocalMediaReference(url);
  if (!localRef) return true;
  const hasCatalogEntry = library.assets.some(a => canonicalMediaRefKey(a.url) === localRef.canonicalUrl);
  if (!hasCatalogEntry) return false;
  return existsSync(resolve(dataDir, 'media', localRef.filename));
}

function isCatalogAssetIdAvailable(assetId: string, library: LibraryCatalog, dataDir: string): boolean {
  const entry = library.assets.find(a => a.id === assetId);
  if (!entry) return false;
  const localRef = resolveLocalMediaReference(entry.url);
  if (localRef && !existsSync(resolve(dataDir, 'media', localRef.filename))) return false;
  return true;
}

/**
 * Validates `POST /api/station/library` (`asset.save`) to prevent late metadata re-introduction
 * of a deleted local media resource (which would otherwise resurrect an `isMissing=true` ghost).
 * Preserves normal metadata editing, shared physical files, aliases of existing files, and
 * editing metadata of already-cataloged historically missing entries without changing their URL.
 */
export function validateAssetSave(params: {
  asset: MediaAsset;
  library: LibraryCatalog;
  dataDir: string;
}): void {
  const { asset, library, dataDir } = params;
  const localRef = resolveLocalMediaReference(asset.url);
  if (!localRef) return;

  const physicalExists = existsSync(resolve(dataDir, 'media', localRef.filename));
  if (physicalExists) return;

  const existing = library.assets.find(a => a.id === asset.id);
  if (!existing || canonicalMediaRefKey(existing.url) !== localRef.canonicalUrl) {
    throw new PersistenceError(
      'MEDIA_REFERENCE_NOT_FOUND',
      'No se puede guardar un recurso multimedia eliminado o cuyo archivo físico ya no existe.',
      409,
      { assetId: asset.id, url: asset.url },
    );
  }
}

/**
 * Validates ONLY newly introduced local media URLs (including query/fragment variants) and
 * episode asset IDs in a station PATCH. Existing historical broken references (including when
 * switching to an already-saved episode) are never rejected so unrelated writes are never blocked.
 */
export function validateNewlyIntroducedStationPatchRefs(params: {
  previous: StationDocument | null;
  patch: Record<string, unknown>;
  getLibrary: () => LibraryCatalog;
  dataDir: string;
}): void {
  const { previous, patch, getLibrary, dataDir } = params;
  const newlyIntroducedLocalUrls = new Set<string>();
  const candidateEpisodeAssetIds = new Set<string>();

  const diffGraphicMap = (nextMap: unknown, prevMap: unknown) => {
    if (nextMap === undefined) return;
    const prevUrls = collectMapLocalMediaCanonicalUrls(prevMap);
    for (const canonicalUrl of collectMapLocalMediaCanonicalUrls(nextMap)) {
      if (!prevUrls.has(canonicalUrl)) {
        newlyIntroducedLocalUrls.add(canonicalUrl);
      }
    }
  };

  diffGraphicMap(patch.draftComponents, previous?.draftComponents);
  diffGraphicMap(patch.draftCustomComponents, previous?.draftCustomComponents);
  diffGraphicMap(patch.components, previous?.components);
  diffGraphicMap(patch.customComponents, previous?.customComponents);

  let patchEpisodeId: string | null = null;
  if (patch.episode !== undefined) {
    patchEpisodeId = asNonEmptyString((patch.episode as Record<string, unknown>)?.id);
    const prevEp = previous?.episode;
    const prevEpUrls = collectEpisodeLocalMediaCanonicalUrls(prevEp);
    for (const canonicalUrl of collectEpisodeLocalMediaCanonicalUrls(patch.episode)) {
      if (!prevEpUrls.has(canonicalUrl)) {
        newlyIntroducedLocalUrls.add(canonicalUrl);
      }
    }
    const prevStationEpIds = collectEpisodeAssetIds(prevEp);
    for (const id of collectEpisodeAssetIds(patch.episode)) {
      if (!prevStationEpIds.has(id)) {
        candidateEpisodeAssetIds.add(id);
      }
    }
  }

  if (newlyIntroducedLocalUrls.size === 0 && candidateEpisodeAssetIds.size === 0) return;

  let library: LibraryCatalog;
  try {
    library = getLibrary();
  } catch {
    throw new PersistenceError(
      'MEDIA_REFERENCE_STATE_UNKNOWN',
      'No se puede verificar la disponibilidad de los recursos multimedia referenciados porque el catálogo no es legible.',
      409,
    );
  }

  const savedEpisode = patchEpisodeId
    ? library.episodes.find(e => e.id === patchEpisodeId)
    : undefined;
  const savedEpisodeIds = collectEpisodeAssetIds(savedEpisode);
  const savedEpisodeUrls = collectEpisodeLocalMediaCanonicalUrls(savedEpisode);

  const missingRefs: Array<{ kind: 'url' | 'assetId'; value: string }> = [];
  for (const url of newlyIntroducedLocalUrls) {
    if (savedEpisodeUrls.has(url)) continue;
    if (!isLocalMediaUrlAvailable(url, library, dataDir)) {
      missingRefs.push({ kind: 'url', value: url });
    }
  }
  for (const id of candidateEpisodeAssetIds) {
    if (savedEpisodeIds.has(id)) continue;
    if (!isCatalogAssetIdAvailable(id, library, dataDir)) {
      missingRefs.push({ kind: 'assetId', value: id });
    }
  }

  if (missingRefs.length > 0) {
    throw new PersistenceError(
      'MEDIA_REFERENCE_NOT_FOUND',
      'No se puede guardar una referencia a un recurso multimedia eliminado o inexistente.',
      409,
      { missingRefs },
    );
  }
}

/**
 * Validates ONLY newly introduced assetIds and local media URLs on `POST /api/station/library` (`episode.save`).
 */
export function validateNewlyIntroducedEpisodeSaveRefs(params: {
  episode: EpisodeData;
  library: LibraryCatalog;
  station: StationDocument | null;
  dataDir: string;
}): void {
  const { episode, library, station, dataDir } = params;
  const existingLibEp = library.episodes.find(e => e.id === episode.id);
  const existingStationEp =
    (station?.episode as EpisodeData | undefined)?.id === episode.id
      ? station?.episode
      : undefined;

  const existingIds = new Set<string>([
    ...collectEpisodeAssetIds(existingLibEp),
    ...collectEpisodeAssetIds(existingStationEp),
  ]);
  const existingUrls = new Set<string>([
    ...collectEpisodeLocalMediaCanonicalUrls(existingLibEp),
    ...collectEpisodeLocalMediaCanonicalUrls(existingStationEp),
  ]);

  const missingRefs: Array<{ kind: 'url' | 'assetId'; value: string }> = [];
  for (const id of collectEpisodeAssetIds(episode)) {
    if (existingIds.has(id)) continue;
    if (!isCatalogAssetIdAvailable(id, library, dataDir)) {
      missingRefs.push({ kind: 'assetId', value: id });
    }
  }
  for (const canonicalUrl of collectEpisodeLocalMediaCanonicalUrls(episode)) {
    if (existingUrls.has(canonicalUrl)) continue;
    if (!isLocalMediaUrlAvailable(canonicalUrl, library, dataDir)) {
      missingRefs.push({ kind: 'url', value: canonicalUrl });
    }
  }

  if (missingRefs.length > 0) {
    throw new PersistenceError(
      'MEDIA_REFERENCE_NOT_FOUND',
      'No se puede vincular al episodio un recurso multimedia eliminado o inexistente.',
      409,
      { missingRefs },
    );
  }
}

/**
 * Validates ONLY newly introduced local media URLs on `POST /api/station/studio-presets` (`save`).
 */
export function validateNewlyIntroducedPresetSaveRefs(params: {
  preset: StudioPreset;
  existingPresets: StudioPreset[];
  getLibrary: () => LibraryCatalog;
  dataDir: string;
}): void {
  const { preset, existingPresets, getLibrary, dataDir } = params;
  const prevPreset = existingPresets.find(p => p.id === preset.id);
  const prevUrls = new Set<string>();
  for (const ref of extractGraphicMediaUrls(prevPreset?.composition)) {
    const resolved = resolveLocalMediaReference(ref.url);
    if (resolved) prevUrls.add(resolved.canonicalUrl);
  }
  const newlyIntroducedLocalUrls = new Set<string>();
  for (const ref of extractGraphicMediaUrls(preset.composition)) {
    const resolved = resolveLocalMediaReference(ref.url);
    if (resolved && !prevUrls.has(resolved.canonicalUrl)) {
      newlyIntroducedLocalUrls.add(resolved.canonicalUrl);
    }
  }
  if (newlyIntroducedLocalUrls.size === 0) return;

  let library: LibraryCatalog;
  try {
    library = getLibrary();
  } catch {
    throw new PersistenceError(
      'MEDIA_REFERENCE_STATE_UNKNOWN',
      'No se puede verificar la disponibilidad de los recursos del estilo porque el catálogo no es legible.',
      409,
    );
  }

  const missingRefs: Array<{ kind: 'url'; value: string }> = [];
  for (const url of newlyIntroducedLocalUrls) {
    if (!isLocalMediaUrlAvailable(url, library, dataDir)) {
      missingRefs.push({ kind: 'url', value: url });
    }
  }
  if (missingRefs.length > 0) {
    throw new PersistenceError(
      'MEDIA_REFERENCE_NOT_FOUND',
      'No se puede guardar un estilo con un recurso multimedia eliminado o inexistente.',
      409,
      { missingRefs },
    );
  }
}

/**
 * Executes crash-safe two-phase staged deletion of a media asset inside the serialized write queue.
 *
 * Commit point: atomic write of `library.json` via `commitCatalogDelete(asset.id)`.
 * - Before commit: original file is safely staged (`renameSync`) and journaled; any failure rolls back
 *   the original file immediately and removes the journal so disk + catalog stay 100% consistent.
 * - After commit: staged file and journal are removed; if interrupted by crash before cleanup completes,
 *   `recoverPendingMediaDeletes()` rolls forward idempotently on restart.
 */
export async function executeSafeMediaDelete(params: {
  dataDir: string;
  asset: MediaAsset;
  station: StationDocument | null;
  library: LibraryCatalog;
  studioPresets: StudioPreset[];
  secondaryStations?: Array<StationDocument | null>;
  secondaryLibraries?: Array<LibraryCatalog | null>;
  commitCatalogDelete: (assetId: string) => LibraryCatalog;
  hooks?: SafeMediaDeleteHooks;
}): Promise<LibraryCatalog> {
  const {
    dataDir,
    asset,
    station,
    library,
    studioPresets,
    secondaryStations = [],
    secondaryLibraries = [],
    commitCatalogDelete,
    hooks,
  } = params;

  assertAssetDeletable(asset, { station, library, studioPresets });
  for (const secStation of secondaryStations) {
    if (secStation) {
      assertAssetDeletable(asset, { station: secStation, library, studioPresets });
    }
  }
  for (const secLibrary of secondaryLibraries) {
    if (secLibrary) {
      assertAssetDeletable(asset, { station, library: secLibrary, studioPresets });
    }
  }

  const filename = extractLocalMediaFilename(asset.url);
  const mediaDir = resolve(dataDir, 'media');
  const origPath = filename ? resolve(mediaDir, filename) : null;
  const allLibraries = [library, ...secondaryLibraries.filter((l): l is LibraryCatalog => Boolean(l))];
  const sharedEntries = Math.max(
    ...allLibraries.map(lib => countOtherCatalogEntriesWithUrl(lib, asset.id, asset.url)),
  );
  const shouldUnlinkPhysical = Boolean(
    filename
    && origPath
    && sharedEntries === 0
    && existsSync(origPath),
  );

  if (!shouldUnlinkPhysical || !filename || !origPath) {
    return commitCatalogDelete(asset.id);
  }

  const opId = randomUUID().replace(/-/g, '').slice(0, 16);
  const stagedFilename = `.media-delete-staged-${opId}-${filename}`;
  const stagedPath = resolve(mediaDir, stagedFilename);
  const journalPath = resolve(mediaDir, `${MEDIA_DELETE_TX_PREFIX}${opId}.json`);
  const tx: MediaDeleteJournal = {
    version: 1,
    opId,
    assetId: asset.id,
    url: asset.url,
    filename,
    stagedFilename,
    createdAt: new Date().toISOString(),
  };

  atomicWriteFileSync(journalPath, JSON.stringify(tx), { mode: 0o600, tag: 'tmp' });

  try {
    renameSync(origPath, stagedPath);
    syncDirectorySync(mediaDir);
    invalidateMediaStatCache(filename);
  } catch (err) {
    try { rmSync(journalPath, { force: true }); } catch { /* ignore */ }
    throw classifyFsError(err, `media/${filename}`);
  }

  let updatedLibrary: LibraryCatalog;
  try {
    if (hooks?.beforeCatalogCommit) {
      await hooks.beforeCatalogCommit(tx);
    }
    updatedLibrary = commitCatalogDelete(asset.id);
  } catch (err) {
    try {
      if (existsSync(stagedPath) && !existsSync(origPath)) {
        renameSync(stagedPath, origPath);
      }
      syncDirectorySync(mediaDir);
      invalidateMediaStatCache(filename);
      rmSync(journalPath, { force: true });
      syncDirectorySync(mediaDir);
    } catch {
      // Leave journal + staged file intact so startup recovery can still restore pre-commit state.
    }
    throw err;
  }

  if (hooks?.afterCatalogCommit) {
    await hooks.afterCatalogCommit(tx);
  }

  try {
    if (existsSync(stagedPath)) {
      rmSync(stagedPath, { force: true });
    }
    syncDirectorySync(mediaDir);
    rmSync(journalPath, { force: true });
    syncDirectorySync(mediaDir);
    invalidateMediaStatCache(filename);
  } catch {
    // Non-fatal post-commit cleanup error; startup recovery will complete idempotently.
  }

  return updatedLibrary;
}

function isValidMediaDeleteJournal(value: unknown): value is MediaDeleteJournal {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const j = value as Record<string, unknown>;
  return (
    j.version === 1
    && typeof j.opId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(j.opId)
    && typeof j.assetId === 'string' && j.assetId.length > 0 && j.assetId.length <= 160
    && typeof j.url === 'string' && extractLocalMediaFilename(j.url) === j.filename
    && typeof j.filename === 'string' && LOCAL_MEDIA_FILENAME_RE.test(j.filename)
    && typeof j.stagedFilename === 'string' && MEDIA_DELETE_STAGED_RE.test(j.stagedFilename)
  );
}

/**
 * Startup idempotent recovery for interrupted two-phase media deletions.
 * Inspects `media/.media-delete-tx-*.json` journals against authoritative `library.json`:
 * - Asset STILL present in `library.json` (interrupted PRE-COMMIT) -> restores original file from staged path.
 * - Asset ABSENT from `library.json` (interrupted POST-COMMIT) -> completes removal of staged file.
 * Does NOT touch `.partial-*`, `.logo-tmp-*`, or any unrelated files (those belong to OM-16B.2).
 */
export function recoverPendingMediaDeletes(dataDir: string): MediaDeleteRecoveryResult {
  const result: MediaDeleteRecoveryResult = {
    recoveredCount: 0,
    rolledBack: [],
    rolledForward: [],
    skipped: [],
    errors: [],
  };
  const mediaDir = resolve(dataDir, 'media');
  if (!existsSync(mediaDir)) return result;

  let entries: string[];
  try {
    entries = readdirSync(mediaDir).filter(name => MEDIA_DELETE_TX_RE.test(name)).sort();
  } catch (err: any) {
    result.errors.push(`No se pudo inspeccionar media/: ${err?.message || String(err)}`);
    return result;
  }
  if (entries.length === 0) return result;

  const libraryFile = resolve(dataDir, 'library.json');
  let library: LibraryCatalog;
  try {
    if (!existsSync(libraryFile)) {
      result.skipped.push(...entries);
      return result;
    }
    const parsed = JSON.parse(readFileSync(libraryFile, 'utf8'));
    if (!isLibrary(parsed)) {
      result.errors.push('library.json tiene estructura inválida; recuperación de bajas suspendida sin borrar archivos.');
      result.skipped.push(...entries);
      return result;
    }
    library = parsed;
  } catch (err: any) {
    result.errors.push(`library.json ilegible durante recuperación de bajas: ${err?.message || String(err)}`);
    result.skipped.push(...entries);
    return result;
  }

  for (const journalName of entries) {
    const journalPath = resolve(mediaDir, journalName);
    let tx: unknown;
    try {
      tx = JSON.parse(readFileSync(journalPath, 'utf8'));
    } catch (err: any) {
      result.errors.push(`Journal ilegible ${journalName}: ${err?.message || String(err)}`);
      result.skipped.push(journalName);
      continue;
    }
    if (!isValidMediaDeleteJournal(tx)) {
      result.errors.push(`Journal con formato inválido ${journalName}; se conserva sin tocar archivos.`);
      result.skipped.push(journalName);
      continue;
    }

    const origPath = resolve(mediaDir, tx.filename);
    const stagedPath = resolve(mediaDir, tx.stagedFilename);
    const stillInCatalog = library.assets.some(a => a.id === tx.assetId);

    try {
      if (stillInCatalog) {
        if (existsSync(stagedPath)) {
          if (!existsSync(origPath)) {
            renameSync(stagedPath, origPath);
          } else {
            rmSync(stagedPath, { force: true });
          }
        }
        syncDirectorySync(mediaDir);
        rmSync(journalPath, { force: true });
        syncDirectorySync(mediaDir);
        invalidateMediaStatCache(tx.filename);
        result.rolledBack.push(tx.opId);
        result.recoveredCount += 1;
      } else {
        if (existsSync(stagedPath)) {
          rmSync(stagedPath, { force: true });
        }
        const sharedByAnother = library.assets.some(a => asNonEmptyString(a.url) === tx.url);
        if (!sharedByAnother && existsSync(origPath)) {
          rmSync(origPath, { force: true });
        }
        syncDirectorySync(mediaDir);
        rmSync(journalPath, { force: true });
        syncDirectorySync(mediaDir);
        invalidateMediaStatCache(tx.filename);
        result.rolledForward.push(tx.opId);
        result.recoveredCount += 1;
      }
    } catch (err: any) {
      result.errors.push(`Error recuperando ${journalName}: ${err?.message || String(err)}`);
      result.skipped.push(journalName);
    }
  }

  return result;
}
