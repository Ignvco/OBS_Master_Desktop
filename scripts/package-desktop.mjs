#!/usr/bin/env node
// OBS MASTER — Reproducible cross-platform Electron packager (01C).
// Stages only the verified 25 runtime payload files, builds with @electron/packager,
// and validates app.asar integrity and exclusion rules.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP = join(ROOT, 'desktop-app');

const FORBIDDEN_PATTERNS = [
  /(^|\/)node_modules(\/|$)/i,
  /(^|\/)\.env($|\.)/i,
  /(^|\/)\.stdq-runtime(\/|$)/i,
  /(^|\/)(station|library)\.json$/i,
  /(^|\/)electron-builder/i,
  /\.(pem|key|p12|pfx|jks)$/i,
  /(^|\/)\.git(\/|$)/i,
  /(^|\/)lab-scenarios/i,
];

// 09A.2 — Byte-level content markers that MUST NEVER appear in any production JS/HTML bundle.
const FORBIDDEN_SIMULATION_MARKERS = [
  'guardianLabScenarios',
  'buildGuardianLabScenario',
  'buildSyntheticLabSnapshot',
  'obsLabMode',
  'guardianScenario',
  'mcScenario',
];

function parseArgs(argv) {
  const args = {
    platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    arch: 'x64',
    out: join(DESKTOP, 'release'),
    dryRun: false,
  };
  for (const raw of argv) {
    if (raw.startsWith('--platform=')) args.platform = raw.slice('--platform='.length);
    else if (raw.startsWith('--arch=')) args.arch = raw.slice('--arch='.length);
    else if (raw.startsWith('--out=')) args.out = resolve(raw.slice('--out='.length));
    else if (raw === '--dry-run') args.dryRun = true;
  }
  assert.ok(['linux', 'win32', 'darwin'].includes(args.platform), `Unsupported platform: ${args.platform}`);
  assert.ok(['x64', 'arm64'].includes(args.arch), `Unsupported arch: ${args.arch}`);
  return args;
}

async function listRelativeFiles(baseDir, rel = '') {
  const entries = await readdir(join(baseDir, rel), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...await listRelativeFiles(baseDir, childRel));
    } else if (entry.isFile()) {
      files.push(childRel);
    }
  }
  return files.sort();
}

export async function stageRuntimePayload(stageDir) {
  const manifest = JSON.parse(await readFile(join(DESKTOP, 'package.json'), 'utf8'));
  const compiledDir = join(DESKTOP, 'compiled');
  const distDir = join(ROOT, 'dist');
  const assetsDir = join(DESKTOP, 'assets');

  // Verify required build outputs exist before staging.
  await stat(join(compiledDir, 'desktop-app', 'server.js'));
  await stat(join(compiledDir, 'desktop-app', 'graphicsEngine.js'));
  await stat(join(distDir, 'index.html'));
  await stat(join(DESKTOP, 'main.cjs'));
  await stat(join(DESKTOP, 'engineClient.cjs'));
  await stat(join(DESKTOP, 'preload.cjs'));
  await stat(join(DESKTOP, 'credentialStore.cjs'));
  await stat(join(DESKTOP, 'hostTelemetry.cjs'));
  await stat(join(DESKTOP, 'frontendProcessGuard.cjs'));

  await cp(join(DESKTOP, 'main.cjs'), join(stageDir, 'main.cjs'));
  await cp(join(DESKTOP, 'engineClient.cjs'), join(stageDir, 'engineClient.cjs'));
  await cp(join(DESKTOP, 'preload.cjs'), join(stageDir, 'preload.cjs'));
  await cp(join(DESKTOP, 'credentialStore.cjs'), join(stageDir, 'credentialStore.cjs'));
  await cp(join(DESKTOP, 'hostTelemetry.cjs'), join(stageDir, 'hostTelemetry.cjs'));
  await cp(join(DESKTOP, 'frontendProcessGuard.cjs'), join(stageDir, 'frontendProcessGuard.cjs'));
  await cp(assetsDir, join(stageDir, 'assets'), { recursive: true });
  await cp(compiledDir, join(stageDir, 'compiled'), { recursive: true });
  await cp(distDir, join(stageDir, 'dist'), { recursive: true });

  // Normalized runtime manifest: strictly zero devDependencies or build scripts.
  const runtimeManifest = {
    name: manifest.name,
    productName: manifest.productName,
    version: manifest.version,
    description: manifest.description,
    private: true,
    type: manifest.type,
    main: manifest.main,
    author: manifest.author,
  };
  await writeFile(join(stageDir, 'package.json'), JSON.stringify(runtimeManifest, null, 2) + '\n', 'utf8');

  const stagedFiles = await listRelativeFiles(stageDir);
  for (const rel of stagedFiles) {
    for (const pattern of FORBIDDEN_PATTERNS) {
      assert.ok(!pattern.test(rel), `Forbidden entry detected in staging payload: ${rel}`);
    }
  }
  return { manifest, stagedFiles };
}

