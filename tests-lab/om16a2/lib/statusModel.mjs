/**
 * OBS MASTER V10 — OM-16B.1-R1 Unified Status Model, Independent Phase Contract & Exit Codes.
 *
 * Explicitly separates:
 * 1. Technical runner/harness outcome (`harnessStatus`)
 * 2. Product functional evaluation (`productResult`)
 * 3. Execution readiness classification (`executionStatus`)
 * 4. Individual strict property assertions (`assertions`)
 * 5. Independent phase certification verdicts (e.g. `OM16B1` for V-H02.1 + V-H02.2),
 *    validated against a fixed static contract (required cases, required unique assertion IDs,
 *    minimum 3 valid attempts per scenario, and all 5 unique OBS/SSE controls).
 *
 * Invariants:
 * - An INCONCLUSIVE, PENDING, or INFRA_BLOCKED test can NEVER pass strict regression mode.
 * - Zero mandatory checks evaluated in strict mode ALWAYS returns STRICT_INCOMPLETE_EVIDENCE (3),
 *   NEVER 0 ("OK").
 * - Removing or duplicating a required assertion, or running fewer than 3 valid attempts,
 *   ALWAYS prevents OM-16B.1 phase approval (`approved=false`, `status='INCOMPLETE_EVIDENCE'`),
 *   even when diagnostic/quick runs finish technically cleanly.
 */

export const HARNESS_STATUS = Object.freeze({
  PASS: 'PASS',
  FAIL: 'FAIL',
  INFRA_ERROR: 'INFRA_ERROR',
});

export const PRODUCT_RESULT = Object.freeze({
  PROPERTY_VERIFIED: 'PROPERTY_VERIFIED',
  DEFECT_REPRODUCED: 'DEFECT_REPRODUCED',
  INCONCLUSIVE: 'INCONCLUSIVE',
  PENDING: 'PENDING',
  INFRA_BLOCKED: 'INFRA_BLOCKED',
});

export const EXECUTION_STATUS = Object.freeze({
  EXECUTED: 'IMPLEMENTED_AND_EXECUTED',
  PENDING_EXECUTION: 'IMPLEMENTED_PENDING_EXECUTION',
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  INFRA_BLOCKED: 'BLOCKED_BY_INFRASTRUCTURE',
});

/**
 * Documented differentiated exit codes:
 * - 0: Clean execution. In strict mode, AT LEAST ONE mandatory assertion was evaluated, ALL
 *      mandatory product properties were verified (0 violations, 0 inconclusive/pending/blocked),
 *      and if certifying OM-16B.1 directly, the full OM-16B.1 phase contract was satisfied.
 *      In non-strict mode (characterization, quick diagnostic, or ordinary perf), harness ran
 *      cleanly without errors (separate from OM-16B.1 certification status).
 * - 1: Strict mode product violation — at least one mandatory expected property failed (DEFECT_REPRODUCED).
 * - 2: Harness or infrastructure fatal error (e.g. simulator control failed, uncaught lab exception, driver crash).
 * - 3: Strict mode incomplete evidence — zero mandatory checks executed, missing/duplicate required
 *      assertions, fewer than 3 valid attempts when certifying OM-16B.1, or PENDING/INCONCLUSIVE/INFRA_BLOCKED.
 *
 * Precedence when exiting: 2 (harness/infra error) > 1 (confirmed product violation in strict mode) > 3 (incomplete evidence in strict mode) > 0.
 */
export const EXIT_CODES = Object.freeze({
  OK: 0,
  STRICT_PRODUCT_VIOLATION: 1,
  HARNESS_OR_INFRA_ERROR: 2,
  STRICT_INCOMPLETE_EVIDENCE: 3,
});

/**
 * Independent certification contract for OM-16B.1 (H02.1 + H02.2 + R1.1–R1.4).
 * Defined independently of runtime outputs so omitted/duplicated assertions,
 * missing OBS controls, or < 3 attempts can NEVER yield a false APPROVED verdict.
 */
