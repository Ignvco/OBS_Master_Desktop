import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { stageRuntimePayload } from '../../scripts/package-desktop.mjs';
import { generateAllSboms } from '../../scripts/generate-sbom.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const DESKTOP = join(ROOT, 'desktop-app');

test('01C packaging manifest pins @electron/packager 20.3.1 and electron 45.8.1 with zero runtime deps', () => {
  const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
  assert.equal(pkg.version, '4.2.0');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies.electron, '45.8.1');
  assert.equal(pkg.devDependencies['@electron/packager'], '20.3.1');
  assert.equal(pkg.devDependencies['electron-builder'], undefined);
  assert.equal(pkg.build, undefined);
});

test('01C desktop lockfile has 100% SHA-512 SRI, zero install scripts, and zero removed legacy vulnerable packages', () => {
  const lock = JSON.parse(readFileSync(join(DESKTOP, 'package-lock.json'), 'utf8'));
  const banned = new Set([
    'electron-builder',
    'app-builder-lib',
    'dmg-builder',
    'electron-builder-squirrel-windows',
    'electron-winstaller',
    'tar',
    'rimraf',
    'temp',
    'extract-zip',
    'node-gyp',
  ]);
  const entries = Object.entries(lock.packages || {}).filter(([k]) => k !== '');
  assert.ok(entries.length > 0 && entries.length <= 80, `Unexpected desktop lock size: ${entries.length}`);
  for (const [pkgPath, entry] of entries as [string, any][]) {
    const name = entry.name || pkgPath.split('node_modules/').pop();
    assert.ok(!banned.has(name), `Banned legacy vulnerable package present in desktop lockfile: ${name}`);
    assert.match(entry.integrity ?? '', /^sha512-[A-Za-z0-9+/]{86}==$/, `Missing SHA-512 SRI: ${pkgPath}`);
    assert.equal(new URL(entry.resolved).origin, 'https://registry.npmjs.org', `Unexpected origin: ${pkgPath}`);
    assert.notEqual(entry.hasInstallScript, true, `Unexpected install script in desktop toolchain: ${pkgPath}`);
  }
});

test('01C main.cjs preserves Electron sandbox, isolation, loopback navigation, and external userData', () => {
  const mainSrc = readFileSync(join(DESKTOP, 'main.cjs'), 'utf8');
  assert.match(mainSrc, /nodeIntegration:\s*false/);
  assert.match(mainSrc, /contextIsolation:\s*true/);
  assert.match(mainSrc, /sandbox:\s*true/);
  assert.match(mainSrc, /webSecurity:\s*true/);
  assert.match(mainSrc, /devTools:\s*false/);
  assert.match(mainSrc, /will-navigate/);
  assert.match(mainSrc, /DATA_DIR_NAME\s*=\s*'STDQ OBS Master'/);
  assert.doesNotMatch(mainSrc, /--no-sandbox/);
});

test('01C native Linux .deb script enforces /opt/obs-master, chrome-sandbox 4755, and zero maintainer scripts', () => {
  const debSrc = readFileSync(join(ROOT, 'scripts/build-linux-deb.sh'), 'utf8');
  const activeLines = debSrc.split('\n').filter(line => !line.trim().startsWith('#')).join('\n');
  assert.match(activeLines, /PKG_NAME="obs-master"/);
  assert.match(activeLines, /DEB_VERSION="4\.2\.0~rc8"/);
  assert.match(activeLines, /chmod 0755 "\$\{STAGE_DIR\}"/);
  assert.match(activeLines, /Categories=AudioVideo;Video;$/m);
  assert.doesNotMatch(activeLines, /Categories=.*Broadcasting/);
  assert.match(activeLines, /chmod 4755.*chrome-sandbox/);
  assert.match(activeLines, /dpkg-deb --build --root-owner-group/);
  assert.doesNotMatch(activeLines, /--no-sandbox/);
  assert.doesNotMatch(activeLines, /DEBIAN\/(preinst|postinst|prerm|postrm)/);
});

