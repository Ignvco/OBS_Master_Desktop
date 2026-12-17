import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const node = read('.nvmrc').trim();
const npm = process.env.npm_config_user_agent?.split(' ')[0];
assert.equal(process.versions.node, node, 'Selecciona Node ' + node + ' con su npm incluido');
for (const dir of ['', 'desktop-app/']) {
  const manifest = JSON.parse(read(dir + 'package.json'));
  const lock = JSON.parse(read(dir + 'package-lock.json'));
  assert.equal(manifest.engines.node, node);
  assert.equal(manifest.packageManager, 'npm@' + manifest.engines.npm);
  assert.equal(npm, 'npm/' + manifest.engines.npm, 'Ejecuta npm run check:runtime con ' + manifest.packageManager);
  for (const [key, tool] of [['runtime', 'node'], ['packageManager', 'npm']]) {
    assert.deepEqual(manifest.devEngines[key], {name: tool, version: manifest.engines[tool], onFail: 'error'});
  }
  assert.equal(lock.lockfileVersion, 3);
  for (const key of ['name', 'version', 'engines', 'dependencies', 'devDependencies', 'optionalDependencies']) {
    assert.deepEqual(lock.packages[''][key], manifest[key], dir + key);
  }
  for (const [path, pkg] of Object.entries(lock.packages)) {
    if (!path) continue;
    assert.match(pkg.integrity ?? '', /^sha512-[A-Za-z0-9+/]{86}==$/, dir + path);
    assert.equal(new URL(pkg.resolved).origin, 'https://registry.npmjs.org', dir + path);
  }
  console.log(dir + 'package-lock.json', Object.keys(lock.packages).length - 1, 'entradas');
}
console.log(process.platform, process.arch, process.version, npm);