export const OM16B1_PHASE_CONTRACT = Object.freeze({
  phaseName: 'OM-16B.1 (H02.1 + H02.2)',
  minAttemptsPerCase: 3,
  expectedCaseIds: Object.freeze(['V-H02.1', 'V-H02.2']),
  requiredObsControlIds: Object.freeze([
    'OBS-CTRL-1-WS-HANDSHAKE-AND-READS',
    'OBS-CTRL-2-WRITE-ORDERS-POSITIVE',
    'OBS-CTRL-3-DRAFT-EDIT-NEGATIVE',
    'OBS-CTRL-4-INTENTIONAL-PUBLISH-POSITIVE',
    'OBS-CTRL-5-VISIBILITY-CHANGE-POSITIVE',
  ]),
  requiredCaseAssertions: Object.freeze({
    'V-H02.1': Object.freeze([
      'H02.1-PRECONDITION-REFS-VERIFIED',
      'H02.1-PROTECT-PUBLISHED',
      'H02.1-PROTECT-PUBLISHED-QUERY-VARIANT',
      'H02.1-PROTECT-DRAFT_STANDARD',
      'H02.1-PROTECT-DRAFT_CUSTOM',
      'H02.1-PROTECT-PINNED_HISTORY',
      'H02.1-PROTECT-STUDIO_PRESET',
      'H02.1-PROTECT-EPISODE_ACTIVE',
      'H02.1-PROTECT-EPISODE_ARCHIVED',
      'H02.1-LIBRARY-ASSET-DELETE-NO-BYPASS',
      'H02.1-EPISODE-LINKS-PRESERVED',
      'H02.1-PINNED-HISTORY-RECOVERY',
      'H02.1-LEGITIMATE-FREE-DELETE',
      'H02.1-PROTECTED-TO-FREE-TRANSITION',
      'H02.1-SHARED-PHYSICAL-FILE-PROTECTED',
      'H02.1-FAIL-CLOSED-HOT-CACHE-TRUNCATED',
      'H02.1-STATION-MEMORY-DISK-DIVERGENCE-SAFE',
      'H02.1-PRESETS-FILE-DISAPPEARED-FAIL-CLOSED',
    ]),
    'V-H02.2': Object.freeze([
      'H02.2-A1-CATALOG-FAIL-ROLLBACK-AND-RECOVER',
      'H02.2-A2-PHYSICAL-FAIL-AND-SINGLE-RETRY',
      'H02.2-A3-CONCURRENT-REF-FIRST',
      'H02.2-A4-CONCURRENT-DELETE-FIRST-LATE-WRITE-REJECTED',
      'H02.2-A5-NON-INTERFERENCE-UNRELATED-WRITE',
      'H02.2-A6-TRUE-RACE-SERIALIZED-COHERENT',
      'H02.2-A7-INTERRUPTION-PRE-COMMIT-RECOVERY',
      'H02.2-A8-INTERRUPTION-POST-COMMIT-RECOVERY',
      'H02.2-A9-LATE-ASSET-SAVE-AFTER-DELETE-REJECTED',
      'H02.2-A10-COMMIT-ON-VALIDATED-DISK-CATALOG',
      'H02.2-A11-SAME-ID-URL-DIVERGENCE-FAIL-CLOSED',
    ]),
  }),
});

/**
 * Independent certification contract for OM-16B.2 (H02.3 — Interrupted temp recovery + R1).
 * Strictly separated from OM16B1_PHASE_CONTRACT (29 assertions preserved untouched).
 * Requires 3 valid attempts with real observed SIGKILL partials, 5/5 OBS/SSE controls,
 * and all 8 mandatory H02.3 assertions (3 original + 3 B.2 safety/boundary/concurrency + 2 R1 assertions).
 */
export const OM16B2_PHASE_CONTRACT = Object.freeze({
  phaseName: 'OM-16B.2 (H02.3)',
  minAttemptsPerCase: 3,
  expectedCaseIds: Object.freeze(['V-H02.3']),
  requiredObsControlIds: OM16B1_PHASE_CONTRACT.requiredObsControlIds,
  requiredCaseAssertions: Object.freeze({
    'V-H02.3': Object.freeze([
      'H02.3-A1-CANONICAL-AND-CONTROL-TMP',
      'H02.3-A2-SIGKILL-PARTIAL-CLEANED',
      'H02.3-A3-LOGO-TMP-CLEANED',
      'H02.3-A4-SECOND-RESTART-IDEMPOTENT-AND-PARITY',
      'H02.3-A5-STRICT-NAME-DIR-SYMLINK-BOUNDARIES',
      'H02.3-A6-ACTIVE-UPLOAD-LOCK-AND-RECOVERY-PROTECTED',
      'H02.3-A7-CROSS-INSTANCE-ACTIVE-UPLOAD-PROTECTED',
      'H02.3-A8-PRODUCER-STRICT-UUIDV4-AND-CANONICAL-NUMBERS',
    ]),
  }),
});

/**
 * Independent certification contract for OM-16B.3 / OM-16B.3-R1 (H03.1 + H03.2 — Episode & rundown integrity).
 * Strictly separated from OM16B1 (29 assertions) and OM16B2 (8 assertions).
 * Requires >= 3 complete valid attempts per case, 5/5 OBS/SSE controls, and all 12 mandatory assertions
 * (9 original OM-16B.3 + 3 OM-16B.3-R1 regressions: R1.1, R1.2, R1.3).
 */
