/**
 * OBS MASTER V10 — OM-16B.1 Unified Status Model, Strict Property Assertions & Exit Codes.
 *
 * Explicitly separates:
 * 1. Technical runner/harness outcome (`harnessStatus`)
 * 2. Product functional evaluation (`productResult`)
 * 3. Execution readiness classification (`executionStatus`)
 * 4. Individual strict property assertions (`assertions`)
 * 5. Phase-specific verdicts (e.g. `OM16B1` for V-H02.1 + V-H02.2) separate from global verdict.
 *
 * Invariants:
 * - An INCONCLUSIVE, PENDING, or INFRA_BLOCKED test can NEVER pass strict regression mode.
 * - Zero mandatory checks evaluated in strict mode ALWAYS returns STRICT_INCOMPLETE_EVIDENCE (3),
 *   NEVER 0 ("OK").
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
 * - 0: Clean execution. In strict mode, AT LEAST ONE mandatory assertion was evaluated AND ALL
 *      mandatory product properties were verified (0 violations, 0 inconclusive/pending/blocked).
 *      In non-strict mode (characterization or ordinary perf), harness ran cleanly without errors.
 * - 1: Strict mode product violation — at least one mandatory expected property failed (DEFECT_REPRODUCED).
 * - 2: Harness or infrastructure fatal error (e.g. simulator control failed, uncaught lab exception, driver crash).
 * - 3: Strict mode incomplete evidence — zero mandatory checks executed, OR missing mandatory evidence
 *      (INCONCLUSIVE / PENDING / INFRA_BLOCKED).
 *
 * Precedence when exiting: 2 (harness/infra error) > 1 (confirmed product violation in strict mode) > 3 (incomplete evidence in strict mode) > 0.
 */
export const EXIT_CODES = Object.freeze({
  OK: 0,
  STRICT_PRODUCT_VIOLATION: 1,
  HARNESS_OR_INFRA_ERROR: 2,
  STRICT_INCOMPLETE_EVIDENCE: 3,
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
 * Never allows INCONCLUSIVE, PENDING, INFRA_BLOCKED, or 0 mandatory assertions to pass strict mode.
 */
export function evaluateStrictVerdict(assertions, harnessStatus = HARNESS_STATUS.PASS) {
  if (harnessStatus !== HARNESS_STATUS.PASS) {
    return {
      strictPassed: false,
      strictVerdict: 'INFRA_ERROR',
      mandatoryTotal: 0,
      failedMandatoryIds: [],
      incompleteMandatoryIds: [],
      passedMandatoryIds: [],
    };
  }
  const mandatory = assertions.filter((a) => a.mandatory !== false);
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
      passedMandatoryIds: [],
    };
  }
  return {
    strictPassed: true,
    strictVerdict: PRODUCT_RESULT.PROPERTY_VERIFIED,
    mandatoryTotal: mandatory.length,
    failedMandatoryIds: [],
    incompleteMandatoryIds: [],
    passedMandatoryIds: passed.map((a) => a.id),
  };
}

/**
 * Evaluates a targeted phase verdict (e.g. OM-16B.1 = ['V-H02.1', 'V-H02.2']) from expected case IDs
 * and their mandatory assertions. Any missing case, pending/inconclusive/blocked assertion, harness error,
 * or failed OBS control prevents approval.
 */
