import test from 'node:test';
import assert from 'node:assert/strict';
import { localGraphicsState, localObsState, productionReadiness } from '../services/guardian/productionReadiness.ts';

const direct = 'DIRECT_OBS_YOUTUBE';
const external = 'EXTERNAL_PLATFORM_WORKFLOW';
const connected = { connected: true, connecting: false, isSimulated: false };
const diag = { authenticated: true, connectionState: 'READY', synchronized: true, stateFreshnessMs: 100 } as const;
const graph = { graphComplete: true, virtualCamActive: false };
const engine = {
  reachable: true, status: 'READY', stale: false, freshnessMs: 100,
  persistenceStatus: 'OK', recoveryBlocked: false, recoveryAction: 'CLEAN',
} as const;

test('YouTube directo permite la cámara apagada, activa o desconocida y requiere verificar el destino', () => {
  for (const virtualCamActive of [false, true, null]) {
    const r = productionReadiness(direct, connected, localObsState(diag, { ...graph, virtualCamActive }), localGraphicsState(engine));
    assert.equal(r.ready, true);
    assert.equal(r.cameraKnown, virtualCamActive !== null);
    assert.equal(r.cameraRequired, false);
    assert.deepEqual(r.checks.map(c => c.id), ['obs', 'graphics']);
    assert.match(r.detail, /Confirma.*YouTube/);
  }
});

test('Cambiar de perfil conserva la cámara apagada y solo bloquea el flujo externo', () => {
  for (const profile of [direct, external, direct] as const) {
    const r = productionReadiness(profile, connected, localObsState(diag, graph), 'ready');
    assert.equal(r.ready, profile === direct);
    assert.equal(r.checks.some(c => c.id === 'virtualcam' && !c.passed), profile === external);
    if (profile === external) assert.match(r.title, /inactiva/);
  }
});

test('Plataforma externa exige cámara confirmada y mantiene la comprobación en destino', () => {
  const unknown = productionReadiness(external, connected, 'unknown', 'ready');
  assert.equal(unknown.ready, false);
  assert.match(unknown.title, /sin verificar/);
  const active = productionReadiness(external, connected, 'active', 'ready');
  assert.ok(active.ready && active.checks.every(c => c.passed));
  assert.match(active.detail, /Confirma.*externa/);
});

test('Desconexión, reconexión y simulación prevalecen sobre cualquier estado de cámara anterior', () => {
  for (const status of [{ ...connected, connected: false }, { ...connected, connecting: true, connected: false },
    { ...connected, isSimulated: true }]) {
    for (const profile of [direct, external] as const) {
      const r = productionReadiness(profile, status, 'active', 'ready');
      assert.equal(r.ready, false);
      assert.equal(r.cameraKnown, false);
      assert.doesNotMatch(r.title, /cámara/i);
      assert.ok(r.checks.filter(c => c.id !== 'graphics').every(c => !c.passed));
    }
  }
});

test('OBS requiere autenticación, sincronización, grafo completo y evidencia vigente', () => {
  assert.equal(localObsState(diag, { ...graph, graphComplete: false }), 'pending');
  for (const change of [{ authenticated: false }, { synchronized: false }, { connectionState: 'DEGRADED' } as const,
    ...[null, NaN, -1, Infinity, 10_001].map(stateFreshnessMs => ({ stateFreshnessMs }))]) {
    const state = localObsState({ ...diag, ...change }, graph);
    assert.equal(state, 'pending');
    assert.equal(productionReadiness(direct, connected, state, 'ready').ready, false);
  }
  assert.equal(localObsState({ ...diag, stateFreshnessMs: 10_000 }, graph), 'inactive');
});

test('Motor desconectado, degradado o con datos vencidos bloquea ambos perfiles', () => {
  for (const change of [{ reachable: false }, { status: 'UNKNOWN' } as const, { status: 'OFFLINE' } as const,
    { status: 'DEGRADED' } as const, { stale: true }, { stale: undefined },
    ...[null, undefined, NaN, -1, Infinity, 10_001].map(freshnessMs => ({ freshnessMs }))]) {
    for (const profile of [direct, external] as const) {
      const r = productionReadiness(profile, connected, 'active', localGraphicsState({ ...engine, ...change }));
      assert.equal(r.ready, false);
      assert.equal(r.checks.find(c => !c.passed)?.id, 'graphics');
    }
  }
});

test('Solo se admite persistencia OK y recuperación CLEAN o RECOVERED sin bloqueo', () => {
  for (const change of [{ recoveryBlocked: true }, { recoveryAction: 'UNKNOWN' }, { recoveryAction: 'LOCKED' },
    { persistenceStatus: 'CORRUPT' }, { persistenceStatus: 'UNKNOWN' }]) {
    const state = localGraphicsState({ ...engine, ...change });
    assert.equal(state, 'storage');
    assert.match(productionReadiness(direct, connected, 'inactive', state).detail, /Recovery Center/);
  }
  assert.equal(localGraphicsState({ ...engine, recoveryAction: 'RECOVERED', freshnessMs: 10_000 }), 'ready');
});