export const OM16B3_PHASE_CONTRACT = Object.freeze({
  phaseName: 'OM-16B.3 (H03.1 + H03.2)',
  minAttemptsPerCase: 3,
  expectedCaseIds: Object.freeze(['V-H03.1', 'V-H03.2']),
  requiredObsControlIds: OM16B1_PHASE_CONTRACT.requiredObsControlIds,
  requiredCaseAssertions: Object.freeze({
    'V-H03.1': Object.freeze([
      'H03.1-A1-NORMAL-CONTROL-SYNCED-AND-RELOAD',
      'H03.1-A2-STATION-FAIL-NO-SILENT-DIVERGENCE',
      'H03.1-A3-LIBRARY-FAIL-OBSERVABLE-AND-RECOVERABLE',
      'H03.1-A4-LOST-RESPONSE-RECONCILED',
      'H03.1-A5-CRASH-BETWEEN-WRITES-RECOVERABLE',
      'H03.1-A6-SYMMETRIC-VALIDATION-WHITESPACE-TITLE',
      'H03.1-A7-R11-STATION-COMMIT-BEFORE-JOURNAL-STAGE2-RECOVERED',
      'H03.1-A8-R12-ACTIVATION-DURING-PENDING-SYNC-PRESERVES-A2',
    ]),
    'V-H03.2': Object.freeze([
      'H03.2-A1-TAG-EDIT-CONSERVES-R2-AND-RELOAD',
      'H03.2-A2-CONFLICT-SWITCH-AND-STALE-WRITE-SAFE',
      'H03.2-A3-INACTIVE-EPISODE-AND-LEGIT-REORDER',
      'H03.2-A4-R13-STALE-LIST-ACTIVATION-PRESERVES-B2-AND-NO-RESURRECT',
    ]),
  }),
});

export const OM16B4_PHASE_CONTRACT = Object.freeze({
  phaseName: 'OM-16B.4 (H03.3)',
  minAttemptsPerCase: 3,
  expectedCaseIds: Object.freeze(['V-H03.3']),
  requiredObsControlIds: OM16B1_PHASE_CONTRACT.requiredObsControlIds,
  requiredCaseAssertions: Object.freeze({
    'V-H03.3': Object.freeze([
      'H03.3-A1-REORDER-AND-SWITCH-PRESERVED',
      'H03.3-A2-NO-DUPLICATE-LIBRARY-POSTS',
      'H03.3-A3-SLOW-ORDER',
      'H03.3-A4-RETRY-ACTIVATION',
      'H03.3-A5-DELETED-TARGET',
      'H03.3-A6-RESTART',
      'H03.3-A7-DETECTOR',
    ]),
  }),
});

export function productResultToSpanishLabel(productResult) {
  switch (productResult) {
    case PRODUCT_RESULT.PROPERTY_VERIFIED:
      return 'propiedad verificada';
    case PRODUCT_RESULT.DEFECT_REPRODUCED:
      return 'reproducido';
    case PRODUCT_RESULT.INCONCLUSIVE:
      return 'inconcluso';
    case PRODUCT_RESULT.PENDING:
      return 'pendiente';
    case PRODUCT_RESULT.INFRA_BLOCKED:
      return 'bloqueado por infraestructura';
    default:
      return 'inconcluso';
  }
}

/**
 * Creates an auditable property assertion entry.
 * `status`: 'PASS' | 'FAIL' | 'PENDING' | 'INCONCLUSIVE' | 'INFRA_BLOCKED'
 */
export function makeAssertion({
  id,
  description,
  expected,
  actual,
  status,
  mandatory = true,
  level = 'integration',
  note = null,
}) {
  return {
    id,
    description,
    expected,
    actual,
    status,
    mandatory,
    level,
    ...(note ? { note } : {}),
  };
}

/**
 * Derives strict regression verdict from a list of structured assertions + harness status.
 * Never allows INCONCLUSIVE, PENDING, INFRA_BLOCKED, duplicate assertion IDs, or 0 mandatory assertions to pass strict mode.
 */
