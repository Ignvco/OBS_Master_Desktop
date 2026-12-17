import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

const dir = await mkdtemp(join(tmpdir(), 'obs-master-ci-'));
process.env.STDQ_DATA_DIR = dir;
const servers = [];
try {
  const {startStationServer} = await import('../desktop-app/compiled/desktop-app/server.js');
  servers.push(...await startStationServer({port: 0, staticDir: resolve('dist')}));
  assert.ok(servers.length);
  const port = servers[0].address().port;
  const get = async path => {
    const response = await fetch('http://127.0.0.1:' + port + path, {signal: AbortSignal.timeout(5000)});
    assert.equal(response.status, 200, path);
    return response;
  };
  assert.equal((await (await get('/api/station/health')).json()).ok, true);
  assert.equal((await (await get('/api/station/state')).json()).state, null);
  const html = await (await get('/?overlay=banner')).text();
  assert.equal(html, await readFile('dist/index.html', 'utf8'));
  const asset = html.match(/src="(\/assets\/[\w.-]+\.js)"/)?.[1];
  assert.ok(asset);
  assert.deepEqual(Buffer.from(await (await get(asset)).arrayBuffer()), await readFile('dist' + asset));
  console.log('Servidor compilado: health, estado inicial, overlay y JS verificados');
} finally {
  for (const server of servers) server.close();
  await rm(dir, {recursive: true, force: true});
}
