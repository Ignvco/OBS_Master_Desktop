// Run from the repository root after npm ci. Only the temporary fixture is removed.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {build} from 'vite';

async function snapshot() {
  await build({logLevel: 'error'});
  const files = await readdir('dist', {recursive: true, withFileTypes: true});
  const hashes = {};
  for (const file of files.filter(entry => entry.isFile())) {
    const path = join(file.parentPath, file.name);
    const bytes = await readFile(path);
    if (file.name.endsWith('.css')) {
      assert.ok(!bytes.includes('.contents{display:contents}'));
      assert.ok(!bytes.includes('918273px'));
    }
    hashes[path] = createHash('sha256').update(bytes).digest('hex');
  }
  assert.ok(Object.keys(hashes).some(name => name.endsWith('.css')));
  return hashes;
}

const clean = await snapshot();
const fixture = await mkdtemp('tailwind-fixture-');
try {
  for (const name of ['workflow.yml', 'report.md', 'logs/output.txt', 'backup.html', 'generated/view.tsx']) {
    const path = join(fixture, name);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, 'contents w-[918273px]');
  }
  const noisy = await snapshot();
  assert.deepEqual(noisy, clean);
  console.log('Identical build hashes with and without fixtures', clean);
} finally {
  await rm(fixture, {recursive: true, force: true});
}