export function evaluateStrictVerdict(assertions, harnessStatus = HARNESS_STATUS.PASS) {
  if (harnessStatus !== HARNESS_STATUS.PASS) {
    return {
      strictPassed: false,
      strictVerdict: 'INFRA_ERROR',
      mandatoryTotal: 0,
      failedMandatoryIds: [],
      incompleteMandatoryIds: [],
      duplicateMandatoryIds: [],
      passedMandatoryIds: [],
    };
  }
  const mandatory = assertions.filter((a) => a.mandatory !== false);
  const seenIds = new Set();
  const duplicateIds = [];
  for (const a of mandatory) {
    if (seenIds.has(a.id)) duplicateIds.push(a.id);
    seenIds.add(a.id);
  }

  const failed = mandatory.filter((a) => a.status === 'FAIL');
  const incomplete = mandatory.filter((a) => ['PENDING', 'INCONCLUSIVE', 'INFRA_BLOCKED'].includes(a.status));
  const passed = mandatory.filter((a) => a.status === 'PASS');

  if (failed.length > 0) {
    return {
      strictPassed: false,
      strictVerdict: PRODUCT_RESULT.DEFECT_REPRODUCED,
      mandatoryTotal: mandatory.length,
      failedMandatoryIds: failed.map((a) => a.id),
      incompleteMandatoryIds: incomplete.map((a) => a.id),
      duplicateMandatoryIds: Array.from(new Set(duplicateIds)),
      passedMandatoryIds: passed.map((a) => a.id),
    };
  }
  if (duplicateIds.length > 0) {
    return {
      strictPassed: false,
      strictVerdict: PRODUCT_RESULT.INCONCLUSIVE,
      mandatoryTotal: mandatory.length,
      failedMandatoryIds: [],
      incompleteMandatoryIds: Array.from(new Set(duplicateIds)).map((id) => `DUPLICATE:${id}`),
      duplicateMandatoryIds: Array.from(new Set(duplicateIds)),
      passedMandatoryIds: passed.map((a) => a.id),
    };
  }
  if (incomplete.length > 0) {
    const hasInconclusive = incomplete.some((a) => a.status === 'INCONCLUSIVE');
    const hasBlocked = incomplete.some((a) => a.status === 'INFRA_BLOCKED');
    return {
      strictPassed: false,
      strictVerdict: hasInconclusive
        ? PRODUCT_RESULT.INCONCLUSIVE
        : hasBlocked
          ? PRODUCT_RESULT.INFRA_BLOCKED
          : PRODUCT_RESULT.PENDING,
      mandatoryTotal: mandatory.length,
      failedMandatoryIds: [],
      incompleteMandatoryIds: incomplete.map((a) => a.id),
      duplicateMandatoryIds: [],
      passedMandatoryIds: passed.map((a) => a.id),
    };
  }
  if (mandatory.length === 0) {
    return {
      strictPassed: false,
      strictVerdict: PRODUCT_RESULT.INCONCLUSIVE,
      mandatoryTotal: 0,
      failedMandatoryIds: [],
      incompleteMandatoryIds: ['NO_MANDATORY_ASSERTIONS'],
      duplicateMandatoryIds: [],
      passedMandatoryIds: [],
    };
  }
  return {
    strictPassed: true,
    strictVerdict: PRODUCT_RESULT.PROPERTY_VERIFIED,
    mandatoryTotal: mandatory.length,
    failedMandatoryIds: [],
    incompleteMandatoryIds: [],
    duplicateMandatoryIds: [],
    passedMandatoryIds: passed.map((a) => a.id),
  };
}

function validateObsControlsAgainstContract(obsControlsReport, requiredObsControlIds) {
  const controls = Array.isArray(obsControlsReport?.controls) ? obsControlsReport.controls : [];
  const seen = new Set();
  const duplicateControlIds = [];
  const byId = new Map();
  for (const ctrl of controls) {
    if (!ctrl || typeof ctrl.id !== 'string') continue;
    if (seen.has(ctrl.id)) duplicateControlIds.push(ctrl.id);
    seen.add(ctrl.id);
    byId.set(ctrl.id, ctrl);
  }
  const missingControlIds = requiredObsControlIds.filter((id) => !byId.has(id));
  const failedControlIds = requiredObsControlIds.filter((id) => byId.has(id) && byId.get(id).passed !== true);
  const passedCount = requiredObsControlIds.filter((id) => byId.get(id)?.passed === true).length;
  const valid = Boolean(
    obsControlsReport?.allControlsPassed === true
    && missingControlIds.length === 0
    && failedControlIds.length === 0
    && duplicateControlIds.length === 0
    && passedCount === requiredObsControlIds.length,
  );
  return {
    valid,
    passedCount,
    expectedCount: requiredObsControlIds.length,
    missingControlIds,
    failedControlIds,
    duplicateControlIds: Array.from(new Set(duplicateControlIds)),
  };
}

function resolveCaseAttemptCounts(caseRecord) {
  const stats = caseRecord?.attemptStats;
  const hasRunsArray = Array.isArray(caseRecord?.evidence?.runs);
  const runs = hasRunsArray ? caseRecord.evidence.runs : [];
  const recordedRuns = runs.length;

  const seenAttemptIds = new Set();
  const duplicateRunAttemptIds = [];
  let invalidRunAttemptIds = 0;
  for (const run of runs) {
    const attemptId = run && typeof run === 'object' ? run.attempt : null;
    if (!Number.isInteger(attemptId) || attemptId < 1) {
      invalidRunAttemptIds += 1;
      continue;
    }
    if (seenAttemptIds.has(attemptId)) {
      duplicateRunAttemptIds.push(attemptId);
    }
    seenAttemptIds.add(attemptId);
  }

  const requestedAttempts = stats && typeof stats === 'object' && Number.isInteger(stats.requestedAttempts)
    ? stats.requestedAttempts
    : recordedRuns;
  const validAttempts = stats && typeof stats === 'object' && Number.isInteger(stats.validAttempts)
    ? stats.validAttempts
    : recordedRuns;
  const completedRuns = stats && typeof stats === 'object' && Number.isInteger(stats.completedRuns)
    ? stats.completedRuns
    : recordedRuns;

  return {
    hasRunsArray,
    recordedRuns,
    uniqueRecordedAttempts: seenAttemptIds.size,
    duplicateRunAttemptIds: Array.from(new Set(duplicateRunAttemptIds)),
    invalidRunAttemptIds,
    requestedAttempts,
    validAttempts,
    completedRuns,
  };
}

