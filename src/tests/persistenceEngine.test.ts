import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  PersistenceError,
  atomicWriteFile,
  atomicWriteFileSync,
  cleanupOrphanTemps,
  cleanupOrphanTempsSync,
  isOrphanTempFilename,
  registerActiveTempPath,
  uniqueTempPath,
  unregisterActiveTempPath,
} from '../server/atomicStorage.ts';
import {
  STATION_SCHEMA_VERSION,
  neutralizeLiveBroadcastFlags,
  stampStationDocument,
  stripSecrets,
  validateAndMigrateStation,
} from '../server/persistenceSchema.ts';
import {
  RESTORE_JOURNAL_FILE,
  createBackup,
  inspectBackups,
  inspectRuntime,
  recoverPendingTransactions,
  restoreBackup,
} from '../server/recovery.ts';
import { diffEpisodeFields, mergeEpisodeEdits } from '../utils/libraryCatalog.ts';

const SERVER_MODULE = resolve(import.meta.dirname, '../../desktop-app/compiled/desktop-app/server.js');
const BRIDGE_MODULE = resolve(import.meta.dirname, '../server/stationBridge.ts');

async function startIsolatedServer(dataDir: string, staticDir: string) {
  return new Promise<{ child: ReturnType<typeof spawn>; port: number; stop: () => Promise<void> }>((res, rej) => {
    const useCompiled = existsSync(SERVER_MODULE);
    const script = useCompiled
      ? `
        process.env.STDQ_DATA_DIR = ${JSON.stringify(dataDir)};
        process.env.STDQ_STATIC_DIR = ${JSON.stringify(staticDir)};
        const { startStationServer } = await import(${JSON.stringify(SERVER_MODULE)});
        const srvs = await startStationServer({ port: 0, staticDir: ${JSON.stringify(staticDir)} });
        console.log('READY:' + srvs[0].address().port);
      `
      : `
        process.env.STDQ_DATA_DIR = ${JSON.stringify(dataDir)};
        process.env.STDQ_STATIC_DIR = ${JSON.stringify(staticDir)};
        const { createServer } = await import('node:http');
        const { ensureStationReady, stationMiddleware } = await import(${JSON.stringify(BRIDGE_MODULE)});
        await ensureStationReady();
        const srv = createServer((req, res) => stationMiddleware(req, res, () => { res.statusCode = 404; res.end(); }));
        await new Promise(r => srv.listen(0, '127.0.0.1', r));
        console.log('READY:' + srv.address().port);
      `;
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => {
      out += d.toString();
      const m = out.match(/READY:(\d+)/);
      if (m) {
        res({
          child,
          port: Number(m[1]),
          stop: () =>
            new Promise<void>(done => {
              if (child.exitCode !== null) return done();
              child.once('exit', () => done());
              child.kill('SIGKILL');
            }),
        });
      }
    });
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('exit', code => {
      if (!out.includes('READY:')) rej(new Error(`Server child failed (${code}): ${err}`));
    });
  });
}

