import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import {
  PersistenceError,
  atomicWriteFile,
  atomicWriteFileSync,
  cleanupOrphanTemps,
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