/**
 * Evaluates a targeted phase certification verdict (OM-16B.1 = V-H02.1 + V-H02.2) against an
 * independent static contract:
 * - All required case IDs present without duplicates
 * - All 5 unique OBS/SSE controls present and passed
 * - Minimum 3 completed valid attempts per required scenario, strictly coherent with unique recorded `evidence.runs`
 * - All required unique assertion IDs present (no missing, no duplicate, no failed/incomplete)
 */
export function evaluatePhaseVerdict({
  contract = OM16B1_PHASE_CONTRACT,
  phaseName = contract.phaseName,
  expectedCaseIds = contract.expectedCaseIds,
  requiredCaseAssertions = contract.requiredCaseAssertions,
  requiredObsControlIds = contract.requiredObsControlIds,
  minAttemptsPerCase = contract.minAttemptsPerCase,
  allCases = [],
  obsControlsReport = null,
}) {
  const seenCases = new Set();
  const duplicateCases = [];
  const byId = new Map();
  for (const c of allCases) {
    if (!c || typeof c.caseId !== 'string') continue;
    if (seenCases.has(c.caseId)) duplicateCases.push(c.caseId);
    seenCases.add(c.caseId);
    if (!byId.has(c.caseId)) byId.set(c.caseId, c);
  }

  const missingCases = expectedCaseIds.filter((id) => !byId.has(id));
  const presentCases = expectedCaseIds.map((id) => byId.get(id)).filter(Boolean);
  const failedCases = [];
  const incompleteCases = [];
  const harnessFailedCases = [];
  const insufficientAttemptsCases = [];
  const missingAssertionIds = [];
  const duplicateAssertionIds = [];
  const failedAssertionIds = [];
  const incompleteAssertionIds = [];

  // Independent expected assertion denominator from static contract (never derived from received count!)
  const expectedMandatoryAssertionsTotal = expectedCaseIds.reduce(
    (sum, cid) => sum + ((requiredCaseAssertions?.[cid] ?? []).length),
    0,
  );
  let mandatoryAssertionsPassed = 0;

  for (const c of presentCases) {
    const requiredIds = requiredCaseAssertions?.[c.caseId] ?? [];
    const assertions = Array.isArray(c.assertions) ? c.assertions : [];
    const mandatoryAssertions = assertions.filter((a) => a && a.mandatory !== false);

    // Check duplicate assertion IDs within this case
    const seenAssertionIds = new Set();
    const byAssertionId = new Map();
    let caseHasDuplicates = false;
    for (const a of mandatoryAssertions) {
      if (seenAssertionIds.has(a.id)) {
        duplicateAssertionIds.push(`${c.caseId}:${a.id}`);
        caseHasDuplicates = true;
      }
      seenAssertionIds.add(a.id);
      if (!byAssertionId.has(a.id)) byAssertionId.set(a.id, a);
    }

    // Re-evaluate against static required assertion IDs independently of cached `c.strictRegression`
    let caseHasFailed = false;
    let caseHasIncomplete = false;

    for (const reqId of requiredIds) {
      const found = byAssertionId.get(reqId);
      if (!found) {
        missingAssertionIds.push(reqId);
        caseHasIncomplete = true;
      } else if (found.status === 'FAIL') {
        failedAssertionIds.push(reqId);
        caseHasFailed = true;
      } else if (found.status !== 'PASS') {
        incompleteAssertionIds.push(reqId);
        caseHasIncomplete = true;
      } else {
        mandatoryAssertionsPassed += 1;
      }
    }

    // Also honor any unexpected FAIL/incomplete on extra mandatory assertions emitted by the case
    for (const a of mandatoryAssertions) {
      if (requiredIds.includes(a.id)) continue;
      if (a.status === 'FAIL') {
        failedAssertionIds.push(a.id);
        caseHasFailed = true;
      } else if (a.status !== 'PASS') {
        incompleteAssertionIds.push(a.id);
        caseHasIncomplete = true;
      }
    }

    // Verify minimum completed valid attempts AND strict coherence with unique recorded evidence.runs (R2.4)
    const counts = resolveCaseAttemptCounts(c);
    const attemptsCoherentAndSufficient = Boolean(
      counts.hasRunsArray
      && counts.requestedAttempts >= minAttemptsPerCase
      && counts.validAttempts >= minAttemptsPerCase
      && counts.completedRuns >= minAttemptsPerCase
      && counts.recordedRuns >= minAttemptsPerCase
      && counts.invalidRunAttemptIds === 0
      && counts.duplicateRunAttemptIds.length === 0
      && counts.uniqueRecordedAttempts === counts.recordedRuns
      && counts.recordedRuns === counts.completedRuns
      && counts.completedRuns === counts.validAttempts
      && counts.validAttempts === counts.requestedAttempts,
    );
    if (!attemptsCoherentAndSufficient) {
      const extra = [];
      if (!counts.hasRunsArray) extra.push('runs=ausente');
      if (counts.duplicateRunAttemptIds.length > 0) extra.push(`dupAttempt=[${counts.duplicateRunAttemptIds.join(',')}]`);
      if (counts.invalidRunAttemptIds > 0) extra.push(`invalidAttempt=${counts.invalidRunAttemptIds}`);
      insufficientAttemptsCases.push(
        `${c.caseId} (req=${counts.requestedAttempts}, valid=${counts.validAttempts}, completed=${counts.completedRuns}, recorded=${counts.recordedRuns}, unique=${counts.uniqueRecordedAttempts}, min=${minAttemptsPerCase}${extra.length ? `, ${extra.join(', ')}` : ''})`,
      );
      caseHasIncomplete = true;
    }

    if (c.harnessStatus !== HARNESS_STATUS.PASS) {
      harnessFailedCases.push(c.caseId);
    } else if (caseHasFailed) {
      failedCases.push(c.caseId);
    } else if (caseHasIncomplete || caseHasDuplicates) {
      incompleteCases.push(c.caseId);
    }
  }

  const obsCheck = validateObsControlsAgainstContract(obsControlsReport, requiredObsControlIds);
  const duplicateRequiredCases = duplicateCases.filter((id) => expectedCaseIds.includes(id));

  const approved = Boolean(
    obsCheck.valid
    && missingCases.length === 0
    && duplicateRequiredCases.length === 0
    && harnessFailedCases.length === 0
    && failedCases.length === 0
    && failedAssertionIds.length === 0
    && incompleteCases.length === 0
    && missingAssertionIds.length === 0
    && duplicateAssertionIds.length === 0
    && insufficientAttemptsCases.length === 0
    && incompleteAssertionIds.length === 0
    && expectedMandatoryAssertionsTotal > 0
    && mandatoryAssertionsPassed === expectedMandatoryAssertionsTotal,
  );

  let status = 'APPROVED';
  let reason = `Todas las aserciones obligatorias de ${phaseName} (${mandatoryAssertionsPassed}/${expectedMandatoryAssertionsTotal}), mínimo ${minAttemptsPerCase} intentos completos por caso y los ${obsCheck.expectedCount}/${obsCheck.expectedCount} controles OBS/SSE fueron verificados.`;
  if (!obsCheck.valid) {
    if (obsCheck.failedControlIds.length > 0) {
      status = 'INFRA_ERROR';
      reason = `Fallaron controles obligatorios OBS/SSE: ${obsCheck.failedControlIds.join(', ')}.`;
    } else if (obsCheck.missingControlIds.length > 0 || obsCheck.duplicateControlIds.length > 0) {
      status = 'INCOMPLETE_EVIDENCE';
      reason = `Controles OBS/SSE incompletos o duplicados (faltan: ${obsCheck.missingControlIds.join(', ') || 'ninguno'}; duplicados: ${obsCheck.duplicateControlIds.join(', ') || 'ninguno'}).`;
    } else {
      status = 'INFRA_ERROR';
      reason = 'Los controles obligatorios del simulador OBS/SSE no quedaron validados.';
    }
  } else if (harnessFailedCases.length > 0) {
    status = 'HARNESS_ERROR';
    reason = `Error técnico en casos requeridos: ${harnessFailedCases.join(', ')}.`;
  } else if (failedCases.length > 0 || failedAssertionIds.length > 0) {
    status = 'PRODUCT_VIOLATION';
    reason = `Propiedades obligatorias violadas en: ${failedCases.join(', ')} (${failedAssertionIds.join(', ')}).`;
  } else if (missingCases.length > 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Faltan casos obligatorios de ${phaseName}: ${missingCases.join(', ')}.`;
  } else if (duplicateRequiredCases.length > 0 || duplicateAssertionIds.length > 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Identificadores duplicados invalidan la certificación: ${[...duplicateRequiredCases, ...duplicateAssertionIds].join(', ')}.`;
  } else if (missingAssertionIds.length > 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Faltan aserciones obligatorias del contrato (${mandatoryAssertionsPassed}/${expectedMandatoryAssertionsTotal}): ${missingAssertionIds.join(', ')}.`;
  } else if (insufficientAttemptsCases.length > 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Intentos insuficientes o incompletos (mínimo ${minAttemptsPerCase} por escenario): ${insufficientAttemptsCases.join('; ')}.`;
  } else if (incompleteCases.length > 0 || incompleteAssertionIds.length > 0 || expectedMandatoryAssertionsTotal === 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Evidencia incompleta/pendiente/inconclusa en: ${incompleteCases.join(', ') || 'sin aserciones obligatorias'}.`;
  }

  return {
    phaseName,
    expectedCaseIds: [...expectedCaseIds],
    minAttemptsPerCase,
    approved,
    status,
    reason,
    obsChannelValidated: obsCheck.valid,
    obsControls: obsCheck,
    mandatoryAssertionsTotal: expectedMandatoryAssertionsTotal,
    mandatoryAssertionsPassed,
    missingCases,
    duplicateCases: duplicateRequiredCases,
    failedCases,
    incompleteCases,
    harnessFailedCases,
    insufficientAttemptsCases,
    missingAssertionIds,
    duplicateAssertionIds: Array.from(new Set(duplicateAssertionIds)),
    failedAssertionIds: Array.from(new Set(failedAssertionIds)),
    incompleteAssertionIds: Array.from(new Set(incompleteAssertionIds)),
  };
}

/**
 * Builds a complete standardized test case record compatible with both OM-16A.2 characterization
 * and OM-16A.3 / OM-16B.1-R1 strict regression evaluation.
 */
export function buildCaseRecord({
  caseId,
  title,
  testLevel,
  scopeBoundary,
  precondition,
  stimulus,
  expected,
  observed,
  harnessStatus = HARNESS_STATUS.PASS,
  productResult,
  executionStatus = EXECUTION_STATUS.EXECUTED,
  productStatusReason,
  reproFrequency,
  assertions = [],
  evidence = {},
  uiCoverage = null,
  attemptStats = null,
}) {
  const strict = evaluateStrictVerdict(assertions, harnessStatus);
  return {
    caseId,
    title,
    testLevel,
    scopeBoundary,
    precondition,
    stimulus,
    expected,
    observed,
    harnessStatus,
    executionStatus,
    productResult,
    productStatus: productResultToSpanishLabel(productResult),
    productStatusReason,
    reproFrequency,
    strictRegression: strict,
    assertions,
    ...(attemptStats ? { attemptStats } : {}),
    ...(uiCoverage ? { uiCoverage } : {}),
    evidence,
  };
}

/**
 * Computes final summary counts, independent phase verdicts, and exit code for a full run.
 */
export function summarizeRunResults({ allCases, obsControlsReport, strictMode }) {
  const om16b1Verdict = evaluatePhaseVerdict({
    contract: OM16B1_PHASE_CONTRACT,
    allCases,
    obsControlsReport,
  });
  const om16b2Verdict = evaluatePhaseVerdict({
    contract: OM16B2_PHASE_CONTRACT,
    allCases,
    obsControlsReport,
  });
  const om16b3Verdict = evaluatePhaseVerdict({
    contract: OM16B3_PHASE_CONTRACT,
    allCases,
    obsControlsReport,
  });

  const summary = {
    strictMode: Boolean(strictMode),
    obsChannelValidated: Boolean(om16b1Verdict.obsChannelValidated),
    mandatoryAssertionsEvaluated: 0,
    mandatoryAssertionsPassed: 0,
    harnessErrors: 0,
    infraErrors: [],
    productVerified: [],
    productReproduced: [],
    productInconclusive: [],
    productPending: [],
    productInfraBlocked: [],
    strictViolations: [],
    strictIncomplete: [],
    executionBreakdown: {
      implementedAndExecuted: [],
      implementedPendingExecution: [],
      notImplemented: [],
      blockedByInfrastructure: [],
    },
    phaseVerdicts: {
      OM16B1: om16b1Verdict,
      OM16B2: om16b2Verdict,
      OM16B3: om16b3Verdict,
      OM16B4: evaluatePhaseVerdict({ contract: OM16B4_PHASE_CONTRACT, allCases, obsControlsReport }),
    },
    exitCode: EXIT_CODES.OK,
    exitCodeMeaning: 'OK',
  };

  if (obsControlsReport && !om16b1Verdict.obsChannelValidated) {
    if (om16b1Verdict.obsControls.failedControlIds.length > 0 || !obsControlsReport.allControlsPassed) {
      summary.harnessErrors += 1;
      summary.infraErrors.push('OBS_SIMULATOR_CONTROLS_FAILED');
    } else if (strictMode) {
      summary.strictIncomplete.push('OBS_SIMULATOR_CONTROLS_INCOMPLETE');
    }
  }

  for (const c of allCases) {
    // Recompute strict verdict from assertions so tampering with in-memory copies is always caught
    const recomputedStrict = evaluateStrictVerdict(Array.isArray(c.assertions) ? c.assertions : [], c.harnessStatus);
    const mandatory = (c.assertions ?? []).filter((a) => a.mandatory !== false);
    summary.mandatoryAssertionsEvaluated += mandatory.length;
    summary.mandatoryAssertionsPassed += mandatory.filter((a) => a.status === 'PASS').length;

    if (c.harnessStatus !== HARNESS_STATUS.PASS) {
      summary.harnessErrors += 1;
      summary.infraErrors.push(c.caseId);
    }
    if (c.productResult === PRODUCT_RESULT.PROPERTY_VERIFIED) summary.productVerified.push(c.caseId);
    else if (c.productResult === PRODUCT_RESULT.DEFECT_REPRODUCED) summary.productReproduced.push(c.caseId);
    else if (c.productResult === PRODUCT_RESULT.PENDING) summary.productPending.push(c.caseId);
    else if (c.productResult === PRODUCT_RESULT.INFRA_BLOCKED) summary.productInfraBlocked.push(c.caseId);
    else summary.productInconclusive.push(c.caseId);

    if (c.executionStatus === EXECUTION_STATUS.EXECUTED) summary.executionBreakdown.implementedAndExecuted.push(c.caseId);
    else if (c.executionStatus === EXECUTION_STATUS.PENDING_EXECUTION) summary.executionBreakdown.implementedPendingExecution.push(c.caseId);
    else if (c.executionStatus === EXECUTION_STATUS.NOT_IMPLEMENTED) summary.executionBreakdown.notImplemented.push(c.caseId);
    else summary.executionBreakdown.blockedByInfrastructure.push(c.caseId);

    if (!recomputedStrict.strictPassed) {
      if (recomputedStrict.strictVerdict === PRODUCT_RESULT.DEFECT_REPRODUCED) {
        summary.strictViolations.push(c.caseId);
      } else {
        summary.strictIncomplete.push(c.caseId);
      }
    }
  }

  // Zero-check guard in strict mode: never declare verified integrity with 0 mandatory checks!
  if (strictMode && (allCases.length === 0 || summary.mandatoryAssertionsEvaluated === 0)) {
    summary.strictIncomplete.push('NO_MANDATORY_CHECKS_EVALUATED');
  }

  // Enforce independent phase contract completeness when a strict run targets OM-16B.1, OM-16B.2,
  // OM-16B.3, or the combined H02.1+H02.2+H02.3 directed block.
  const applyPhaseVerdictToStrict = (tag, verdict) => {
    if (verdict.approved) return;
    if (verdict.status === 'INCOMPLETE_EVIDENCE') {
      summary.strictIncomplete.push(`${tag}_PHASE_CONTRACT_INCOMPLETE`);
    } else if (verdict.status === 'PRODUCT_VIOLATION' && summary.strictViolations.length === 0) {
      summary.strictViolations.push(`${tag}_PHASE_PRODUCT_VIOLATION`);
    } else if ((verdict.status === 'HARNESS_ERROR' || verdict.status === 'INFRA_ERROR') && summary.harnessErrors === 0) {
      summary.harnessErrors += 1;
      summary.infraErrors.push(`${tag}_PHASE_INFRA_ERROR`);
    }
  };

  const b1Ids = OM16B1_PHASE_CONTRACT.expectedCaseIds;
  const b2Ids = OM16B2_PHASE_CONTRACT.expectedCaseIds;
  const b3Ids = OM16B3_PHASE_CONTRACT.expectedCaseIds;
  const b1AndB2Ids = [...b1Ids, ...b2Ids];
  const isTargetedOm16b1Run = allCases.length > 0 && allCases.every((c) => b1Ids.includes(c.caseId));
  const isTargetedOm16b2Run = allCases.length > 0 && allCases.every((c) => b2Ids.includes(c.caseId));
  const isTargetedOm16b3Run = allCases.length > 0 && allCases.every((c) => b3Ids.includes(c.caseId));
  const isTargetedH02B1B2Block = allCases.length > 0
    && allCases.every((c) => b1AndB2Ids.includes(c.caseId))
    && allCases.some((c) => b1Ids.includes(c.caseId))
    && allCases.some((c) => b2Ids.includes(c.caseId));

  if (strictMode && (isTargetedOm16b1Run || isTargetedH02B1B2Block)) {
    applyPhaseVerdictToStrict('OM16B1', om16b1Verdict);
  }
  if (strictMode && (isTargetedOm16b2Run || isTargetedH02B1B2Block)) {
    applyPhaseVerdictToStrict('OM16B2', om16b2Verdict);
  }
  if (strictMode && allCases.some(c => c.caseId === 'V-H03.3')) {
    applyPhaseVerdictToStrict('OM16B4', summary.phaseVerdicts.OM16B4);
  }
  if (strictMode && isTargetedOm16b3Run) {
    applyPhaseVerdictToStrict('OM16B3', om16b3Verdict);
  }

  if (summary.harnessErrors > 0) {
    summary.exitCode = EXIT_CODES.HARNESS_OR_INFRA_ERROR;
    summary.exitCodeMeaning = 'HARNESS_OR_INFRA_ERROR (error técnico del laboratorio o fallo de control del simulador)';
  } else if (strictMode && summary.strictViolations.length > 0) {
    summary.exitCode = EXIT_CODES.STRICT_PRODUCT_VIOLATION;
    summary.exitCodeMeaning = 'STRICT_PRODUCT_VIOLATION (una o más propiedades obligatorias del producto fueron violadas)';
  } else if (strictMode && summary.strictIncomplete.length > 0) {
    summary.exitCode = EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE;
    summary.exitCodeMeaning = summary.mandatoryAssertionsEvaluated === 0
      ? 'STRICT_INCOMPLETE_EVIDENCE (modo estricto sin comprobaciones obligatorias evaluadas; nunca equivale a integridad verificada)'
      : 'STRICT_INCOMPLETE_EVIDENCE (faltan evidencias obligatorias, intentos completos mínimos o aserciones únicas del contrato)';
  } else {
    summary.exitCode = EXIT_CODES.OK;
    summary.exitCodeMeaning = strictMode
      ? `OK (todas las propiedades obligatorias verificadas en modo estricto: ${summary.mandatoryAssertionsPassed}/${summary.mandatoryAssertionsEvaluated})`
      : 'OK (ejecución técnica completada sin errores del laboratorio; ver veredicto de fase por separado)';
  }

  return summary;
}
