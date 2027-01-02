import { isDeepStrictEqual } from 'node:util';
import { buildCaseRecord, makeAssertion, EXECUTION_STATUS, HARNESS_STATUS, PRODUCT_RESULT } from '../lib/statusModel.mjs';

const patch = '/api/station/state';
const post = '/api/station/library';

// Exactly one coordinated commit per intention. Slow is a deliberately overlapping
// sequence: 5 moves followed by activation, checked revision by revision.
function committed(action, count = 1) {
  if (!action?.instrumented || !action.responseMatches || action.requests.length !== count ||
      action.requests.some(r => !Number.isFinite(r.ackMs) || r.ackMs < 0) || !Number.isFinite(action.ms) || !Number.isInteger(action.before) || action.fsync < 1) return false;
  if (action.name === 'edit') {
    const [r] = action.requests;
    return r.route === post && r.method === 'POST' && r.status === 200 && r.target !== action.active
      && action.after === action.before && action.catalog === 1 && !action.station && !action.journal;
  }
  return action.after === action.before + count && action.station === count && action.catalog === count
    && action.journal === 2 * count && action.requests.at(-1).saved === action.active
    && action.requests.every((r, i) => r.route === patch && r.method === 'PATCH' && r.status === 200 &&
      r.synced === true && r.revision === action.before + i + 1 && r.saved && r.saved === (r.activate || r.target));
}

function refused(action, status, id) {
  const r = action?.requests[0];
  return Boolean(id && action?.instrumented && action.requests.length === 1 && r.method === 'PATCH'
    && r.route === patch && r.status === status && r.activate === id && !r.target
    && action.before === action.after && !action.station && !action.catalog && !action.journal);
}

function verify(run) {
  const a = Object.fromEntries(run.actions.map(v => [v.name, v]));
  const b = a.create.active;
  const current = a.duplicate.active;
  const c = run.checks;
  const edits = ['create', 'duplicate', 'link', 'unlink', 'edit'];
  const trace = run.actions.flatMap(step => {
    const writes = step.requests.map(({method, route, status}) => ({method, route, status}));
    // The only outside mutation is the competing client deleting the target before retry.
    if (step.name === 'deleted') writes.unshift({ method: 'POST', route: post, status: 200 });
    return writes;
  });
  const measured = run.actions.every((step, i) => !i || step.before === run.actions[i-1].after);
  const once = name => committed(a[name]);
  const activations = (name, id) => once(name) && a[name].requests[0].activate === id;
  // Negative controls mutate copies of the trace, never the product or its counters.
  const detector = ['create', 'edit'].every(name => {
    const sample = a[name];
    return committed(sample) && !committed({ ...sample, requests: [] })
      && !committed({ ...sample, requests: [...sample.requests, ...sample.requests] })
      && !committed({ ...sample, responseMatches: false });
  });
  return [
    c.order && ['up1','up2','up3','up4','up5'].every(once)
      && activations('activateB', b) && activations('activateA', current),
    c.create && c.duplicate && c.link && c.edit && edits.every(once)
      && a.edit.requests[0].target === b && measured && isDeepStrictEqual(trace, run.proxyWrites),
    c.slow && committed(a.slow, 6) && a.slow.requests.slice(0, 5).every(r => r.target === current)
      && a.slow.requests[5].activate === b && activations('slowReturn', current),
    c.retry && refused(a.fail, 503, b) && activations('retry', b) && activations('return', current),
    c.deleted && refused(a.failDelete, 503, run.deletedId)
      && refused(a.deleted, 404, run.deletedId) && a.deleted.requests[0].code === 'EPISODE_NOT_FOUND',
    run.disk && run.restart && run.reload && run.sandbox && run.obsWrites === 0 &&
      run.sse.initialEventCount === 1 && !run.sse.errorEventCount && !run.sse.updateEventCount,
    detector,
  ];
}

const properties = [
  ['H03.3-A1-REORDER-AND-SWITCH-PRESERVED', 'Cinco movimientos y A → B → A conservan el contenido completo'],
  ['H03.3-A2-NO-DUPLICATE-LIBRARY-POSTS', 'Alta, copia, vínculo, desvínculo y edición inactiva con una confirmación, sin escrituras tardías'],
  ['H03.3-A3-SLOW-ORDER', 'Cinco órdenes confirmados en secuencia antes de activar B con el primer envío retenido'],
  ['H03.3-A4-RETRY-ACTIVATION', 'Reintento por ID tras 503 sin guardar el borrador'],
  ['H03.3-A5-DELETED-TARGET', 'Destino eliminado antes del reintento sin resurrección ni guardado lateral'],
  ['H03.3-A6-RESTART', 'Recarga y reinicio conservan ambos almacenes, sin órdenes de escritura a OBS'],
  ['H03.3-A7-DETECTOR', 'El detector rechaza cero, doble envío y respuesta incoherente para PATCH y POST'],
];

export function evaluateEpisodeSessions(sessions, attempts) {
  const runs = sessions.filter(s => s.ok && s.cases?.H03_3).map((s, i) => {
    const run = { attempt: i+1, ...s.cases.H03_3, electron: s.electronVersion,
      sandbox: s.securityAudit.allWindowsSandboxed, obsWrites: s.obsSummary.writeRpcCount };
    return { ...run, passed: verify(run).map(Boolean) };
  });
  const failures = sessions.filter(s => !s.ok).map(s => s.fatalError || s.blockedReason);
  const infra = sessions.some(s => !s.ok && s.executed);
  const complete = runs.length === attempts && runs.length > 0;
  const assertions = properties.map(([id, description], i) => {
    const passed = runs.filter(run => run.passed[i]).length;
    return makeAssertion({ id, description, expected: attempts, actual: passed, level: 'electron-ui-restart',
      status: !complete ? 'PENDING' : passed === attempts ? 'PASS' : 'FAIL' });
  });
  const defects = runs.filter(run => !run.passed.every(Boolean)).length;
  const result = !complete ? PRODUCT_RESULT.PENDING : defects ? PRODUCT_RESULT.DEFECT_REPRODUCED
    : attempts < 3 ? PRODUCT_RESULT.INCONCLUSIVE : PRODUCT_RESULT.PROPERTY_VERIFIED;
  return buildCaseRecord({
    caseId: 'V-H03.3', title: 'Acciones de episodios y escrituras confirmadas',
    testLevel: 'Electron + proxy + motor + reinicio',
    scopeBoundary: 'Clics DOM en React compilado, simulador OBS aislado',
    precondition: 'Estación, recurso previamente subido y catálogo nuevos por intento',
    stimulus: 'Biblioteca y Preparación, fallo de activación, borrado concurrente y guardado lento',
    expected: 'Una confirmación por intención válida y cero mutaciones al rechazar',
    observed: runs.map(r => r.passed).join(' / ') || 'Sin recorrido completo',
    harnessStatus: infra ? HARNESS_STATUS.FAIL : HARNESS_STATUS.PASS,
    executionStatus: complete ? EXECUTION_STATUS.EXECUTED : EXECUTION_STATUS.PENDING_EXECUTION,
    productResult: result, productStatusReason: result, reproFrequency: runs.length ? defects + '/' + runs.length : 'pendiente',
    attemptStats: { requestedAttempts: attempts, validAttempts: runs.length, completedRuns: runs.length },
    assertions, evidence: { runs, failures },
  });
}