test('02 atomic writes preserve existing file and clean unique temps across all fault hooks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-atomic-'));
  try {
    const file = join(dir, 'station.json');
    atomicWriteFileSync(file, JSON.stringify({ v: 1 }));
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).v, 1);

    // Fault beforeWrite, afterWriteBeforeSync, beforeRename — original file must remain intact & zero temps left
    for (const phase of ['beforeWrite', 'afterWriteBeforeSync', 'beforeRename'] as const) {
      await assert.rejects(
        () =>
          atomicWriteFile(file, JSON.stringify({ v: 2 }), {
            hooks: {
              [phase]: () => {
                const err = Object.assign(new Error(`Injected ${phase}`), { code: 'ENOSPC' });
                throw err;
              },
            },
          }),
        (err: any) => err instanceof PersistenceError && err.code === 'ENOSPC' && err.httpStatus === 507,
      );
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).v, 1);
      assert.deepEqual(readdirSync(dir), ['station.json']);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02 startup cleanup removes abandoned temp files without touching canonical data or backups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-orphan-'));
  try {
    mkdirSync(join(dir, 'media'), { recursive: true });
    mkdirSync(join(dir, 'backups', '.creating-123-abc'), { recursive: true });
    writeFileSync(join(dir, 'station.json'), '{"ok":true}');
    writeFileSync(join(dir, 'station.json.tmp'), '{"broken":');
    writeFileSync(join(dir, '.station.json.tmp-999-123456-deadbeef'), '{"broken":');
    writeFileSync(join(dir, 'media', 'abc.partial'), 'half');
    const removed = await cleanupOrphanTemps(dir);
    assert.ok(removed.length >= 4);
    assert.equal(existsSync(join(dir, 'station.json')), true);
    assert.equal(existsSync(join(dir, 'station.json.tmp')), false);
    assert.equal(existsSync(join(dir, 'media', 'abc.partial')), false);
    assert.equal(existsSync(join(dir, 'backups', '.creating-123-abc')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02 multi-file restore failure triggers automatic rollback with zero mixed generations (A00-09)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-rollback-'));
  try {
    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'GEN-1', rundown: [] } }));
    writeFileSync(join(dir, 'library.json'), JSON.stringify({ episodes: [{ id: 'ep1', title: 'GEN-1' }], assets: [], settings: {} }));
    const b1 = await createBackup(dir);

    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'GEN-2', rundown: [] } }));
    writeFileSync(join(dir, 'library.json'), JSON.stringify({ episodes: [{ id: 'ep2', title: 'GEN-2' }], assets: [], settings: {} }));

    // Inject deterministic commit failure on file #2 (index 1) AFTER file #1 has already been replaced!
    await assert.rejects(
      () =>
        restoreBackup(dir, b1.id, {
          beforeCommitFile: (_rel, idx) => {
            if (idx === 1) throw Object.assign(new Error('Simulated mid-restore disk failure'), { code: 'ENOSPC' });
          },
        }),
      (err: any) => err instanceof PersistenceError && err.code === 'RESTORE_ROLLBACK' && err.details?.rolledBack === true,
    );

    // BOTH files must be 100% GEN-2 (zero mixed generations!) and journal must be cleared
    assert.equal(JSON.parse(readFileSync(join(dir, 'station.json'), 'utf8')).episode.title, 'GEN-2');
    assert.equal(JSON.parse(readFileSync(join(dir, 'library.json'), 'utf8')).episodes[0].id, 'ep2');
    assert.equal(existsSync(join(dir, RESTORE_JOURNAL_FILE)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02 real SIGKILL mid-restore journal is automatically rolled back on server startup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-sigkill-tx-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'obs02-static-'));
  writeFileSync(join(staticDir, 'index.html'), '<html></html>');
  try {
    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'OLD-GEN', rundown: [] } }));
    writeFileSync(join(dir, 'library.json'), JSON.stringify({ version: 1, episodes: [], assets: [], settings: { startTab: 'episodes', assetView: 'grid', confirmDeletion: true, backupBeforeSwitch: false } }));
    const b1 = await createBackup(dir);

    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'CURRENT-GEN', rundown: [] } }));
    writeFileSync(join(dir, 'library.json'), JSON.stringify({ version: 1, episodes: [{ id: 'ep-cur', number: 1, season: 1, title: 'CUR', subtitle: '', date: '2026-10-19', description: '', hosts: [], tags: [], phrases: [], questions: [], scriptures: [], quotes: [], tickerNews: [], rundown: [] }], assets: [], settings: { startTab: 'episodes', assetView: 'grid', confirmDeletion: true, backupBeforeSwitch: false } }));

    // Spawn child process that starts restoreBackup and SIGKILLs ITSELF after committing file #1!
    const recoveryUrl = resolve(import.meta.dirname, '../server/recovery.ts');
    const crashScript = `
      const { restoreBackup } = await import(${JSON.stringify(recoveryUrl)});
      await restoreBackup(${JSON.stringify(dir)}, ${JSON.stringify(b1.id)}, {
        afterCommitFile: (_rel, idx) => { if (idx === 0) process.kill(process.pid, 'SIGKILL'); }
      });
    `;
    const crashChild = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', crashScript]);
    const signal = await new Promise<string | null>(r => crashChild.once('exit', (_c, sig) => r(sig)));
    assert.equal(signal, 'SIGKILL');
    // Journal MUST exist right after SIGKILL!
    assert.equal(existsSync(join(dir, RESTORE_JOURNAL_FILE)), true);

    // Inspect runtime reports pending journal before recovery
    const diagBefore = await inspectRuntime(dir);
    assert.equal(diagBefore.checks.find(c => c.id === 'transaction_journal')?.ok, false);

    // Start fresh server -> ensureStationReady() rolls back automatically to CURRENT-GEN!
    const srv = await startIsolatedServer(dir, staticDir);
    try {
      const stateRes = await (await fetch(`http://127.0.0.1:${srv.port}/api/station/state`)).json();
      assert.equal(stateRes.state.episode.title, 'CURRENT-GEN');
      const libRes = await (await fetch(`http://127.0.0.1:${srv.port}/api/station/library`)).json();
      assert.equal(libRes.library.episodes.length, 1);
      assert.equal(libRes.library.episodes[0].id, 'ep-cur');
      assert.equal(existsSync(join(dir, RESTORE_JOURNAL_FILE)), false);
    } finally {
      await srv.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('02 backup engine classifies COMPLETE/INCOMPLETE/INVALID/INCOMPATIBLE and never auto-deletes backups', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-bkp-class-'));
  try {
    writeFileSync(join(dir, 'station.json'), JSON.stringify({ episode: { title: 'KEEP', rundown: [] } }));
    writeFileSync(join(dir, 'library.json'), JSON.stringify({
      version: 1, episodes: [], settings: { startTab: 'episodes', assetView: 'grid', confirmDeletion: true, backupBeforeSwitch: false },
      assets: [{ id: 'missing-1', name: 'Missing', type: 'video', url: '/api/station/media/00000000-0000-4000-8000-000000000001.mp4', sizeBytes: 10, uploadedAt: '2026-10-19T00:00:00.000Z', tags: [] }],
    }));

    // Create 7 backups (> legacy MAX_BACKUPS=5) -> ALL 7 must be preserved (no automatic deletion!)
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const b = await createBackup(dir);
      ids.push(b.id);
      await new Promise(r => setTimeout(r, 4));
    }
    for (const id of ids) assert.equal(existsSync(join(dir, 'backups', id)), true);

    // Add INCOMPLETE (missing manifest), INVALID (tampered file), INCOMPATIBLE (future schemaVersion)
    mkdirSync(join(dir, 'backups', '1700000000001-aaaaaaaa'), { recursive: true });
    const tamperedId = ids[0];
    writeFileSync(join(dir, 'backups', tamperedId, 'station.json'), '{"altered":true}');
    const incompatId = '1700000000002-bbbbbbbb';
    mkdirSync(join(dir, 'backups', incompatId), { recursive: true });
    writeFileSync(join(dir, 'backups', incompatId, 'manifest.json'), JSON.stringify({ id: incompatId, format: 1, schemaVersion: 99, createdAt: '2026-10-19T00:00:00.000Z', files: [], totalBytes: 0 }));

    // Symlink in media/ must be ignored by discover() during createBackup
    mkdirSync(join(dir, 'media'), { recursive: true });
    symlinkSync(join(dir, 'station.json'), join(dir, 'media', 'evil-link.mp4'));
    const bAfterSymlink = await createBackup(dir);
    assert.ok(!bAfterSymlink.files.some(f => f.path.includes('evil-link')));
    assert.ok(bAfterSymlink.missingMediaRefs?.includes('media/00000000-0000-4000-8000-000000000001.mp4'));

    const inventory = await inspectBackups(dir);
    assert.equal(inventory.find(x => x.id === ids[1])?.status, 'COMPLETE');
    assert.equal(inventory.find(x => x.id === '1700000000001-aaaaaaaa')?.status, 'INCOMPLETE');
    assert.equal(inventory.find(x => x.id === tamperedId)?.status, 'INVALID');
    assert.equal(inventory.find(x => x.id === incompatId)?.status, 'INCOMPATIBLE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('02 schema validation migrates V4.2 RC1 non-destructively, verifies checksums, and rejects future schemas', () => {
  const legacy = { episode: { title: 'V42', rundown: [] } };
  const mig = validateAndMigrateStation(legacy);
  assert.equal(mig.migratedFrom, 1);
  assert.equal(mig.document._persistence?.schemaVersion, STATION_SCHEMA_VERSION);
  assert.equal(mig.document._persistence?.liveStateStatus, 'UNKNOWN');

  const stamped = stampStationDocument(legacy, null);
  assert.equal(validateAndMigrateStation(stamped).revision, 1);

  // Tamper payload without updating checksum -> CORRUPT_DATA
  const tampered = structuredClone(stamped);
  (tampered.episode as any).title = 'TAMPERED';
  assert.throws(
    () => validateAndMigrateStation(tampered),
    (err: any) => err instanceof PersistenceError && err.code === 'CORRUPT_DATA',
  );

  // Unknown future schemaVersion -> SCHEMA_UNSUPPORTED
  const future = { ...stamped, _persistence: { ...stamped._persistence!, schemaVersion: 99 } };
  assert.throws(
    () => validateAndMigrateStation(future),
    (err: any) => err instanceof PersistenceError && err.code === 'SCHEMA_UNSUPPORTED',
  );

  // Secret stripping
  const sanitized = stripSecrets({ ok: true, obsPassword: 'secret', nested: { token: 'abc', keep: 1 } });
  assert.equal('obsPassword' in sanitized, false);
  assert.equal('token' in (sanitized as any).nested, false);
  assert.equal((sanitized as any).nested.keep, 1);

  // Live flag neutralization
  const liveDoc = { components: { banner: { visibleInOBS: true, content: { phrase: 'HI' } } }, _persistence: { ...stamped._persistence!, liveStateStatus: 'OBS_CONFIRMED' as const } };
  const neutralized = neutralizeLiveBroadcastFlags(liveDoc);
  assert.equal(neutralized.components.banner.visibleInOBS, false);
  assert.equal(neutralized._persistence.liveStateStatus, 'UNKNOWN');
});

test('02 HTTP bridge enforces optimistic revision conflict (A00-18), split UTF-8 (A00-15), body limit (A00-10), strict validation (A00-14), and SIGKILL live reset', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-http-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'obs02-http-static-'));
  writeFileSync(join(staticDir, 'index.html'), '<html></html>');
  let srv = await startIsolatedServer(dir, staticDir);
  try {
    const base = `http://127.0.0.1:${srv.port}`;

    // 1. A00-15: Split multi-byte UTF-8 character across HTTP chunks
    const payloadBuf = Buffer.from(JSON.stringify({ episode: { title: 'Águila ñ 🎬', rundown: [] } }), 'utf8');
    const idx = payloadBuf.indexOf(0xc3);
    await new Promise<void>((res, rej) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: srv.port, path: '/api/station/state', method: 'PATCH', headers: { 'Content-Type': 'application/json', 'Content-Length': payloadBuf.length } },
        r => { r.resume(); r.on('end', () => res()); },
      );
      req.on('error', rej);
      req.write(payloadBuf.subarray(0, idx + 1));
      setTimeout(() => { req.write(payloadBuf.subarray(idx + 1)); req.end(); }, 15);
    });
    const r1 = await (await fetch(`${base}/api/station/state`)).json();
    assert.equal(r1.state.episode.title, 'Águila ñ 🎬');
    assert.equal(r1.revision, 1);

    // 2. A00-14: Empty invalid draft graphic rejected with 400
    const badDraft = await fetch(`${base}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftComponents: { banner: {} } }),
    });
    assert.equal(badDraft.status, 400);

    // 3. A00-10: Oversized publication request rejected immediately with 413
    const huge = await fetch(`${base}/api/station/publications`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(5000),
    });
    assert.equal(huge.status, 413);

    // 4. A00-18: Optimistic revision control rejects stale concurrent write with 409 REVISION_CONFLICT
    const draftA = { id: 'banner', type: 'banner', name: 'Banner', visibleInOBS: false, content: { phrase: 'CLIENT-A' } };
    const draftB = { id: 'banner', type: 'banner', name: 'Banner', visibleInOBS: false, content: { phrase: 'CLIENT-B' } };
    const okA = await fetch(`${base}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, draftComponents: { banner: draftA } }),
    });
    assert.equal(okA.status, 200);
    assert.equal((await okA.json()).revision, 2);

    const staleB = await fetch(`${base}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 1, draftComponents: { banner: draftB } }),
    });
    assert.equal(staleB.status, 409);
    const staleBody = await staleB.json();
    assert.equal(staleBody.code, 'REVISION_CONFLICT');
    assert.equal(staleBody.currentRevision, 2);

    // 5. Publish & mark visibleInOBS=true, then SIGKILL + restart -> must reset to visibleInOBS=false / UNKNOWN!
    const pub = await fetch(`${base}/api/station/publications`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', id: 'banner', confirm: 'PUBLICAR', expectedRevision: 2 }),
    });
    assert.equal(pub.status, 200);
    const pubJson = await pub.json();
    assert.equal(pubJson.revision, 3);

    const onAir = await fetch(`${base}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: 3, components: { banner: { ...pubJson.published, visibleInOBS: true } } }),
    });
    assert.equal(onAir.status, 200);
    assert.equal((await (await fetch(`${base}/api/station/state`)).json()).state.components.banner.visibleInOBS, true);

    // SIGKILL server and restart!
    await srv.stop();
    srv = await startIsolatedServer(dir, staticDir);
    const base2 = `http://127.0.0.1:${srv.port}`;
    const afterCrash = await (await fetch(`${base2}/api/station/state`)).json();
    assert.equal(afterCrash.state.components.banner.visibleInOBS, false, 'Restart must never replay stale visibleInOBS=true');
    assert.equal(afterCrash.state._persistence.liveStateStatus, 'UNKNOWN');
    assert.equal(afterCrash.state.components.banner.content.phrase, 'CLIENT-A');

    // 6. Permission denied (EACCES) returns 503 (NEVER 400 JSON inválido!)
    chmodSync(dir, 0o555);
    const eacces = await fetch(`${base2}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countdown: { isRunning: false, remainingSeconds: 3 } }),
    });
    chmodSync(dir, 0o755);
    assert.equal(eacces.status, 503);
    assert.equal((await eacces.json()).code, 'PERMISSION_DENIED');

    // 7. Corrupted/truncated station.json on startup returns 500 CORRUPT_DATA and refuses silent overwrite!
    await srv.stop();
    writeFileSync(join(dir, 'station.json'), '{"episode":{"title":"TRUNCATED');
    srv = await startIsolatedServer(dir, staticDir);
    const base3 = `http://127.0.0.1:${srv.port}`;
    const corruptGet = await fetch(`${base3}/api/station/state`);
    assert.equal(corruptGet.status, 500);
    assert.equal((await corruptGet.json()).code, 'CORRUPT_DATA');
    const corruptPatch = await fetch(`${base3}/api/station/state`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countdown: { isRunning: false, remainingSeconds: 9 } }),
    });
    assert.equal(corruptPatch.status, 500);
    assert.equal(readFileSync(join(dir, 'station.json'), 'utf8'), '{"episode":{"title":"TRUNCATED');
  } finally {
    await srv.stop();
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('02/03 REV-02-01 recoverPendingTransactions preserves corrupted journal and locks storage instead of deleting evidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs02-bad-journal-'));
  try {
    writeFileSync(join(dir, RESTORE_JOURNAL_FILE), '{not-valid-json');
    const res = await recoverPendingTransactions(dir);
    assert.equal(res.recovered, false);
    assert.equal(res.blocked, true);
    assert.equal(res.action, 'locked_corrupt_journal');
    assert.equal(existsSync(join(dir, RESTORE_JOURNAL_FILE)), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OM09B: rejects invalid restores and rolls back the catalog on station write failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'om09b-'));
  const file = join(dir, 'station.json');
  const episode = { id: 'ep-a', number: 1, season: 1, title: 'Inicial', subtitle: '', date: '',
    description: '', hosts: [], tags: [], phrases: [], questions: [], scriptures: [], quotes: [], tickerNews: [], rundown: [] };
  const srv = await startIsolatedServer(dir, dir);
  try {
    const origin = 'http://127.0.0.1:' + srv.port;
    const patch = (body: unknown) => fetch(origin + '/api/station/state', {
      method: 'PATCH', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const read = async (key: string) => (await (await fetch(origin + '/api/station/' + key)).json())[key];
    const payload = { restoreLibrary: true, episode, draftComponents: {} };
    assert.equal((await patch(payload)).status, 200);
    const before = await read('library');
    assert.ok(before.episodes.some((e: any) => e.id === episode.id));
    const next = { ...payload, restoreLibrary: { ...before, episodes: [] }, episode: { ...episode, id: 'ep-b', title: 'Nuevo' } };
    for (const invalid of [{ countdown: {} }, { components: {} }, { draftCustomComponents: [] }, { restoreLibrary: {} }]) {
      assert.equal((await patch({ ...next, ...invalid })).status, 400);
    }
    assert.deepEqual(await read('library'), before);
    // Force rename to fail only for this temporary station, after catalog replacement.
    const original = readFileSync(file);
    rmSync(file);
    mkdirSync(file);
    const failed = await patch(next);
    assert.ok(failed.status >= 500, String(failed.status));
    assert.deepEqual(await read('library'), before);
    assert.equal((await read('state')).episode.id, episode.id);
    rmSync(file, { recursive: true });
    writeFileSync(file, original);
    assert.equal((await patch(next)).status, 200);
    assert.deepEqual((await read('library')).episodes, [next.episode]);
    assert.equal((await read('state')).episode.id, next.episode.id);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OM-16B.2 isOrphanTempFilename enforces strict directory-scoped patterns and rejects decoys, wrong dirs, and media-delete journals', () => {
  const validUuid = '12345678-1234-4123-8123-123456789abc';
  const validPartial = `.${validUuid}.partial-4242-1767190000000`;
  const validLogoPng = `.${validUuid}.png.logo-tmp-4242-1767190000000-deadbeef`;
  const validLogoJpg = `.${validUuid}.jpg.logo-tmp-4242-1767190000000-0123abcd`;
  const validLogoWebp = `.${validUuid}.webp.logo-tmp-4242-1767190000000-fedcba98`;

  // Legacy rules preserved across root/media/assets
  for (const scope of ['root', 'media', 'assets'] as const) {
    assert.equal(isOrphanTempFilename(scope, 'station.json.tmp'), true);
    assert.equal(isOrphanTempFilename(scope, '.station.json.tmp-123-1767190000000-deadbeef'), true);
    assert.equal(isOrphanTempFilename(scope, '.station.json.restore-tmp-123-1767190000000-deadbeef'), true);
    assert.equal(isOrphanTempFilename(scope, 'file.restore-tmp'), true);
    assert.equal(isOrphanTempFilename(scope, 'upload.partial'), true);
  }

  // Strict directory scoping for new patterns
  assert.equal(isOrphanTempFilename('media', validPartial), true);
  assert.equal(isOrphanTempFilename('root', validPartial), false);
  assert.equal(isOrphanTempFilename('assets', validPartial), false);

  for (const logo of [validLogoPng, validLogoJpg, validLogoWebp]) {
    assert.equal(isOrphanTempFilename('assets', logo), true);
    assert.equal(isOrphanTempFilename('root', logo), false);
    assert.equal(isOrphanTempFilename('media', logo), false);
  }

  // Decoys, invalid UUID/ext/pid/hex, canonical files, and media-delete recovery journals MUST be rejected
  const rejectedMedia = [
    `${validUuid}.png`,
    `${validUuid}.partial-4242-1767190000000`, // missing leading dot
    '.not-a-uuid.partial-4242-1767190000000',
    `.${validUuid.toUpperCase()}.partial-4242-1767190000000`,
    `.${validUuid}.partial-0-1767190000000`, // pid cannot be 0
    `.${validUuid}.partial-4242-123`, // ms too short
    `.${validUuid}.partial-4242-1767190000000.bak`,
    `.media-delete-staged-${validUuid}-tx1`,
    '../escape.tmp',
    'sub/file.tmp',
    '',
    '.',
    '..',
  ];
  for (const name of rejectedMedia) {
    assert.equal(isOrphanTempFilename('media', name), false, `media must reject ${name}`);
  }

  const rejectedAssets = [
    `${validUuid}.png`,
    `${validUuid}.png.logo-tmp-4242-1767190000000-deadbeef`, // missing leading dot
    `.${validUuid}.gif.logo-tmp-4242-1767190000000-deadbeef`, // disallowed ext
    `.${validUuid}.jpeg.logo-tmp-4242-1767190000000-deadbeef`, // disallowed ext
    `.${validUuid}.png.logo-tmp-0-1767190000000-deadbeef`, // pid 0
    `.${validUuid}.png.logo-tmp-4242-1767190000000-deadbee`, // 7 hex chars
    `.${validUuid}.png.logo-tmp-4242-1767190000000-DEADBEEF`, // uppercase hex
    `.not-a-uuid.png.logo-tmp-4242-1767190000000-deadbeef`,
  ];
  for (const name of rejectedAssets) {
    assert.equal(isOrphanTempFilename('assets', name), false, `assets must reject ${name}`);
  }

  assert.equal(isOrphanTempFilename('root', '.media-delete-tx-abc123.json'), false);
  assert.equal(isOrphanTempFilename('root', 'station.json'), false);
  assert.equal(isOrphanTempFilename('root', 'library.json'), false);
});

test('OM-16B.2 cleanupOrphanTempsSync and cleanupOrphanTemps achieve strict parity and protect symlinks, decoys, matching dirs, and external witness', async () => {
  const outer = mkdtempSync(join(tmpdir(), 'obs16b2-parity-'));
  const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');
  try {
    const extWitness = join(outer, 'external-witness.bin');
    const extWitnessBuf = Buffer.from('EXTERNAL-WITNESS-OM16B2');
    writeFileSync(extWitness, extWitnessBuf);
    const extBackupDir = join(outer, 'external-backup-dir');
    mkdirSync(extBackupDir, { recursive: true });
    const extBackupFile = join(extBackupDir, 'keep.txt');
    writeFileSync(extBackupFile, 'KEEP-EXT-DIR');

    const uuid1 = randomUUID();
    const uuid2 = randomUUID();
    const uuid3 = randomUUID();
    const uuid4 = randomUUID();
    const validPartial = `.${uuid1}.partial-5555-1767190000000`;
    const validLogoPng = uniqueTempPath(join('assets', `${uuid2}.png`), 'logo-tmp').split('/').pop()!;
    const validLogoJpg = uniqueTempPath(join('assets', `${uuid3}.jpg`), 'logo-tmp').split('/').pop()!;
    const validLogoWebp = uniqueTempPath(join('assets', `${uuid4}.webp`), 'logo-tmp').split('/').pop()!;
    const dirWithPartialName = `.${randomUUID()}.partial-5556-1767190000001`;
    const dirWithLogoName = `.${randomUUID()}.png.logo-tmp-5556-1767190000001-aabbccdd`;
    const symPartialName = `.${randomUUID()}.partial-5557-1767190000002`;
    const symLogoName = `.${randomUUID()}.webp.logo-tmp-5557-1767190000002-11223344`;

    const buildTree = (root: string) => {
      mkdirSync(join(root, 'media', dirWithPartialName), { recursive: true });
      mkdirSync(join(root, 'assets', dirWithLogoName), { recursive: true });
      mkdirSync(join(root, 'backups', '.creating-stage-real'), { recursive: true });
      mkdirSync(join(root, 'quarantine'), { recursive: true });

      // Legitimate orphans to clean (6 total)
      writeFileSync(join(root, 'legacy.tmp'), 'tmp');
      writeFileSync(join(root, 'media', validPartial), 'half-media');
      writeFileSync(join(root, 'assets', validLogoPng), 'half-png');
      writeFileSync(join(root, 'assets', validLogoJpg), 'half-jpg');
      writeFileSync(join(root, 'assets', validLogoWebp), 'half-webp');
      writeFileSync(join(root, 'backups', '.creating-stage-real', 'part.json'), '{}');

      // Protected files & boundaries
      writeFileSync(join(root, 'station.json'), '{"v":1}');
      writeFileSync(join(root, 'library.json'), '{"version":1,"assets":[],"episodes":[]}');
      writeFileSync(join(root, '.media-delete-tx-999.json'), '{"stage":"staged"}');
      writeFileSync(join(root, 'media', `${uuid1}.png`), 'CANONICAL-MEDIA');
      writeFileSync(join(root, 'media', `.media-delete-staged-${uuid1}-tx999`), 'STAGED-DELETE');
      writeFileSync(join(root, 'assets', `${uuid2}.png`), 'CANONICAL-LOGO');
      writeFileSync(join(root, 'quarantine', 'evidence.tmp'), 'KEEP-QUARANTINE');
      writeFileSync(join(root, validPartial), 'WRONG-DIR-ROOT');
      writeFileSync(join(root, 'assets', validPartial), 'WRONG-DIR-ASSETS');
      writeFileSync(join(root, 'media', validLogoPng), 'WRONG-DIR-MEDIA');
      writeFileSync(join(root, 'media', '.invalid-uuid.partial-5555-1767190000000'), 'DECOY-MEDIA');
      writeFileSync(join(root, 'assets', `.${uuid2}.gif.logo-tmp-5555-1767190000000-deadbeef`), 'DECOY-GIF');
      writeFileSync(join(root, 'media', dirWithPartialName, 'inside.txt'), 'KEEP-DIR');
      writeFileSync(join(root, 'assets', dirWithLogoName, 'inside.txt'), 'KEEP-DIR');

      // Symlinks (must NOT be followed or deleted)
      symlinkSync(extWitness, join(root, 'media', symPartialName));
      symlinkSync(extWitness, join(root, 'assets', symLogoName));
      symlinkSync(extBackupDir, join(root, 'backups', '.creating-symlink-witness'));
    };

    const syncDir = join(outer, 'sync-tree');
    const asyncDir = join(outer, 'async-tree');
    buildTree(syncDir);
    buildTree(asyncDir);

    const relSync = cleanupOrphanTempsSync(syncDir).map(p => relative(syncDir, p)).sort();
    const relAsync = (await cleanupOrphanTemps(asyncDir)).map(p => relative(asyncDir, p)).sort();

    assert.deepEqual(relSync, relAsync, 'sync and async cleanup MUST remove the exact same paths');
    assert.equal(relSync.length, 6);
    assert.deepEqual(relSync, [
      join('assets', validLogoJpg),
      join('assets', validLogoPng),
      join('assets', validLogoWebp),
      join('backups', '.creating-stage-real'),
      'legacy.tmp',
      join('media', validPartial),
    ].sort());

    for (const root of [syncDir, asyncDir]) {
      assert.equal(readFileSync(join(root, 'media', `${uuid1}.png`), 'utf8'), 'CANONICAL-MEDIA');
      assert.equal(readFileSync(join(root, 'assets', `${uuid2}.png`), 'utf8'), 'CANONICAL-LOGO');
      assert.equal(existsSync(join(root, '.media-delete-tx-999.json')), true);
      assert.equal(existsSync(join(root, 'media', `.media-delete-staged-${uuid1}-tx999`)), true);
      assert.equal(existsSync(join(root, 'quarantine', 'evidence.tmp')), true);
      assert.equal(existsSync(join(root, validPartial)), true);
      assert.equal(existsSync(join(root, 'assets', validPartial)), true);
      assert.equal(existsSync(join(root, 'media', validLogoPng)), true);
      assert.equal(existsSync(join(root, 'media', '.invalid-uuid.partial-5555-1767190000000')), true);
      assert.equal(existsSync(join(root, 'assets', `.${uuid2}.gif.logo-tmp-5555-1767190000000-deadbeef`)), true);
      assert.equal(existsSync(join(root, 'media', dirWithPartialName, 'inside.txt')), true);
      assert.equal(existsSync(join(root, 'assets', dirWithLogoName, 'inside.txt')), true);
      assert.equal(lstatSync(join(root, 'media', symPartialName)).isSymbolicLink(), true);
      assert.equal(lstatSync(join(root, 'assets', symLogoName)).isSymbolicLink(), true);
      assert.equal(lstatSync(join(root, 'backups', '.creating-symlink-witness')).isSymbolicLink(), true);
    }

    assert.equal(sha(readFileSync(extWitness)), sha(extWitnessBuf));
    assert.equal(readFileSync(extBackupFile, 'utf8'), 'KEEP-EXT-DIR');

    // Idempotent second run
    assert.deepEqual(cleanupOrphanTempsSync(syncDir), []);
    assert.deepEqual(await cleanupOrphanTemps(asyncDir), []);

    // Symlinked media/ subdir pointing outside dataDir must NEVER be traversed
    const escapeRoot = join(outer, 'escape-tree');
    const externalMedia = join(outer, 'external-media');
    mkdirSync(escapeRoot, { recursive: true });
    mkdirSync(externalMedia, { recursive: true });
    writeFileSync(join(externalMedia, validPartial), 'OUTSIDE-PARTIAL');
    symlinkSync(externalMedia, join(escapeRoot, 'media'));
    assert.deepEqual(cleanupOrphanTempsSync(escapeRoot), []);
    assert.deepEqual(await cleanupOrphanTemps(escapeRoot), []);
    assert.equal(existsSync(join(externalMedia, validPartial)), true);
  } finally {
    rmSync(outer, { recursive: true, force: true });
  }
});

test('OM-16B.2 cleanup respects .writer.lock ownership, .restore-journal.json recovery lockout, and activeTempPaths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs16b2-guards-'));
  try {
    mkdirSync(join(dir, 'media'), { recursive: true });
    mkdirSync(join(dir, 'assets'), { recursive: true });
    const orphanA = join(dir, 'media', `.${randomUUID()}.partial-8888-1767190000000`);
    const activeB = join(dir, 'media', `.${randomUUID()}.partial-${process.pid}-1767190000001`);
    const legacyTmp = join(dir, 'station.json.tmp');
    writeFileSync(orphanA, 'orphan-a');
    writeFileSync(activeB, 'active-b');
    writeFileSync(legacyTmp, 'legacy');

    // 1. Foreign .writer.lock blocks BOTH sync & async cleanup
    writeFileSync(join(dir, '.writer.lock'), JSON.stringify({ pid: process.pid + 99999, instanceId: 'foreign-writer' }));
    assert.deepEqual(cleanupOrphanTempsSync(dir), []);
    assert.deepEqual(await cleanupOrphanTemps(dir), []);
    assert.equal(existsSync(orphanA), true);
    assert.equal(existsSync(legacyTmp), true);

    // 2. Corrupt .writer.lock also fails closed
    writeFileSync(join(dir, '.writer.lock'), '{corrupt-lock');
    assert.deepEqual(cleanupOrphanTempsSync(dir), []);
    assert.deepEqual(await cleanupOrphanTemps(dir), []);
    assert.equal(existsSync(orphanA), true);

    // 3. Owned .writer.lock + .restore-journal.json (recovery locked) blocks ALL cleanup
    writeFileSync(join(dir, '.writer.lock'), JSON.stringify({ pid: process.pid, instanceId: 'self-writer' }));
    writeFileSync(join(dir, RESTORE_JOURNAL_FILE), '{"status":"COMMITTING"}');
    assert.deepEqual(cleanupOrphanTempsSync(dir), []);
    assert.deepEqual(await cleanupOrphanTemps(dir), []);
    assert.equal(existsSync(orphanA), true);
    assert.equal(existsSync(legacyTmp), true);
    rmSync(join(dir, RESTORE_JOURNAL_FILE));

    // 4. Owned .writer.lock + activeTempPaths protects activeB while cleaning orphanA and legacyTmp
    registerActiveTempPath(activeB);
    try {
      const removed = await cleanupOrphanTemps(dir);
      assert.equal(removed.length, 2);
      assert.equal(existsSync(orphanA), false);
      assert.equal(existsSync(legacyTmp), false);
      assert.equal(existsSync(activeB), true, 'active in-process upload temp must be preserved');
    } finally {
      unregisterActiveTempPath(activeB);
    }

    // 5. After unregistering, cleanup removes activeB cleanly
    const removedAfter = cleanupOrphanTempsSync(dir);
    assert.deepEqual(removedAfter, [activeB]);
    assert.equal(existsSync(activeB), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OM-16B.2 cleanup tolerates ENOENT disappearance and reports unlink failures honestly without claiming removal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs16b2-errors-'));
  try {
    mkdirSync(join(dir, 'media'), { recursive: true });
    const targetSync = join(dir, 'media', `.${randomUUID()}.partial-7777-1767190000000`);
    const targetAsync = join(dir, 'media', `.${randomUUID()}.partial-7778-1767190000001`);
    writeFileSync(targetSync, 'sync-file');
    writeFileSync(targetAsync, 'async-file');

    // EACCES on sync unlink -> does not throw, does not claim removed, file survives
    const mSyncErr = mock.method(fs, 'unlinkSync', () => {
      throw Object.assign(new Error('EACCES mock'), { code: 'EACCES' });
    });
    try {
      assert.deepEqual(cleanupOrphanTempsSync(dir), []);
    } finally {
      mSyncErr.mock.restore();
    }
    assert.equal(existsSync(targetSync), true);

    // EACCES on async unlink -> does not throw, does not claim removed, file survives
    const mAsyncErr = mock.method(fsPromises, 'unlink', async () => {
      throw Object.assign(new Error('EACCES mock'), { code: 'EACCES' });
    });
    try {
      assert.deepEqual(await cleanupOrphanTemps(dir), []);
    } finally {
      mAsyncErr.mock.restore();
    }
    assert.equal(existsSync(targetAsync), true);

    // ENOENT between lstat and unlink (file disappeared concurrently) -> does not throw & does not claim removed
    const mAsyncEnoent = mock.method(fsPromises, 'unlink', async () => {
      throw Object.assign(new Error('ENOENT mock'), { code: 'ENOENT' });
    });
    try {
      assert.deepEqual(await cleanupOrphanTemps(dir), []);
    } finally {
      mAsyncEnoent.mock.restore();
    }

    // Without mocks, both orphans are actually removed and reported
    const cleaned = await cleanupOrphanTemps(dir);
    assert.equal(cleaned.length, 2);
    assert.equal(existsSync(targetSync), false);
    assert.equal(existsSync(targetAsync), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('OM-16B.2 OM16B2_PHASE_CONTRACT evaluates V-H02.3 independently of OM16B1 and rejects incomplete or failing evidence', async () => {
  const statusModel: any = await import('../../tests-lab/om16a2/lib/statusModel.mjs');
  const {
    OM16B1_PHASE_CONTRACT,
    OM16B2_PHASE_CONTRACT,
    buildCaseRecord,
    makeAssertion,
    summarizeRunResults,
    HARNESS_STATUS,
    PRODUCT_RESULT,
    EXIT_CODES,
  } = statusModel;

  // Verify OM16B1 contract remains strictly untouched at 29 assertions and OM16B2 has 8 assertions (6 B.2 + 2 R1)
  const b1Total = OM16B1_PHASE_CONTRACT.requiredCaseAssertions['V-H02.1'].length
    + OM16B1_PHASE_CONTRACT.requiredCaseAssertions['V-H02.2'].length;
  const b2Total = OM16B2_PHASE_CONTRACT.requiredCaseAssertions['V-H02.3'].length;
  assert.equal(b1Total, 29);
  assert.equal(b2Total, 8);

  const okObs = {
    allControlsPassed: true,
    controls: OM16B2_PHASE_CONTRACT.requiredObsControlIds.map((id: string) => ({ id, passed: true })),
  };

  const makeValidH023 = (attempts = 3, runs?: number[]) => buildCaseRecord({
    caseId: 'V-H02.3',
    title: 'Temporales',
    testLevel: 'integration+http',
    scopeBoundary: 'test',
    precondition: 'pre',
    stimulus: 'stim',
    expected: 'exp',
    observed: 'obs',
    harnessStatus: HARNESS_STATUS.PASS,
    productResult: PRODUCT_RESULT.PROPERTY_VERIFIED,
    productStatusReason: 'ok',
    reproFrequency: `0/${attempts}`,
    attemptStats: { requestedAttempts: attempts, validAttempts: attempts, completedRuns: attempts },
    assertions: OM16B2_PHASE_CONTRACT.requiredCaseAssertions['V-H02.3'].map((id: string) => makeAssertion({
      id,
      description: id,
      expected: `${attempts}/${attempts}`,
      actual: `${attempts}/${attempts}`,
      status: 'PASS',
    })),
    evidence: { runs: (runs ?? Array.from({ length: attempts }, (_, i) => i + 1)).map(attempt => ({ attempt })) },
  });

  // 1. Valid 3-attempt V-H02.3 approves OM16B2 with exitCode 0 (while OM16B1 stays unapproved)
  const validSummary = summarizeRunResults({
    allCases: [makeValidH023(3)],
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(validSummary.phaseVerdicts.OM16B2.approved, true);
  assert.equal(validSummary.phaseVerdicts.OM16B2.status, 'APPROVED');
  assert.equal(validSummary.phaseVerdicts.OM16B2.mandatoryAssertionsPassed, b2Total);
  assert.equal(validSummary.phaseVerdicts.OM16B2.mandatoryAssertionsTotal, b2Total);
  assert.equal(validSummary.exitCode, EXIT_CODES.OK);
  assert.equal(validSummary.phaseVerdicts.OM16B1.approved, false);

  // 2. Zero or < 3 attempts MUST be rejected with STRICT_INCOMPLETE_EVIDENCE (exitCode 3)
  const lowAttempts = summarizeRunResults({
    allCases: [makeValidH023(1)],
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(lowAttempts.phaseVerdicts.OM16B2.approved, false);
  assert.equal(lowAttempts.phaseVerdicts.OM16B2.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(lowAttempts.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 3. Duplicate run IDs [1, 1, 3] MUST fail completeness
  const dupRuns = summarizeRunResults({
    allCases: [makeValidH023(3, [1, 1, 3])],
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(dupRuns.phaseVerdicts.OM16B2.approved, false);
  assert.equal(dupRuns.phaseVerdicts.OM16B2.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(dupRuns.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 4. Missing one mandatory assertion MUST prevent approval
  const missingAssertionCase = makeValidH023(3);
  missingAssertionCase.assertions = missingAssertionCase.assertions.slice(0, b2Total - 1);
  const missingAssertionSummary = summarizeRunResults({
    allCases: [missingAssertionCase],
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(missingAssertionSummary.phaseVerdicts.OM16B2.approved, false);
  assert.equal(missingAssertionSummary.phaseVerdicts.OM16B2.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(missingAssertionSummary.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);

  // 5. Real failing assertion MUST yield PRODUCT_VIOLATION (exitCode 1)
  const failingCase = makeValidH023(3);
  failingCase.productResult = PRODUCT_RESULT.DEFECT_REPRODUCED;
  failingCase.assertions[1].status = 'FAIL';
  const failingSummary = summarizeRunResults({
    allCases: [failingCase],
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(failingSummary.phaseVerdicts.OM16B2.approved, false);
  assert.equal(failingSummary.phaseVerdicts.OM16B2.status, 'PRODUCT_VIOLATION');
  assert.equal(failingSummary.exitCode, EXIT_CODES.STRICT_PRODUCT_VIOLATION);

  // 6. INCONCLUSIVE assertion MUST prevent approval with STRICT_INCOMPLETE_EVIDENCE (exitCode 3)
  const incCase = makeValidH023(3);
  incCase.productResult = PRODUCT_RESULT.INCONCLUSIVE;
  incCase.assertions[6].status = 'INCONCLUSIVE';
  const incSummary = summarizeRunResults({
    allCases: [incCase],
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(incSummary.phaseVerdicts.OM16B2.approved, false);
  assert.equal(incSummary.exitCode, EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE);
});

test('OM-16B.2-R1 R1.2 isOrphanTempFilename and both cleanup paths restrict new rules to RFC 4122 UUID v4 lowercase and canonical decimals', async () => {
  const witnesses = [
    // Incompatible UUID version (0 instead of 4)
    { scope: 'media' as const, rel: 'media/.12345678-1234-0123-8123-123456789abc.partial-4242-1767190000000' },
    { scope: 'assets' as const, rel: 'assets/.12345678-1234-0123-8123-123456789abc.png.logo-tmp-4242-1767190000000-deadbeef' },
    // Incompatible UUID variant (1 instead of 8/9/a/b)
    { scope: 'media' as const, rel: 'media/.12345678-1234-4123-1123-123456789abc.partial-4242-1767190000000' },
    { scope: 'assets' as const, rel: 'assets/.12345678-1234-4123-1123-123456789abc.png.logo-tmp-4242-1767190000000-deadbeef' },
    // Valid UUID v4 with non-canonical leading-zero ms (0000000000000)
    { scope: 'media' as const, rel: 'media/.12345678-1234-4123-8123-123456789abc.partial-4242-0000000000000' },
    { scope: 'assets' as const, rel: 'assets/.12345678-1234-4123-8123-123456789abc.png.logo-tmp-4242-0000000000000-deadbeef' },
    // Non-canonical leading-zero PID and ms
    { scope: 'media' as const, rel: 'media/.12345678-1234-4123-8123-123456789abc.partial-04242-1767190000000' },
    { scope: 'assets' as const, rel: 'assets/.12345678-1234-4123-8123-123456789abc.png.logo-tmp-4242-0176719000000-deadbeef' },
  ];

  for (const w of witnesses) {
    const baseName = w.rel.split('/').pop()!;
    assert.equal(isOrphanTempFilename(w.scope, baseName), false, `must reject non-producer witness: ${w.rel}`);
  }

  // Valid controls across all 4 RFC 4122 variants (8, 9, a, b) and PNG/JPG/WebP
  const validControls = [
    { scope: 'media' as const, rel: 'media/.12345678-1234-4123-8123-123456789abc.partial-4242-1767190000000' },
    { scope: 'media' as const, rel: 'media/.12345678-1234-4123-9123-123456789abc.partial-4242-1767190000000' },
    { scope: 'assets' as const, rel: 'assets/.12345678-1234-4123-a123-123456789abc.png.logo-tmp-4242-1767190000000-deadbeef' },
    { scope: 'assets' as const, rel: 'assets/.12345678-1234-4123-b123-123456789abc.jpg.logo-tmp-4242-1767190000000-deadbeef' },
    { scope: 'assets' as const, rel: `assets/.${randomUUID()}.webp.logo-tmp-4242-1767190000000-deadbeef` },
  ];
  for (const c of validControls) {
    const baseName = c.rel.split('/').pop()!;
    assert.equal(isOrphanTempFilename(c.scope, baseName), true, `must accept valid producer control: ${c.rel}`);
  }

  const root = mkdtempSync(join(tmpdir(), 'obs16b2r1-r12-'));
  try {
    for (const mode of ['sync', 'async'] as const) {
      const d = join(root, mode);
      mkdirSync(join(d, 'media'), { recursive: true });
      mkdirSync(join(d, 'assets'), { recursive: true });
      for (const w of witnesses) writeFileSync(join(d, w.rel), `KEEP:${w.rel}`);
      for (const c of validControls) writeFileSync(join(d, c.rel), `CLEAN:${c.rel}`);

      const removed = (mode === 'sync' ? cleanupOrphanTempsSync(d) : await cleanupOrphanTemps(d))
        .map(p => relative(d, p))
        .sort();
      assert.deepEqual(removed, validControls.map(c => c.rel).sort());
      for (const w of witnesses) {
        assert.equal(existsSync(join(d, w.rel)), true, `${mode} must preserve ${w.rel}`);
        assert.equal(readFileSync(join(d, w.rel), 'utf8'), `KEEP:${w.rel}`);
      }
      // Idempotent second call
      const removed2 = mode === 'sync' ? cleanupOrphanTempsSync(d) : await cleanupOrphanTemps(d);
      assert.deepEqual(removed2, []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('OM-16B.2-R1 R1.1 stationBridge Vite hooks acquire SingleWriterLock before recovery, reject 2nd writer with WRITER_LOCKED, and release cleanly on close or listen error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obs16b2r1-r11-unit-'));
  try {
    const script1 = `
      import { EventEmitter } from 'node:events';
      import { existsSync, readFileSync } from 'node:fs';
      import { join } from 'node:path';
      process.env.STDQ_DATA_DIR = ${JSON.stringify(dir)};
      const { stationBridge } = await import(${JSON.stringify(BRIDGE_MODULE)});
      const plugin = stationBridge();
      const httpServer = Object.assign(new EventEmitter(), { listening: false, address: () => ({ port: 43210 }) });
      let middlewareMounted = false;
      const fakeViteServer = {
        config: { root: process.cwd() },
        httpServer,
        middlewares: { use: () => { middlewareMounted = true; } },
        close: async () => { httpServer.emit('close'); },
      };
      await plugin.configurePreviewServer(fakeViteServer);
      httpServer.listening = true;
      httpServer.emit('listening');
      const lockExists = existsSync(join(${JSON.stringify(dir)}, '.writer.lock'));
      const lockPid = lockExists ? JSON.parse(readFileSync(join(${JSON.stringify(dir)}, '.writer.lock'), 'utf8')).pid : null;
      process.stdout.write('LOCK_READY:' + JSON.stringify({ middlewareMounted, lockExists, lockPidMatch: lockPid === process.pid }) + '\\n');
      process.stdin.resume();
      process.stdin.on('data', async (buf) => {
        if (buf.toString('utf8').includes('CLOSE')) {
          await fakeViteServer.close();
          process.stdout.write('LOCK_AFTER_CLOSE:' + existsSync(join(${JSON.stringify(dir)}, '.writer.lock')) + '\\n');
          process.exit(0);
        }
      });
    `;

    const child1 = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script1], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    try {
      const readyLine = await new Promise<string>((res, rej) => {
        let out = '';
        let err = '';
        const t = setTimeout(() => rej(new Error(`child1 timeout: ${err}`)), 8000);
        child1.stdout.on('data', (d) => {
          out += d.toString('utf8');
          const m = /LOCK_READY:([^\r\n]+)/.exec(out);
          if (m) { clearTimeout(t); res(m[1]); }
        });
        child1.stderr.on('data', (d) => { err += d.toString('utf8'); });
        child1.once('exit', (code) => { clearTimeout(t); rej(new Error(`child1 early exit ${code}: ${err}`)); });
      });
      const ready = JSON.parse(readyLine);
      assert.equal(ready.middlewareMounted, true);
      assert.equal(ready.lockExists, true);
      assert.equal(ready.lockPidMatch, true);

      // Second Vite instance on the same STDQ_DATA_DIR MUST fail fast with WRITER_LOCKED before recovery or middleware mount!
      const script2 = `
        import { EventEmitter } from 'node:events';
        process.env.STDQ_DATA_DIR = ${JSON.stringify(dir)};
        const { stationBridge } = await import(${JSON.stringify(BRIDGE_MODULE)});
        const plugin = stationBridge();
        let mounted = false;
        try {
          await plugin.configureServer({
            config: { root: process.cwd() },
            httpServer: new EventEmitter(),
            middlewares: { use: () => { mounted = true; } },
            close: async () => {},
          });
          process.stdout.write('UNEXPECTED_OK');
        } catch (err) {
          process.stdout.write(JSON.stringify({ code: err?.code, httpStatus: err?.httpStatus, mounted }));
        }
      `;
      const res2 = await new Promise<{ code: string; httpStatus: number; mounted: boolean }>((res, rej) => {
        const c2 = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script2], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        c2.stdout.on('data', (d) => { out += d.toString('utf8'); });
        c2.stderr.on('data', (d) => { err += d.toString('utf8'); });
        c2.once('exit', (code) => {
          if (code !== 0) rej(new Error(`child2 exit ${code}: ${err}`));
          else res(JSON.parse(out));
        });
      });
      assert.equal(res2.code, 'WRITER_LOCKED');
      assert.equal(res2.httpStatus, 423);
      assert.equal(res2.mounted, false);

      // Close child1 cleanly and verify .writer.lock is released
      const afterClose = await new Promise<string>((res, rej) => {
        let out = '';
        const t = setTimeout(() => rej(new Error('child1 close timeout')), 6000);
        child1.stdout.on('data', (d) => {
          out += d.toString('utf8');
          const m = /LOCK_AFTER_CLOSE:([^\r\n]+)/.exec(out);
          if (m) { clearTimeout(t); res(m[1].trim()); }
        });
        child1.stdin.write('CLOSE\n');
      });
      assert.equal(afterClose, 'false');
      assert.equal(existsSync(join(dir, '.writer.lock')), false);

      // Pre-listen error (e.g. EADDRINUSE) MUST also release .writer.lock cleanly without orphan lock
      const scriptErr = `
        import { EventEmitter } from 'node:events';
        import { existsSync } from 'node:fs';
        import { join } from 'node:path';
        process.env.STDQ_DATA_DIR = ${JSON.stringify(dir)};
        const { stationBridge } = await import(${JSON.stringify(BRIDGE_MODULE)});
        const plugin = stationBridge();
        const httpServer = Object.assign(new EventEmitter(), { listening: false });
        await plugin.configurePreviewServer({
          config: { root: process.cwd() },
          httpServer,
          middlewares: { use: () => {} },
          close: async () => {},
        });
        const heldBeforeErr = existsSync(join(${JSON.stringify(dir)}, '.writer.lock'));
        httpServer.emit('error', Object.assign(new Error('EADDRINUSE'), { code: 'EADDRINUSE' }));
        const heldAfterErr = existsSync(join(${JSON.stringify(dir)}, '.writer.lock'));
        process.stdout.write(JSON.stringify({ heldBeforeErr, heldAfterErr }));
      `;
      const errRes = await new Promise<{ heldBeforeErr: boolean; heldAfterErr: boolean }>((res, rej) => {
        const c3 = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', scriptErr], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        c3.stdout.on('data', (d) => { out += d.toString('utf8'); });
        c3.stderr.on('data', (d) => { err += d.toString('utf8'); });
        c3.once('exit', (code) => {
          if (code !== 0) rej(new Error(`child3 exit ${code}: ${err}`));
          else res(JSON.parse(out));
        });
      });
      assert.equal(errRes.heldBeforeErr, true);
      assert.equal(errRes.heldAfterErr, false);
    } finally {
      try { child1.kill('SIGKILL'); } catch { /* ignore */ }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// OM-16B.3: Episode & rundown persistence integrity (H03.1 & H03.2)
// =============================================================================

function makeTestEpisode(id: string, title: string, blocks: string[], tags: string[] = ['base']) {
  return {
    id,
    number: 16,
    season: 1,
    title,
    subtitle: 'Subtítulo de prueba',
    date: '2026-12-31',
    description: 'Descripción sintética',
    hosts: [{ id: 'h-1', name: 'Ignacio', role: 'Conductor' }],
    tags,
    rundown: blocks.map((b, i) => ({
      id: b,
      order: i + 1,
      timePlanned: `20:0${i}:00`,
      title: `Bloque ${b}`,
      presenter: 'Host',
      durationSeconds: 300,
      obsSceneTarget: 'Escena Principal',
      graphicComponents: [],
      notes: '',
      status: 'pending' as const,
    })),
    questions: [],
    phrases: [],
    scriptures: [],
    quotes: [],
    tickerNews: [],
    assetIds: [],
  };
}

test('OM-16B.3: diffEpisodeFields and mergeEpisodeEdits preserve newer rundown on tag edit and detect true field conflict', () => {
  const r1 = makeTestEpisode('ep-merge-1', 'Episodio Merge', ['b1', 'b2', 'b3'], ['inicial']);
  const r2 = makeTestEpisode('ep-merge-1', 'Episodio Merge', ['b3', 'b1', 'b2'], ['inicial']);
  const tagEditFromR1 = { ...structuredClone(r1), tags: ['inicial', 'etiqueta-nueva'] };

  assert.deepEqual(diffEpisodeFields(r1, tagEditFromR1), ['tags']);

  // Disjoint edit: tag changed from R1 while server moved rundown to R2 -> preserves R2 + new tag
  const merged = mergeEpisodeEdits({ base: r1, current: r2, edited: tagEditFromR1, changedFields: ['tags'] });
  assert.equal(merged.ok, true);
  if (merged.ok) {
    assert.deepEqual(merged.merged.rundown.map(b => b.id), ['b3', 'b1', 'b2']);
    assert.deepEqual(merged.merged.tags, ['inicial', 'etiqueta-nueva']);
  }

  // True conflict: both server and client edited `tags` differently from R1
  const r2WithTag = { ...structuredClone(r2), tags: ['inicial', 'tag-servidor'] };
  const conflict = mergeEpisodeEdits({ base: r1, current: r2WithTag, edited: tagEditFromR1, changedFields: ['tags'] });
  assert.equal(conflict.ok, false);
  if (!conflict.ok) {
    assert.equal(conflict.code, 'EPISODE_CONFLICT');
    assert.ok(conflict.conflicts.some(c => c.field === 'tags'));
  }

  // Cross-ID contamination must be rejected
  const otherEp = makeTestEpisode('ep-merge-2', 'Otro episodio', ['x1'], ['otro']);
  const crossId = mergeEpisodeEdits({ base: r1, current: r2, edited: otherEp });
  assert.equal(crossId.ok, false);
  if (!crossId.ok) {
    assert.equal(crossId.code, 'EPISODE_ID_MISMATCH');
  }

  // Legitimate reorder from matching R2 -> applies R3 cleanly
  const r3 = makeTestEpisode('ep-merge-1', 'Episodio Merge', ['b2', 'b3', 'b1'], ['inicial']);
  const reorder = mergeEpisodeEdits({ base: r2, current: r2, edited: r3, changedFields: ['rundown'] });
  assert.equal(reorder.ok, true);
  if (reorder.ok) {
    assert.deepEqual(reorder.merged.rundown.map(b => b.id), ['b2', 'b3', 'b1']);
  }
});

test('OM-16B.3: coordinated PATCH /api/station/state syncs library, enforces symmetric validation, and deduplicates clientMutationId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stdq-om16b3-coord-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'stdq-om16b3-static-'));
  const srv = await startIsolatedServer(dir, staticDir);
  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const ep1 = makeTestEpisode('ep-coord-1', 'Episodio Coordinado', ['b1', 'b2', 'b3'], ['v1']);
    const mutationId = `mut-${randomUUID()}`;

    const res1 = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: ep1, syncLibrary: true, clientMutationId: mutationId }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json() as any;
    assert.equal(body1.ok, true);
    assert.equal(body1.episode.id, 'ep-coord-1');
    assert.equal(body1.library.episodes.find((e: any) => e.id === 'ep-coord-1')?.title, 'Episodio Coordinado');

    // Read-only mutation lookup confirms committed mutation without writing
    const lookupRes = await fetch(`${baseUrl}/api/station/state?mutationId=${encodeURIComponent(mutationId)}`);
    assert.equal(lookupRes.status, 200);
    const lookupBody = await lookupRes.json() as any;
    assert.equal(lookupBody.mutationStatus?.committed, true);

    // Replaying exact same clientMutationId is idempotent
    const replayRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: ep1, syncLibrary: true, clientMutationId: mutationId }),
    });
    assert.equal(replayRes.status, 200);
    const replayBody = await replayRes.json() as any;
    assert.equal(replayBody.idempotentReplay, true);

    // Symmetric validation: whitespace title rejected 400 in BOTH endpoints without mutating stores
    const badEp = { ...ep1, title: '    ' };
    const badState = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: badEp, syncLibrary: true }),
    });
    const badLib = await fetch(`${baseUrl}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: badEp }),
    });
    assert.equal(badState.status, 400);
    assert.equal(badLib.status, 400);

    const verifyState = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const verifyLib = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.equal(verifyState.state.episode.title, 'Episodio Coordinado');
    assert.equal(verifyLib.library.episodes.find((e: any) => e.id === 'ep-coord-1')?.title, 'Episodio Coordinado');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('OM-16B.3: partial persistence on library.json (EISDIR) returns 503 PARTIAL_PERSISTENCE, writes journal, and recovers cleanly on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stdq-om16b3-partial-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'stdq-om16b3-static-'));
  let srv = await startIsolatedServer(dir, staticDir);
  try {
    let baseUrl = `http://127.0.0.1:${srv.port}`;
    const r1 = makeTestEpisode('ep-part-1', 'Episodio Parcial', ['b1', 'b2', 'b3'], ['r1']);
    const seedRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: r1, syncLibrary: true }),
    });
    assert.equal(seedRes.status, 200);

    // Induce deterministic EISDIR on library.json while station.json remains writable
    const libPath = join(dir, 'library.json');
    const savedLibBytes = readFileSync(libPath);
    rmSync(libPath);
    mkdirSync(libPath);

    const r2 = makeTestEpisode('ep-part-1', 'Episodio Parcial', ['b3', 'b2', 'b1'], ['r1', 'r2']);
    const partialRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: r2, syncLibrary: true, episodeBase: r1, episodeChangedFields: ['rundown', 'tags'] }),
    });
    assert.equal(partialRes.status, 503);
    const partialBody = await partialRes.json() as any;
    assert.equal(partialBody.code, 'PARTIAL_PERSISTENCE');
    assert.equal(partialBody.stationSaved, true);
    assert.equal(partialBody.librarySaved, false);
    assert.equal(existsSync(join(dir, '.episode-sync-journal.json')), true);

    // Stop server, restore library.json (still at R1), restart -> journal auto-reconciles library.json to R2!
    await srv.stop();
    rmSync(libPath, { recursive: true, force: true });
    writeFileSync(libPath, savedLibBytes);

    srv = await startIsolatedServer(dir, staticDir);
    baseUrl = `http://127.0.0.1:${srv.port}`;
    const afterRestartState = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const afterRestartLib = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.deepEqual(afterRestartState.state.episode.rundown.map((b: any) => b.id), ['b3', 'b2', 'b1']);
    assert.deepEqual(afterRestartLib.library.episodes.find((e: any) => e.id === 'ep-part-1')?.rundown.map((b: any) => b.id), ['b3', 'b2', 'b1']);
    assert.equal(afterRestartState.episodeSync?.diverged, false);
    assert.equal(existsSync(join(dir, '.episode-sync-journal.json')), false);

    // Protection check: stale journal must NEVER overwrite a newer station/library revision on restart
    await srv.stop();
    writeFileSync(join(dir, '.episode-sync-journal.json'), JSON.stringify({
      version: 1,
      txId: 'stale-journal-test',
      stage: 'LIBRARY_PENDING',
      episodeId: 'ep-part-1',
      targetEpisode: r1,
      stationRevision: 0,
      stationEpoch: 'old-epoch',
      createdAt: new Date(Date.now() - 60_000).toISOString(),
    }));
    srv = await startIsolatedServer(dir, staticDir);
    baseUrl = `http://127.0.0.1:${srv.port}`;
    const protectedLib = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.deepEqual(protectedLib.library.episodes.find((e: any) => e.id === 'ep-part-1')?.rundown.map((b: any) => b.id), ['b3', 'b2', 'b1']);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('OM-16B.3: stale R1 tag save never reverts active R2 rundown and inactive edits leave active episode untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stdq-om16b3-h032-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'stdq-om16b3-static-'));
  const srv = await startIsolatedServer(dir, staticDir);
  try {
    const baseUrl = `http://127.0.0.1:${srv.port}`;
    const r1 = makeTestEpisode('ep-h032-active', 'Episodio Activo', ['b1', 'b2', 'b3'], ['base']);
    const inactive = makeTestEpisode('ep-h032-inactive', 'Episodio Archivado', ['a1', 'a2'], ['archivo']);

    await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: r1, syncLibrary: true }),
    });
    await fetch(`${baseUrl}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: inactive }),
    });

    // Advance station.json to R2 while leaving library.json at R1 (explicit divergence)
    const r2 = makeTestEpisode('ep-h032-active', 'Episodio Activo', ['b3', 'b1', 'b2'], ['base']);
    const advRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: r2 }),
    });
    assert.equal(advRes.status, 200);

    // Client with stale R1 edits ONLY tags and saves via coordinated PATCH -> R2 rundown preserved in BOTH stores!
    const staleTagEdit = { ...structuredClone(r1), tags: ['base', 'etiqueta-h032'] };
    const coordRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        episode: staleTagEdit,
        syncLibrary: true,
        episodeBase: r1,
        episodeChangedFields: ['tags'],
      }),
    });
    assert.equal(coordRes.status, 200);
    const stAfter = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const libAfter = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.deepEqual(stAfter.state.episode.rundown.map((b: any) => b.id), ['b3', 'b1', 'b2']);
    assert.deepEqual(libAfter.library.episodes.find((e: any) => e.id === 'ep-h032-active')?.rundown.map((b: any) => b.id), ['b3', 'b1', 'b2']);
    assert.ok(stAfter.state.episode.tags.includes('etiqueta-h032'));
    assert.ok(libAfter.library.episodes.find((e: any) => e.id === 'ep-h032-active')?.tags.includes('etiqueta-h032'));

    // Edit inactive episode -> active episode remains untouched
    const inactiveUpdated = { ...structuredClone(inactive), tags: ['archivo', 'editado'] };
    const inactRes = await fetch(`${baseUrl}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: inactiveUpdated, baseEpisode: inactive, changedFields: ['tags'] }),
    });
    assert.equal(inactRes.status, 200);
    const stCheck = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    assert.equal(stCheck.state.episode.id, 'ep-h032-active');
    assert.deepEqual(stCheck.state.episode.rundown.map((b: any) => b.id), ['b3', 'b1', 'b2']);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('OM-16B.3: OM16B3_PHASE_CONTRACT independently certifies 12/12 with >=3 attempts and preserves B.1/B.2 contracts', async () => {
  const statusMod = await import('../../tests-lab/om16a2/lib/statusModel.mjs');
  const countContract = (c: { requiredCaseAssertions: Record<string, readonly string[]> }) =>
    Object.values(c.requiredCaseAssertions).reduce((sum, arr) => sum + arr.length, 0);
  assert.equal(countContract(statusMod.OM16B1_PHASE_CONTRACT), 29);
  assert.equal(countContract(statusMod.OM16B2_PHASE_CONTRACT), 8);
  assert.equal(countContract(statusMod.OM16B3_PHASE_CONTRACT), 12);

  const makeFullB3Cases = (attempts = 3, dropId?: string, dupId?: string, forceStatus?: string) => {
    const cases: any[] = [];
    for (const [caseId, ids] of Object.entries(statusMod.OM16B3_PHASE_CONTRACT.requiredCaseAssertions) as [string, readonly string[]][]) {
      const assertions: any[] = [];
      for (const id of ids) {
        if (id === dropId) continue;
        assertions.push({
          id,
          status: forceStatus && id === ids[0] ? forceStatus : 'PASS',
          mandatory: true,
        });
        if (id === dupId) {
          assertions.push({ id, status: 'PASS', mandatory: true });
        }
      }
      cases.push({
        caseId,
        harnessStatus: statusMod.HARNESS_STATUS.PASS,
        productResult: assertions.every(a => a.status === 'PASS')
          ? statusMod.PRODUCT_RESULT.PROPERTY_VERIFIED
          : statusMod.PRODUCT_RESULT.INCONCLUSIVE,
        executionStatus: statusMod.EXECUTION_STATUS.EXECUTED,
        attemptStats: { requested: attempts, completed: attempts, valid: attempts },
        evidence: { runs: Array.from({ length: attempts }, (_, i) => ({ attempt: i + 1 })) },
        assertions,
      });
    }
    return cases;
  };
  const okObs = {
    allControlsPassed: true,
    controls: statusMod.OM16B3_PHASE_CONTRACT.requiredObsControlIds.map((id: string) => ({ id, passed: true })),
  };

  // Valid 12/12 with 3 attempts -> APPROVED, exit 0
  const approved = statusMod.summarizeRunResults({
    allCases: makeFullB3Cases(3),
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(approved.phaseVerdicts.OM16B3.status, 'APPROVED');
  assert.equal(approved.exitCode, 0);

  // < 3 attempts -> INCOMPLETE_EVIDENCE, exit 3
  const tooFew = statusMod.summarizeRunResults({
    allCases: makeFullB3Cases(1),
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(tooFew.phaseVerdicts.OM16B3.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(tooFew.exitCode, 3);

  // Missing 1 assertion -> INCOMPLETE_EVIDENCE, exit 3
  const missing = statusMod.summarizeRunResults({
    allCases: makeFullB3Cases(3, 'H03.2-A4-R13-STALE-LIST-ACTIVATION-PRESERVES-B2-AND-NO-RESURRECT'),
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(missing.phaseVerdicts.OM16B3.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(missing.exitCode, 3);

  // Duplicate assertion -> INCOMPLETE_EVIDENCE, exit 3
  const dup = statusMod.summarizeRunResults({
    allCases: makeFullB3Cases(3, undefined, 'H03.1-A7-R11-STATION-COMMIT-BEFORE-JOURNAL-STAGE2-RECOVERED'),
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(dup.phaseVerdicts.OM16B3.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(dup.exitCode, 3);

  // Inconclusive assertion -> INCOMPLETE_EVIDENCE, exit 3
  const inconc = statusMod.summarizeRunResults({
    allCases: makeFullB3Cases(3, undefined, undefined, 'INCONCLUSIVE'),
    obsControlsReport: okObs,
    strictMode: true,
  });
  assert.equal(inconc.phaseVerdicts.OM16B3.status, 'INCOMPLETE_EVIDENCE');
  assert.equal(inconc.exitCode, 3);
});

test('OM-16B.3-R1 (R1.1): STATION_PENDING journal reconciles committed A2 on restart and preserves A1 when uncommitted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stdq-om16b3r1-r11-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'stdq-om16b3r1-static-'));
  let srv = await startIsolatedServer(dir, staticDir);
  try {
    let baseUrl = `http://127.0.0.1:${srv.port}`;
    const a1 = makeTestEpisode('ep-r11-a', 'R11 Episodio A1', ['b1', 'b2', 'b3'], ['a1']);
    const a2 = makeTestEpisode('ep-r11-a', 'R11 Episodio A2', ['b1', 'b2', 'b3'], ['a1', 'a2']);

    const seed = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: a1, syncLibrary: true }),
    });
    assert.equal(seed.status, 200);
    const seedBody = await seed.json() as any;

    // Simulate crash AFTER station.json persisted A2 (without library.json update) while journal remained STATION_PENDING
    const commitStationOnly = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: a2 }),
    });
    assert.equal(commitStationOnly.status, 200);
    const a2Body = await commitStationOnly.json() as any;
    await srv.stop();

    writeFileSync(join(dir, '.episode-sync-journal.json'), JSON.stringify({
      version: 1,
      txId: 'r11-stage1-committed',
      stage: 'STATION_PENDING',
      episodeId: a2.id,
      previousRevision: seedBody.revision,
      expectedStationRevision: a2Body.revision,
      stationRevision: seedBody.revision,
      stationEpoch: seedBody.epoch,
      targetEpisode: a2,
      createdAt: new Date().toISOString(),
    }));

    // Restart 1 -> recovers A2 into library.json and clears journal cleanly
    srv = await startIsolatedServer(dir, staticDir);
    baseUrl = `http://127.0.0.1:${srv.port}`;
    const stAfterR1 = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const libAfterR1 = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.equal(stAfterR1.state.episode.title, 'R11 Episodio A2');
    assert.equal(libAfterR1.library.episodes.find((e: any) => e.id === a2.id)?.title, 'R11 Episodio A2');
    assert.equal(stAfterR1.episodeSync?.diverged, false);
    assert.equal(existsSync(join(dir, '.episode-sync-journal.json')), false);

    // Simulate crash BEFORE station.json replaced (station still at A2 revision, journal expects next revision for A3)
    const a3 = makeTestEpisode('ep-r11-a', 'R11 Episodio A3 Uncommitted', ['b1', 'b2', 'b3'], ['a3']);
    await srv.stop();
    writeFileSync(join(dir, '.episode-sync-journal.json'), JSON.stringify({
      version: 1,
      txId: 'r11-stage1-uncommitted',
      stage: 'STATION_PENDING',
      episodeId: a3.id,
      previousRevision: a2Body.revision,
      expectedStationRevision: a2Body.revision + 1,
      stationRevision: a2Body.revision,
      stationEpoch: a2Body.epoch,
      targetEpisode: a3,
      createdAt: new Date().toISOString(),
    }));

    srv = await startIsolatedServer(dir, staticDir);
    baseUrl = `http://127.0.0.1:${srv.port}`;
    const stUncommitted = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const libUncommitted = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.equal(stUncommitted.state.episode.title, 'R11 Episodio A2');
    assert.equal(libUncommitted.library.episodes.find((e: any) => e.id === a2.id)?.title, 'R11 Episodio A2');
    assert.equal(stUncommitted.episodeSync?.diverged, false);
    assert.equal(existsSync(join(dir, '.episode-sync-journal.json')), false);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('OM-16B.3-R1 (R1.2): pending episode sync flushes before activation/creation and blocks safely while library.json fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stdq-om16b3r1-r12-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'stdq-om16b3r1-static-'));
  let srv = await startIsolatedServer(dir, staticDir);
  try {
    let baseUrl = `http://127.0.0.1:${srv.port}`;
    const a1 = makeTestEpisode('ep-r12-a', 'R12 A1', ['b1', 'b2'], ['a1']);
    const b1 = makeTestEpisode('ep-r12-b', 'R12 B1', ['c1', 'c2'], ['b1']);
    const a2 = makeTestEpisode('ep-r12-a', 'R12 A2', ['b2', 'b1'], ['a1', 'a2']);

    await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: a1, syncLibrary: true }),
    });
    await fetch(`${baseUrl}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: b1 }),
    });

    // Induce library.json failure via EISDIR while saving A2
    const libPath = join(dir, 'library.json');
    const savedLibBytes = readFileSync(libPath);
    rmSync(libPath);
    mkdirSync(libPath);

    const failA2 = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: a2, syncLibrary: true, episodeBase: a1, episodeChangedFields: ['title', 'rundown', 'tags'] }),
    });
    assert.equal(failA2.status, 503);

    // While failure persists: activating B1 must be blocked preserving A2 & journal
    const blockedAct = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activateEpisodeId: b1.id, syncLibrary: true }),
    });
    assert.equal(blockedAct.status, 503);
    assert.equal(existsSync(join(dir, '.episode-sync-journal.json')), true);

    // Clear failure WITHOUT calling episode.reconcile, then activate B1 -> auto-flushes A2 into library before activating B1!
    rmSync(libPath, { recursive: true, force: true });
    writeFileSync(libPath, savedLibBytes);

    const actB1 = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activateEpisodeId: b1.id, syncLibrary: true }),
    });
    assert.equal(actB1.status, 200);

    // Restart and verify B1 active AND A2 preserved in library.json!
    await srv.stop();
    srv = await startIsolatedServer(dir, staticDir);
    baseUrl = `http://127.0.0.1:${srv.port}`;
    const stRestart = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const libRestart = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.equal(stRestart.state.episode.id, b1.id);
    assert.equal(libRestart.library.episodes.find((e: any) => e.id === a2.id)?.title, 'R12 A2');
    assert.deepEqual(libRestart.library.episodes.find((e: any) => e.id === a2.id)?.rundown.map((x: any) => x.id), ['b2', 'b1']);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});

test('OM-16B.3-R1 (R1.3): activateEpisodeId resolves authoritative B2, rejects deleted target 404, and blocks stale raw B1 overwrite 409', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stdq-om16b3r1-r13-'));
  const staticDir = mkdtempSync(join(tmpdir(), 'stdq-om16b3r1-static-'));
  let srv = await startIsolatedServer(dir, staticDir);
  try {
    let baseUrl = `http://127.0.0.1:${srv.port}`;
    const a1 = makeTestEpisode('ep-r13-a', 'R13 A Active', ['a1', 'a2'], ['a']);
    const b1 = makeTestEpisode('ep-r13-b', 'R13 B1 Stale', ['b1', 'b2'], ['b1']);
    const b2 = makeTestEpisode('ep-r13-b', 'R13 B2 Current', ['b1-mod', 'b2'], ['b2']);

    await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: a1, syncLibrary: true }),
    });
    await fetch(`${baseUrl}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: b1 }),
    });
    await fetch(`${baseUrl}/api/station/library`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'episode.save', episode: b2 }),
    });

    // Legacy stale object PATCH without activateEpisodeId must reject 409 EPISODE_CONFLICT leaving A & B2 untouched
    const rawStale = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ episode: b1, syncLibrary: true }),
    });
    assert.equal(rawStale.status, 409);
    const rawStaleBody = await rawStale.json() as any;
    assert.equal(rawStaleBody.code, 'EPISODE_CONFLICT');
    assert.equal(rawStaleBody.currentEpisode?.title, 'R13 B2 Current');

    // Explicit activateEpisodeId resolves B2 inside writeQueue and activates B2 cleanly
    const actRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activateEpisodeId: b1.id, syncLibrary: true }),
    });
    assert.equal(actRes.status, 200);
    const actBody = await actRes.json() as any;
    assert.equal(actBody.episode.title, 'R13 B2 Current');
    assert.deepEqual(actBody.episode.rundown.map((x: any) => x.id), ['b1-mod', 'b2']);

    // Deleted episode ID must reject 404 EPISODE_NOT_FOUND and never recreate the deleted episode
    const delRes = await fetch(`${baseUrl}/api/station/state`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activateEpisodeId: 'ep-r13-deleted-missing', syncLibrary: true }),
    });
    assert.equal(delRes.status, 404);
    const delBody = await delRes.json() as any;
    assert.equal(delBody.code, 'EPISODE_NOT_FOUND');

    // Restart and verify B2 intact in both files and deleted ID absent
    await srv.stop();
    srv = await startIsolatedServer(dir, staticDir);
    baseUrl = `http://127.0.0.1:${srv.port}`;
    const stEnd = await (await fetch(`${baseUrl}/api/station/state`)).json() as any;
    const libEnd = await (await fetch(`${baseUrl}/api/station/library`)).json() as any;
    assert.equal(stEnd.state.episode.title, 'R13 B2 Current');
    assert.equal(libEnd.library.episodes.find((e: any) => e.id === b1.id)?.title, 'R13 B2 Current');
    assert.equal(libEnd.library.episodes.some((e: any) => e.id === 'ep-r13-deleted-missing'), false);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(staticDir, { recursive: true, force: true });
  }
});