export async function runPackaging(options = parseArgs(process.argv.slice(2))) {
  const stageDir = await mkdtemp(join(tmpdir(), 'obs-master-stage-'));
  try {
    const { manifest, stagedFiles } = await stageRuntimePayload(stageDir);
    const electronVersion = String(manifest.devDependencies.electron).replace(/^[^\d]*/, '');
    assert.match(electronVersion, /^\d+\.\d+\.\d+$/, `Expected exact Electron pin, got: ${electronVersion}`);

    if (options.dryRun) {
      console.log(JSON.stringify({
        dryRun: true,
        platform: options.platform,
        arch: options.arch,
        electronVersion,
        stagedCount: stagedFiles.length,
        stagedFiles,
      }, null, 2));
      return { stagedFiles, dryRun: true };
    }

    const desktopRequire = createRequire(join(DESKTOP, 'package.json'));
    const packagerEntry = desktopRequire.resolve('@electron/packager');
    const packagerRequire = createRequire(packagerEntry);
    const packagerMod = desktopRequire('@electron/packager');
    const asarMod = packagerRequire('@electron/asar');

    const executableName = options.platform === 'linux' ? 'obs-master' : 'STDQ OBS MASTER';
    const extra = {};
    if (options.platform === 'win32') {
      extra.icon = join(stageDir, 'assets', 'icon.ico');
    } else if (options.platform === 'darwin') {
      extra.appBundleId = 'cl.sitedijeraque.obsmaster';
    }

    await mkdir(options.out, { recursive: true });
    const t0 = Date.now();
    const appPaths = await packagerMod.packager({
      dir: stageDir,
      out: options.out,
      name: 'STDQ OBS MASTER',
      executableName,
      platform: options.platform,
      arch: options.arch,
      electronVersion,
      asar: true,
      overwrite: true,
      prune: false,
      junk: true,
      appVersion: manifest.version,
      ...extra,
    });
    const durationMs = Date.now() - t0;
    const appDir = appPaths[0];
    const asarPath = options.platform === 'darwin'
      ? join(appDir, 'STDQ OBS MASTER.app/Contents/Resources/app.asar')
      : join(appDir, 'resources/app.asar');

    const asarBytes = await readFile(asarPath);
    const asarSha256 = createHash('sha256').update(asarBytes).digest('hex');
    const rawEntries = asarMod.listPackage(asarPath, { isPack: false });
    const asarFiles = rawEntries
      .map(entry => entry.replace(/^\/+/, ''))
      .filter(entry => !asarMod.statFile(asarPath, entry).files)
      .sort();

    assert.deepEqual(asarFiles, stagedFiles, 'ASAR file set does not match verified staging allowlist');
    for (const rel of asarFiles) {
      for (const pattern of FORBIDDEN_PATTERNS) {
        assert.ok(!pattern.test(rel), `Forbidden entry detected inside app.asar: ${rel}`);
      }
      const actualBytes = asarMod.extractFile(asarPath, rel);
      if (rel === 'package.json') {
        const parsed = JSON.parse(actualBytes.toString('utf8'));
        assert.equal(parsed.name, manifest.name);
        assert.equal(parsed.version, manifest.version);
        assert.equal(parsed.main, manifest.main);
        assert.equal(parsed.type, manifest.type);
        assert.equal(parsed.devDependencies, undefined);
        assert.equal(parsed.scripts, undefined);
      } else {
        const expectedBytes = await readFile(join(stageDir, rel));
        assert.deepEqual(actualBytes, expectedBytes, `Byte mismatch in app.asar for ${rel}`);
      }
      if (rel.startsWith('dist/') && /\.(js|mjs|html)$/i.test(rel)) {
        const text = actualBytes.toString('utf8');
        for (const marker of FORBIDDEN_SIMULATION_MARKERS) {
          assert.ok(
            !text.includes(marker),
            `Production isolation violation (09A.2): forbidden simulation marker "${marker}" found inside app.asar/${rel}`,
          );
        }
      }
    }

    const summary = {
      platform: options.platform,
      arch: options.arch,
      electronVersion,
      version: manifest.version,
      durationMs,
      appDir,
      asarPath,
      asarBytes: asarBytes.length,
      asarSha256,
      asarFileCount: asarFiles.length,
    };
    console.log(JSON.stringify(summary, null, 2));
    return summary;
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

if (resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  await runPackaging();
}
