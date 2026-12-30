/**
 * OBS MASTER V10 — OM-16A.2 Read-Only ESM Resolve/Load Hook for Bundler-Style TS Imports.
 * Allows Node `--experimental-strip-types` to import unmodified Vite/TS modules
 * such as `src/services/storage.ts` (which use extensionless `./foo` or value-style
 * `import { Type } from '../types'`) without altering any production source file.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (
      (specifier.startsWith('./') || specifier.startsWith('../'))
      && context.parentURL?.startsWith('file://')
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(candidate)) {
          return nextResolve(pathToFileURL(candidate).href, context);
        }
      }
    }
    throw err;
  }
}

export async function load(url, context, nextLoad) {
  if (url.endsWith('/src/types/index.ts')) {
    const filePath = fileURLToPath(url);
    const source = fs.readFileSync(filePath, 'utf8');
    const names = new Set();
    for (const m of source.matchAll(/^\s*export\s+(?:type|interface)\s+([A-Za-z0-9_]+)/gm)) {
      names.add(m[1]);
    }
    const stub = Array.from(names).map((n) => `export const ${n} = undefined;`).join('\n') + '\n';
    return { format: 'module', shortCircuit: true, source: stub };
  }
  return nextLoad(url, context);
}
