/**
 * OBS MASTER V10 — OM-16A.3 Mandatory OBS Simulator & SSE Observation Controls (§09).
 *
 * Proves that the observation channels (Mock OBS WebSocket v5 + Graphics Engine SSE)
 * accurately detect INTENTIONAL positive operations AND remain silent on negative controls
 * BEFORE any suite is allowed to interpret "0 writes / 0 SSE events" as evidence.
 *
 * Zero real OBS Studio usage; zero audiovisual output.
 */
import {
  connectSseWatcher,
  createIsolatedRuntimeDir,
  spawnIsolatedEngine,
} from '../lib/engineHarness.mjs';
import { connectLoopbackObsWs, startMockObsServer } from '../lib/mockObsServer.mjs';
import { buildSyntheticStation } from '../lib/syntheticFixtures.mjs';
import { DEFAULT_SEED } from '../lib/stats.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runObsSimulatorControls({ seed = DEFAULT_SEED, buildRoot = null } = {}) {
  const dirs = createIsolatedRuntimeDir('om16a3-obs-ctrl-');
  let engine = null;
  let sse = null;
  let mockObs = null;
  let obsWs = null;
  const controls = [];

  try {
    engine = await spawnIsolatedEngine({ dataDir: dirs.dataDir, keepDir: true, buildRoot });
    mockObs = await startMockObsServer(engine.port);
    const stationSeed = await buildSyntheticStation(seed + 50, { customCount: 1 });
    await engine.request('/api/station/state', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(stationSeed),
    });

    sse = connectSseWatcher(engine.baseUrl);
    await sse.ready;
    await sleep(60);

    // 1. WebSocket handshake + read RPC (negative for writes) + intentional write RPC (positive)
    obsWs = await connectLoopbackObsWs(mockObs.port);
    const markWs0 = mockObs.getRpcMark();
    const statsRes = await obsWs.request('GetStats');
    const scenesRes = await obsWs.request('GetSceneList');
    const writesAfterReads = mockObs.getWriteRpcsSince(markWs0);
    const readsAfterReads = mockObs.getReadRpcsSince(markWs0);

    controls.push({
      id: 'OBS-CTRL-1-WS-HANDSHAKE-AND-READS',
      kind: 'positive+negative',
      description: 'Handshake WebSocket v5 + lectura GetStats/GetSceneList detectada como lectura con 0 escrituras',
      passed: Boolean(
        mockObs.getStats().identifyHandshakes === 1
        && mockObs.port !== 4455
        && statsRes?.activeFps === 30
        && Array.isArray(scenesRes?.scenes)
        && readsAfterReads.length === 2
        && writesAfterReads.length === 0,
      ),
      evidence: {
        mockPort: mockObs.port,
        notDefaultPort4455: mockObs.port !== 4455,
        identifyHandshakes: mockObs.getStats().identifyHandshakes,
        readsRecorded: readsAfterReads.map((r) => r.requestType),
        writesRecorded: writesAfterReads.map((r) => r.requestType),
      },
    });

    // 2. Intentional OBS write orders (positive control for write detection)
    const markWrite0 = mockObs.getRpcMark();
    await obsWs.request('SetCurrentProgramScene', { sceneName: 'ENTREVISTA_LAB' });
    await obsWs.request('SetInputSettings', { inputName: 'GFX_LOWER_THIRD', inputSettings: { url: `${engine.baseUrl}/?overlay=lower-third&ctrl=1` } });
    const writesDetected = mockObs.getWriteRpcsSince(markWrite0);
    const obsStateAfterWrite = mockObs.getState();

    controls.push({
      id: 'OBS-CTRL-2-WRITE-ORDERS-POSITIVE',
      kind: 'positive',
      description: 'Órdenes de escritura intencionales (SetCurrentProgramScene, SetInputSettings) detectadas y clasificadas como isWrite=true',
      passed: Boolean(
        writesDetected.length === 2
        && writesDetected.some((w) => w.requestType === 'SetCurrentProgramScene')
        && writesDetected.some((w) => w.requestType === 'SetInputSettings')
        && obsStateAfterWrite.currentProgramScene === 'ENTREVISTA_LAB',
      ),
      evidence: {
        writesDetected: writesDetected.map((w) => w.requestType),
        resultingProgramScene: obsStateAfterWrite.currentProgramScene,
      },
    });

    // 3. Pure draft edit (negative control for SSE & OBS writes)
    const sseMarkDraft = sse.markUpdates();
    const obsMarkDraft = mockObs.getRpcMark();
    const editedDrafts = structuredClone(stationSeed.draftComponents);
    editedDrafts['lower-third'].content.name = 'Control Borrador Puro';
    const patchDraft = await engine.request('/api/station/state', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftComponents: editedDrafts }),
    });
    await sleep(100);
    const sseAfterDraft = sse.updatesSince(sseMarkDraft);
    const obsWritesAfterDraft = mockObs.getWriteRpcsSince(obsMarkDraft);

    controls.push({
      id: 'OBS-CTRL-3-DRAFT-EDIT-NEGATIVE',
      kind: 'negative',
      description: 'Edición exclusiva de borrador no emite SSE ni órdenes de escritura hacia OBS simulado',
      passed: patchDraft.status === 200 && sseAfterDraft.length === 0 && obsWritesAfterDraft.length === 0,
      evidence: {
        patchStatus: patchDraft.status,
        sseUpdatesEmitted: sseAfterDraft.length,
        obsWritesEmitted: obsWritesAfterDraft.length,
      },
    });

    // 4. Intentional publication (positive control for SSE + no draft field leakage)
    const sseMarkPub = sse.markUpdates();
    const pubRes = await engine.request('/api/station/publications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'publish', id: 'lower-third', confirm: 'PUBLICAR' }),
    });
    await sleep(120);
    const sseAfterPub = sse.updatesSince(sseMarkPub);
    const noDraftLeak = sseAfterPub.every(
      (ev) => !('draftComponents' in (ev.data ?? {})) && !('draftCustomComponents' in (ev.data ?? {})),
    );
    const publishedVisibleInSse = sseAfterPub.some(
      (ev) => ev.data?.components?.['lower-third']?.content?.name === 'Control Borrador Puro',
    );

    controls.push({
      id: 'OBS-CTRL-4-INTENTIONAL-PUBLISH-POSITIVE',
      kind: 'positive',
      description: 'Publicación intencional detectada en SSE con contenido publicado y sin fuga de borradores',
      passed: pubRes.status === 200 && sseAfterPub.length === 1 && publishedVisibleInSse && noDraftLeak,
      evidence: {
        publishHttpStatus: pubRes.status,
        sseUpdatesEmitted: sseAfterPub.length,
        publishedVisibleInSse,
        noDraftLeak,
      },
    });

    // 5. Visibility change (positive control in BOTH SSE and Mock OBS SetSceneItemEnabled)
    const sseMarkVis = sse.markUpdates();
    const obsMarkVis = mockObs.getRpcMark();
    const pubComponents = (await engine.request('/api/station/state')).json?.state?.components;
    const visOnComponents = structuredClone(pubComponents);
    visOnComponents['lower-third'].visibleInOBS = true;
    await engine.request('/api/station/state', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ components: visOnComponents }),
    });
    await obsWs.request('SetSceneItemEnabled', { sceneName: 'PROGRAMA_LAB', sceneItemId: 101, sceneItemEnabled: true });
    await sleep(100);
    const sseAfterVis = sse.updatesSince(sseMarkVis);
    const obsWritesAfterVis = mockObs.getWriteRpcsSince(obsMarkVis);
    const sceneItemEnabledNow = mockObs.getState().scenes.PROGRAMA_LAB.find((it) => it.sceneItemId === 101)?.sceneItemEnabled;

    // Reset visibility back to false
    visOnComponents['lower-third'].visibleInOBS = false;
    await engine.request('/api/station/state', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ components: visOnComponents }),
    });
    await obsWs.request('SetSceneItemEnabled', { sceneName: 'PROGRAMA_LAB', sceneItemId: 101, sceneItemEnabled: false });

    controls.push({
      id: 'OBS-CTRL-5-VISIBILITY-CHANGE-POSITIVE',
      kind: 'positive',
      description: 'Cambio de visibilidad intencional detectado en SSE (visibleInOBS=true) y en OBS simulado (SetSceneItemEnabled)',
      passed: Boolean(
        sseAfterVis.length >= 1
        && sseAfterVis.some((ev) => ev.data?.components?.['lower-third']?.visibleInOBS === true)
        && obsWritesAfterVis.some((w) => w.requestType === 'SetSceneItemEnabled')
        && sceneItemEnabledNow === true,
      ),
      evidence: {
        sseVisibilityUpdates: sseAfterVis.length,
        obsWriteTypes: obsWritesAfterVis.map((w) => w.requestType),
        sceneItemEnabledObserved: sceneItemEnabledNow,
      },
    });
  } finally {
    obsWs?.close();
    sse?.close();
    if (mockObs) await mockObs.close();
    if (engine) await engine.stop();
    dirs.cleanup();
  }

  const allControlsPassed = controls.length === 5 && controls.every((c) => c.passed);
  return {
    allControlsPassed,
    controls,
    note: allControlsPassed
      ? 'Canales de observación (Mock OBS WebSocket v5 + SSE Graphics Engine) validados con controles positivos y negativos antes de ejecutar las suites.'
      : 'FALLO DE VALIDACIÓN DEL SIMULADOR: no puede confiarse en la ausencia de actividad hasta reparar los controles.',
  };
}