export function evaluatePhaseVerdict({ phaseName, expectedCaseIds, allCases, obsControlsReport }) {
  const byId = new Map(allCases.map((c) => [c.caseId, c]));
  const missingCases = expectedCaseIds.filter((id) => !byId.has(id));
  const presentCases = expectedCaseIds.map((id) => byId.get(id)).filter(Boolean);
  const failedCases = [];
  const incompleteCases = [];
  const harnessFailedCases = [];
  let mandatoryAssertionsTotal = 0;
  let mandatoryAssertionsPassed = 0;

  for (const c of presentCases) {
    const mandatory = (c.assertions ?? []).filter((a) => a.mandatory !== false);
    mandatoryAssertionsTotal += mandatory.length;
    mandatoryAssertionsPassed += mandatory.filter((a) => a.status === 'PASS').length;
    if (c.harnessStatus !== HARNESS_STATUS.PASS) {
      harnessFailedCases.push(c.caseId);
    } else if (!c.strictRegression?.strictPassed) {
      if (c.strictRegression?.strictVerdict === PRODUCT_RESULT.DEFECT_REPRODUCED) {
        failedCases.push(c.caseId);
      } else {
        incompleteCases.push(c.caseId);
      }
    }
  }

  const obsOk = Boolean(obsControlsReport?.allControlsPassed);
  const approved = Boolean(
    obsOk
    && missingCases.length === 0
    && harnessFailedCases.length === 0
    && failedCases.length === 0
    && incompleteCases.length === 0
    && mandatoryAssertionsTotal > 0
    && mandatoryAssertionsPassed === mandatoryAssertionsTotal,
  );

  let status = 'APPROVED';
  let reason = `Todas las aserciones obligatorias de ${phaseName} (${mandatoryAssertionsPassed}/${mandatoryAssertionsTotal}) y los controles OBS/SSE fueron verificados.`;
  if (!obsOk) {
    status = 'INFRA_ERROR';
    reason = 'Fallaron los controles obligatorios del simulador OBS/SSE.';
  } else if (harnessFailedCases.length > 0) {
    status = 'HARNESS_ERROR';
    reason = `Error técnico en casos requeridos: ${harnessFailedCases.join(', ')}.`;
  } else if (missingCases.length > 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Faltan casos obligatorios de ${phaseName}: ${missingCases.join(', ')}.`;
  } else if (failedCases.length > 0) {
    status = 'PRODUCT_VIOLATION';
    reason = `Propiedades obligatorias violadas en: ${failedCases.join(', ')}.`;
  } else if (incompleteCases.length > 0 || mandatoryAssertionsTotal === 0) {
    status = 'INCOMPLETE_EVIDENCE';
    reason = `Evidencia incompleta/pendiente/inconclusa en: ${incompleteCases.join(', ') || 'sin aserciones obligatorias'}.`;
  }

  return {
    phaseName,
    expectedCaseIds,
    approved,
    status,
    reason,
    obsChannelValidated: obsOk,
    mandatoryAssertionsTotal,
    mandatoryAssertionsPassed,
    missingCases,
    failedCases,
    incompleteCases,
    harnessFailedCases,
  };
}

/**
 * Builds a complete standardized test case record compatible with both OM-16A.2 characterization
 * and OM-16A.3 / OM-16B.1 strict regression evaluation.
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
    ...(uiCoverage ? { uiCoverage } : {}),
    evidence,
  };
}

/**
 * Computes final summary counts, phase verdicts, and exit code for a full run.
 */
export function summarizeRunResults({ allCases, obsControlsReport, strictMode }) {
  const summary = {
    strictMode: Boolean(strictMode),
    obsChannelValidated: Boolean(obsControlsReport?.allControlsPassed),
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
      OM16B1: evaluatePhaseVerdict({
        phaseName: 'OM-16B.1 (H02.1 + H02.2)',
        expectedCaseIds: ['V-H02.1', 'V-H02.2'],
        allCases,
        obsControlsReport,
      }),
    },
    exitCode: EXIT_CODES.OK,
    exitCodeMeaning: 'OK',
  };

  if (obsControlsReport && !obsControlsReport.allControlsPassed) {
    summary.harnessErrors += 1;
    summary.infraErrors.push('OBS_SIMULATOR_CONTROLS_FAILED');
  }

  for (const c of allCases) {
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

    if (c.strictRegression && !c.strictRegression.strictPassed) {
      if (c.strictRegression.strictVerdict === PRODUCT_RESULT.DEFECT_REPRODUCED) {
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
      : 'STRICT_INCOMPLETE_EVIDENCE (faltan evidencias obligatorias o existen casos inconclusos/pendientes)';
  } else {
    summary.exitCode = EXIT_CODES.OK;
    summary.exitCodeMeaning = strictMode
      ? `OK (todas las propiedades obligatorias verificadas en modo estricto: ${summary.mandatoryAssertionsPassed}/${summary.mandatoryAssertionsEvaluated})`
      : 'OK (ejecución completada sin errores técnicos del laboratorio)';
  }

  return summary;
}
