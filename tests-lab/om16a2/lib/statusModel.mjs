/**
 * OBS MASTER V10 — OM-16A.3 Unified Status Model, Strict Property Assertions & Exit Codes.
 *
 * Explicitly separates:
 * 1. Technical runner/harness outcome (`harnessStatus`)
 * 2. Product functional evaluation (`productResult`)
 * 3. Execution readiness classification (`executionStatus`)
 * 4. Individual strict property assertions (`assertions`)
 *
 * Invariant: An INCONCLUSIVE, PENDING, or INFRA_BLOCKED test can NEVER pass strict regression mode.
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
 * - 0: Clean execution. In strict mode, ALL mandatory product properties verified (0 violations, 0 inconclusive/pending/blocked).
 *      In characterization mode, harness ran cleanly without infrastructure/harness errors.
 * - 1: Strict mode product violation — at least one mandatory expected property failed (DEFECT_REPRODUCED).
 * - 2: Harness or infrastructure fatal error (e.g. simulator control failed, uncaught lab exception, driver crash).
 * - 3: Strict mode incomplete evidence — no confirmed product violation alone, or missing mandatory evidence (INCONCLUSIVE / PENDING / INFRA_BLOCKED).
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
 * Never allows INCONCLUSIVE, PENDING, or INFRA_BLOCKED mandatory assertions to pass strict mode.
 */
export function evaluateStrictVerdict(assertions, harnessStatus = HARNESS_STATUS.PASS) {
  if (harnessStatus !== HARNESS_STATUS.PASS) {
    return {
      strictPassed: false,
      strictVerdict: 'INFRA_ERROR',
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
      failedMandatoryIds: [],
      incompleteMandatoryIds: incomplete.map((a) => a.id),
      passedMandatoryIds: passed.map((a) => a.id),
    };
  }
  if (mandatory.length === 0) {
    return {
      strictPassed: false,
      strictVerdict: PRODUCT_RESULT.INCONCLUSIVE,
      failedMandatoryIds: [],
      incompleteMandatoryIds: ['NO_MANDATORY_ASSERTIONS'],
      passedMandatoryIds: [],
    };
  }
  return {
    strictPassed: true,
    strictVerdict: PRODUCT_RESULT.PROPERTY_VERIFIED,
    failedMandatoryIds: [],
    incompleteMandatoryIds: [],
    passedMandatoryIds: passed.map((a) => a.id),
  };
}

/**
 * Builds a complete standardized test case record compatible with both OM-16A.2 characterization
 * and OM-16A.3 strict regression evaluation.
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
 * Computes final summary counts and exit code for a full run.
 */
export function summarizeRunResults({ allCases, obsControlsReport, strictMode }) {
  const summary = {
    strictMode: Boolean(strictMode),
    obsChannelValidated: Boolean(obsControlsReport?.allControlsPassed),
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
    exitCode: EXIT_CODES.OK,
    exitCodeMeaning: 'OK',
  };

  if (obsControlsReport && !obsControlsReport.allControlsPassed) {
    summary.harnessErrors += 1;
    summary.infraErrors.push('OBS_SIMULATOR_CONTROLS_FAILED');
  }

  for (const c of allCases) {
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

  if (summary.harnessErrors > 0) {
    summary.exitCode = EXIT_CODES.HARNESS_OR_INFRA_ERROR;
    summary.exitCodeMeaning = 'HARNESS_OR_INFRA_ERROR (error técnico del laboratorio o fallo de control del simulador)';
  } else if (strictMode && summary.strictViolations.length > 0) {
    summary.exitCode = EXIT_CODES.STRICT_PRODUCT_VIOLATION;
    summary.exitCodeMeaning = 'STRICT_PRODUCT_VIOLATION (una o más propiedades obligatorias del producto fueron violadas)';
  } else if (strictMode && summary.strictIncomplete.length > 0) {
    summary.exitCode = EXIT_CODES.STRICT_INCOMPLETE_EVIDENCE;
    summary.exitCodeMeaning = 'STRICT_INCOMPLETE_EVIDENCE (faltan evidencias obligatorias o existen casos inconclusos/pendientes)';
  } else {
    summary.exitCode = EXIT_CODES.OK;
    summary.exitCodeMeaning = strictMode
      ? 'OK (todas las propiedades obligatorias verificadas en modo estricto)'
      : 'OK (caracterización completada sin errores técnicos del laboratorio)';
  }

  return summary;
}
