#!/usr/bin/env node
// OBS MASTER — Zero-dependency CycloneDX 1.5 JSON SBOM generator (01C).
// Emits separate SBOMs for development, packaging, and distribution payloads.
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function sriToCdxHash(integrity) {
  if (!integrity || !integrity.startsWith('sha512-')) return [];
  const hex = Buffer.from(integrity.slice('sha512-'.length), 'base64').toString('hex');
  return [{ alg: 'SHA-512', content: hex }];
}

function makePurl(name, version) {
  if (name.startsWith('@')) {
    const [scope, pkg] = name.split('/');
    return `pkg:npm/${encodeURIComponent(scope)}/${pkg}@${version}`;
  }
  return `pkg:npm/${name}@${version}`;
}

function lockToComponents(lock) {
  const seen = new Map();
  for (const [pkgPath, entry] of Object.entries(lock.packages || {})) {
    if (!pkgPath) continue;
    const name = entry.name || pkgPath.split('node_modules/').pop();
    const version = entry.version;
    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    const comp = {
      type: 'library',
      name,
      version,
      purl: makePurl(name, version),
      hashes: sriToCdxHash(entry.integrity),
      properties: [
        { name: 'obs-master:lock-path', value: pkgPath },
        { name: 'obs-master:dev', value: String(Boolean(entry.dev)) },
        { name: 'obs-master:optional', value: String(Boolean(entry.optional)) },
        { name: 'obs-master:has-install-script', value: String(Boolean(entry.hasInstallScript)) },
      ],
    };
    if (entry.license) {
      comp.licenses = [{ license: { id: entry.license } }];
    }
    if (entry.resolved) {
      comp.externalReferences = [{ type: 'distribution', url: entry.resolved }];
    }
    seen.set(key, comp);
  }
  return [...seen.values()].sort((a, b) => a.purl.localeCompare(b.purl));
}

function makeEnvelope(scopeName, appManifest, components) {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [
        {
          vendor: 'OBS MASTER Engineering',
          name: 'scripts/generate-sbom.mjs',
          version: appManifest.version,
        },
      ],
      component: {
        type: 'application',
        name: `${appManifest.name}-${scopeName}`,
        version: appManifest.version,
        properties: [{ name: 'obs-master:sbom-scope', value: scopeName }],
      },
    },
    components,
  };
}

async function listFiles(dir, rel = '') {
  const entries = await readdir(join(dir, rel), { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    const next = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...await listFiles(dir, next));
    else if (e.isFile()) out.push(next);
  }
  return out.sort();
}

export async function generateAllSboms(outDir) {
  await mkdir(outDir, { recursive: true });
  const rootPkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
  const rootLock = JSON.parse(await readFile(join(ROOT, 'package-lock.json'), 'utf8'));
  const desktopPkg = JSON.parse(await readFile(join(ROOT, 'desktop-app/package.json'), 'utf8'));
  const desktopLock = JSON.parse(await readFile(join(ROOT, 'desktop-app/package-lock.json'), 'utf8'));

  const devSbom = makeEnvelope('development', rootPkg, lockToComponents(rootLock));
  const packSbom = makeEnvelope('packaging', desktopPkg, lockToComponents(desktopLock));

  // Distribution SBOM: Electron runtime binary + verified app.asar payload files (0 npm runtime modules).
  const distComponents = [
    {
      type: 'framework',
      name: 'electron',
      version: String(desktopPkg.devDependencies.electron),
      purl: makePurl('electron', String(desktopPkg.devDependencies.electron)),
      properties: [
        { name: 'obs-master:runtime-role', value: 'embedded-chromium-and-node-runtime' },
        { name: 'obs-master:npm-runtime-dependencies', value: '0' },
      ],
    },
  ];

  const payloadSources = [
    { base: join(ROOT, 'desktop-app'), prefix: '', files: ['main.cjs', 'engineClient.cjs', 'preload.cjs', 'credentialStore.cjs', 'hostTelemetry.cjs', 'frontendProcessGuard.cjs'] },
    { base: join(ROOT, 'desktop-app/assets'), prefix: 'assets/', files: await listFiles(join(ROOT, 'desktop-app/assets')) },
    { base: join(ROOT, 'desktop-app/compiled'), prefix: 'compiled/', files: await listFiles(join(ROOT, 'desktop-app/compiled')) },
    { base: join(ROOT, 'dist'), prefix: 'dist/', files: await listFiles(join(ROOT, 'dist')) },
  ];

  for (const src of payloadSources) {
    for (const rel of src.files) {
      const bytes = await readFile(join(src.base, rel));
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      distComponents.push({
        type: 'file',
        name: `${src.prefix}${rel}`,
        ...(src.prefix==='dist/' && rel.startsWith('fonts/') && rel.endsWith('.woff2')
          ? {licenses:[{license:{id:'OFL-1.1'}}]} : {}),
        version: desktopPkg.version,
        hashes: [{ alg: 'SHA-256', content: sha256 }],
        properties: [{ name: 'obs-master:bytes', value: String(bytes.length) }],
      });
    }
  }

  const distSbom = makeEnvelope('distribution', desktopPkg, distComponents);

  const outputs = [
    ['sbom-development.cdx.json', devSbom],
    ['sbom-packaging.cdx.json', packSbom],
    ['sbom-distribution.cdx.json', distSbom],
  ];
  for (const [file, data] of outputs) {
    await writeFile(join(outDir, file), JSON.stringify(data, null, 2) + '\n', 'utf8');
  }
  console.log(JSON.stringify({
    outDir,
    developmentComponents: devSbom.components.length,
    packagingComponents: packSbom.components.length,
    distributionComponents: distSbom.components.length,
  }, null, 2));
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const target = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'sbom-out');
  await generateAllSboms(target);
}
