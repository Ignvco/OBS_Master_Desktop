import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { OBSWebSocketService } from '../../src/services/obsWebSocket.ts';
import { startMockObsServerR4 } from '../10a-r4/mockObsServerR4.mjs';

async function until(condition) {
  const deadline = performance.now() + 3500;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail('No se alcanzó el estado OBS esperado');
    await pause(10);
  }
}

for (const bus of ['Program', 'Preview']) {
  for (const mode of ['normal', 'late', 'no-event', 'read-race', 'disconnect', 'auto-reconnect']) {
    test(`${bus}: ${mode}`, { timeout: 12000 }, async t => {
      const field = 'current' + bus + 'Scene';
      const other = bus === 'Program' ? 'currentPreviewScene' : 'currentProgramScene';
      const command = 'SetCurrent' + bus + 'Scene';
      const target = bus === 'Program' ? 'ENTREVISTA_LAB' : 'PROGRAMA_LAB';
      let hold;
      let release;
      const mock = await startMockObsServerR4(41821, {
        omitSceneEvents: ['no-event', 'read-race'].includes(mode),
        interceptReply(type, respond) {
          if (type !== hold) return false;
          hold = undefined;
          release = respond;
          return true;
        },
      });
      const obs = new OBSWebSocketService({autoConnectOnInit: false, reconnectBaseDelayMs: 100, jitterRatio: 0});
      t.after(() => { obs.disconnect(); mock.close(); });
      await obs.connect({host:'127.0.0.1', port:mock.port, password:'', useSsl:false, autoConnect:mode === 'auto-reconnect'});
      const ready = () => obs.getConnectionState() === 'READY';
      await until(ready);
      const initialOther = obs.getStatus()[other];
      const mark = mock.getRpcMark();
      if (mode === 'late' || ['disconnect', 'auto-reconnect'].includes(mode)) hold = command;
      if (mode === 'read-race') hold = 'GetSceneList';
      const pending = bus === 'Program' ? obs.setProgramScene(target) : obs.setPreviewScene(target);
      const outcome = pending.then(ok => ({ok}), error => ({ok:false, error}));
      if (mode === 'late' || mode === 'read-race') {
        await until(() => release && (mode === 'read-race' || obs.getStatus()[field] === target));
        mock['externalSet' + bus]('ESCENA_EXTERNA');
        await until(() => obs.getStatus()[field] === 'ESCENA_EXTERNA');
        release();
        const result = await outcome;
        assert.equal(obs.getStatus()[field], 'ESCENA_EXTERNA');
        assert.equal(result.ok, false);
        assert.match(result.error.message, /ya no está/);
      } else if (['disconnect', 'auto-reconnect'].includes(mode)) {
        await until(() => release && obs.getStatus()[field] === target);
        mock.disconnectAll(false);
        assert.equal((await outcome).ok, false);
        if (mode === 'disconnect') await obs.connect();
        await until(ready);
        assert.equal(obs.getStatus()[field], target);
      } else {
        assert.equal((await outcome).ok, true);
        assert.equal(obs.getStatus()[field], target);
      }
      assert.equal(obs.getStatus()[field], mock.getState()[field]);
      assert.equal(obs.getStatus()[other], initialOther);
      const writes = mock.getRpcSince(mark).filter(r => r.requestType.startsWith('Set'));
      assert.deepEqual(writes.map(r => [r.requestType, r.requestData.sceneName]), [[command, target]]);
    });
  }
}
