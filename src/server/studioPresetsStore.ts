import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DATA_DIRECTORY } from './runtimePaths.ts';
import { validStudioPreset, MAX_STUDIO_PRESETS, type StudioPreset } from '../utils/studioPresets.ts';
import { atomicWriteFileSync } from './atomicStorage.ts';

/** Tracks roots where `studio-presets.json` has been observed or persisted in this session (OM-16B.1-R2.3). */
const persistedRoots = new Set<string>();

export function resetStudioPresetsTracking(root?: string): void {
  if (root) persistedRoots.delete(resolve(root));
  else persistedRoots.clear();
}

export function readStudioPresets(root = DATA_DIRECTORY): StudioPreset[] {
  const resolvedRoot = resolve(root);
  const file = resolve(resolvedRoot, 'studio-presets.json');
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(parsed) || parsed.length > MAX_STUDIO_PRESETS || !parsed.every(validStudioPreset))
    throw new Error('La biblioteca de estilos requiere reparación. Conservamos el archivo original.');
  persistedRoots.add(resolvedRoot);
  return parsed;
}

/**
 * Authoritative read used exclusively inside serialized destructive media deletion paths (OM-16B.1-R2.3).
 * - Distinguishes a brand-new station without styles (`!persistedRoots.has(root)` -> `[]`)
 *   and legitimate deletion of the last preset (`existsSync(file)` with `[]` -> `[]`)
 *   from unexpected disappearance of a previously known `studio-presets.json` (throws -> fail-closed 409).
 * - Adds zero extra disk I/O to ordinary editor events.
 */
export function readStudioPresetsForDeleteCheck(root = DATA_DIRECTORY): StudioPreset[] {
  const resolvedRoot = resolve(root);
  const file = resolve(resolvedRoot, 'studio-presets.json');
  if (!existsSync(file)) {
    if (persistedRoots.has(resolvedRoot)) {
      throw new Error('studio-presets.json desapareció inesperadamente del disco. Operación destructiva bloqueada.');
    }
    return [];
  }
  return readStudioPresets(resolvedRoot);
}

export function mutateStudioPresets(action: unknown, root = DATA_DIRECTORY): StudioPreset[] {
  if (!action || typeof action !== 'object' || Array.isArray(action)) throw new Error('Acción inválida');
  const a = action as { action?: string; preset?: unknown; id?: unknown };
  const resolvedRoot = resolve(root);
  const before = readStudioPresets(resolvedRoot);
  let after: StudioPreset[];
  if (a.action === 'save') {
    if (!validStudioPreset(a.preset)) throw new Error('Estilo o composición inválidos');
    const preset = a.preset;
    after = [...before.filter(p => p.id !== preset.id), preset];
  } else if (a.action === 'delete') {
    if (typeof a.id !== 'string' || !/^[a-zA-Z0-9_-]{6,90}$/.test(a.id)) throw new Error('Identificador inválido');
    after = before.filter(p => p.id !== a.id);
  } else throw new Error('Acción desconocida');
  if (after.length > MAX_STUDIO_PRESETS) throw new Error('Límite de 100 estilos alcanzado');
  const file = resolve(resolvedRoot, 'studio-presets.json');
  atomicWriteFileSync(file, JSON.stringify(after, null, 2), { mode: 0o600, tag: 'tmp' });
  persistedRoots.add(resolvedRoot);
  return after;
}