test('01C staging payload produces exact runtime files including offline typography with zero dev tools or credentials', async (t) => {
  if (!existsSync(join(ROOT, 'dist/index.html')) || !existsSync(join(DESKTOP, 'compiled/desktop-app/server.js'))) {
    t.skip('dist/ and desktop-app/compiled/ not built yet in pre-build test phase');
    return;
  }
  const stageDir = mkdtempSync(join(tmpdir(), 'obs-master-test-stage-'));
  try {
    const { stagedFiles } = await stageRuntimePayload(stageDir);
    // Original 40 files plus 13 Latin fonts and one combined license file.
    // Lab scenarios chunk is strictly compiled OUT of production builds (08.1.B / 09A.2)!
    assert.equal(stagedFiles.length, 54);
    assert.ok(stagedFiles.includes('dist/fonts/LICENSES.txt'));
    assert.equal(stagedFiles.filter((f:string)=>f.startsWith('dist/fonts/')&&f.endsWith('.woff2')).length,13);
    assert.ok(stagedFiles.some((f: string) => f.startsWith('dist/assets/overlay-runtime-') && f.endsWith('.js')));
    assert.ok(!stagedFiles.some((f: string) => f.includes('lab-scenarios')));
    assert.ok(stagedFiles.includes('main.cjs'));
    assert.ok(stagedFiles.includes('engineClient.cjs'));
    assert.ok(stagedFiles.includes('preload.cjs'));
    assert.ok(stagedFiles.includes('credentialStore.cjs'));
    assert.ok(stagedFiles.includes('hostTelemetry.cjs'));
    assert.ok(stagedFiles.includes('frontendProcessGuard.cjs'));
    assert.ok(stagedFiles.includes('package.json'));
    assert.ok(stagedFiles.includes('assets/icon.png'));
    assert.ok(stagedFiles.includes('assets/icon.ico'));
    assert.ok(stagedFiles.includes('compiled/desktop-app/server.js'));
    assert.ok(stagedFiles.includes('compiled/desktop-app/graphicsEngine.js'));
    assert.ok(stagedFiles.includes('compiled/src/server/atomicStorage.js'));
    assert.ok(stagedFiles.includes('compiled/src/server/persistenceSchema.js'));
    assert.ok(stagedFiles.includes('compiled/src/server/singleWriterLock.js'));
    assert.ok(stagedFiles.includes('compiled/src/server/graphicsEngineCore.js'));
    assert.ok(stagedFiles.includes('dist/index.html'));
    assert.ok(!stagedFiles.some((f: string) => f.includes('node_modules')));
    const runtimePkg = JSON.parse(readFileSync(join(stageDir, 'package.json'), 'utf8'));
    assert.equal(runtimePkg.devDependencies, undefined);
    assert.equal(runtimePkg.scripts, undefined);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
});

test('01C CycloneDX 1.5 SBOM generator emits distinct development, packaging, and distribution SBOMs', async (t) => {
  if (!existsSync(join(ROOT, 'dist/index.html')) || !existsSync(join(DESKTOP, 'compiled/desktop-app/server.js'))) {
    t.skip('dist/ and desktop-app/compiled/ not built yet in pre-build test phase');
    return;
  }
  const outDir = mkdtempSync(join(tmpdir(), 'obs-master-test-sbom-'));
  try {
    await generateAllSboms(outDir);
    const dev = JSON.parse(readFileSync(join(outDir, 'sbom-development.cdx.json'), 'utf8'));
    const pack = JSON.parse(readFileSync(join(outDir, 'sbom-packaging.cdx.json'), 'utf8'));
    const dist = JSON.parse(readFileSync(join(outDir, 'sbom-distribution.cdx.json'), 'utf8'));
    for (const sbom of [dev, pack, dist]) {
      assert.equal(sbom.bomFormat, 'CycloneDX');
      assert.equal(sbom.specVersion, '1.5');
      assert.ok(Array.isArray(sbom.components) && sbom.components.length > 0);
    }
    assert.equal(pack.components.length, 52);
    assert.equal(dist.components.length,54);
    const fonts=dist.components.filter((c:any)=>c.name.startsWith('dist/fonts/')&&c.name.endsWith('.woff2'));
    assert.equal(fonts.length,13);
    for(const font of fonts)assert.equal(font.licenses[0].license.id,'OFL-1.1');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('STDQ 4.2.0 uses an independent package, launcher and sandbox', () => {
  const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['package:deb'], 'bash ../packaging/stable/build.sh');
  const script = readFileSync(join(ROOT, 'packaging/stable/build.sh'), 'utf8');
  assert.match(script, /^Package: obs-master-stdq$/m);
  assert.match(script, /^Version: 4\.2\.0-1$/m);
  assert.match(script, /^Exec=\/usr\/bin\/obs-master-stdq --iniciar$/m);
  assert.match(script, /chmod 4755 "\$app\/chrome-sandbox"/);
  assert.doesNotMatch(script, /--no-sandbox|DEBIAN\/(preinst|postinst|prerm|postrm)|^(Conflicts|Replaces|Breaks):/m);
  const launcher = readFileSync(join(ROOT, 'packaging/stable/launcher.py'), 'utf8');
  assert.match(launcher, /station\.EXPECTED_VERSION = '4\.2\.0'/);
  assert.match(launcher, /SOURCE = HOME \/ 'OBS-MASTER-RC8'/);
  assert.match(launcher, /DEST = HOME \/ 'OBS-MASTER-STDQ'/);
});
