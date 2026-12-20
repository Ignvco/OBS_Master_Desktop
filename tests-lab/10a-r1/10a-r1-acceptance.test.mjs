/**
 * OBS MASTER V5.0 — Fase 10A-R1 Acceptance Evaluation Suite (node:test)
 *
 * Evaluates the captured real-Electron UI evidence (`evidence-10a-r1.json`) against
 * the functional acceptance criteria defined in OBS_MASTER_10A_Auditoria_RC6.md and
 * OBS_MASTER_10A_R1_Antigravity.txt WITHOUT modifying production code.
 *
 * Expected behavior on unmodified RC.6 (360233d771ea4b54ef25c387d3d207d9a695013e):
 * - Invariants that already work PASS.
 * - Cases revealing real RC.6 defects FAIL honestly (reproducible without altering the app).
 *
 * Usage:
 *   EVIDENCE_10A_R1=/path/to/evidence-10a-r1.json node --test tests-lab/10a-r1/10a-r1-acceptance.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const evidencePath = process.env.EVIDENCE_10A_R1;
if (!evidencePath || !fs.existsSync(evidencePath)) {
  throw new Error('Set EVIDENCE_10A_R1 to a generated evidence-10a-r1.json path first (run tests-lab/10a-r1/run-10a-r1.mjs).');
}

const data = JSON.parse(fs.readFileSync(path.resolve(evidencePath), 'utf8'));
const { meta, evidence } = data;

const findItem = (obsState, scene, name) =>
  (obsState.scenes[scene] || []).find((i) => i.sourceName === name);
const findGroupItem = (obsState, group, name) =>
  (obsState.groups[group] || []).find((i) => i.sourceName === name);

// ============================================================================
// LAB ISOLATION & SAFETY INVARIANTS
// ============================================================================
test('10A-R1-00 | Aislamiento de laboratorio: 0 salidas externas y 0 órdenes prohibidas de emisión/grabación', () => {
  assert.equal(meta.rcVersion, '4.2.0-rc.7');
  assert.equal(meta.blockedExternalNetworkRequests.length, 0);
  assert.equal(meta.forbiddenStreamOrRecordCallsCount, 0);
  assert.ok(meta.totalObsRpcCallsRecorded > 0);
  assert.ok(Array.isArray(data.fullSimulatorRpcTrace));
  assert.equal(data.fullSimulatorRpcTrace.length, meta.totalObsRpcCallsRecorded);
});

// ============================================================================
// AREA 1 — DESPEJE DE EMERGENCIA
// ============================================================================
test('10A-R1-01 | Despeje (Pánico): preserva cámara, fondo, audio y desactiva gráficas gestionadas + HTML + reutilizada + grupo', () => {
  const c = evidence.area1_despeje.case_1a_panico_normal;
  assert.equal(c.buttonClicked.clicked, true);
  assert.equal(c.afterHtmlVisible.lowerThird, false);
  assert.equal(c.afterHtmlVisible.banner, false);
  assert.equal(c.afterHtmlVisible.ticker, false);
  assert.equal(findItem(c.afterObs, 'PROGRAMA_LAB', 'GFX_LOWER_THIRD').enabled, false);
  assert.equal(findGroupItem(c.afterObs, 'GRP_GRAFICAS', 'GFX_BANNER_FRASE').enabled, false);
  assert.equal(findItem(c.afterObs, 'ENTREVISTA_LAB', 'GFX_LOWER_THIRD').enabled, false);
  // Non-managed / audiovisual sources must remain untouched
  assert.equal(findItem(c.afterObs, 'PROGRAMA_LAB', 'FONDO_ESTUDIO').enabled, true);
  assert.equal(findItem(c.afterObs, 'PROGRAMA_LAB', 'CAMARA_ESTUDIO').enabled, true);
  assert.equal(findItem(c.afterObs, 'PROGRAMA_LAB', 'AUDIO — LEXICON ALPHA').enabled, true);
  assert.equal(findGroupItem(c.afterObs, 'GRP_GRAFICAS', 'CAMARA_EN_GRUPO').enabled, true);
  assert.equal(findItem(c.afterObs, 'ENTREVISTA_LAB', 'CAMARA_ESTUDIO').enabled, true);
  assert.equal(findItem(c.afterObs, 'ENTREVISTA_LAB', 'FONDO_ESTUDIO').enabled, true);
});

test('10A-R1-02 | [DEFECTO RC.6] Despeje (Pánico): NO debe desactivar navegador externo con alias coincidente (GFX_CINTA) sin verificar propiedad por URL', () => {
  const c = evidence.area1_despeje.case_1a_panico_normal;
  assert.equal(
    findItem(c.afterObs, 'PROGRAMA_LAB', 'GFX_CINTA').enabled,
    true,
    'DEFECTO REPRODUCIDO: Pánico desactivó GFX_CINTA (URL externa https://external-widget.invalid/third-party-ticker) sin comprobar propietario por URL',
  );
});

test('10A-R1-03 | [DEFECTO RC.6] Despeje (Guardian "Despeje de Gráficas"): NO debe desactivar navegador externo (GFX_CINTA), debe mostrar reporte estructurado y registrar auditoría', () => {
  const c = evidence.area1_despeje.case_1b_guardian_despeje_normal;
  assert.equal(c.buttonClicked.clicked, true);
  assert.equal(
    findItem(c.afterObs, 'PROGRAMA_LAB', 'GFX_CINTA').enabled,
    true,
    'DEFECTO REPRODUCIDO: Despeje de Gráficas desactivó GFX_CINTA externo sin verificar URL',
  );
  assert.equal(
    c.uiVisibleResult.hasStructuredPanicReport,
    true,
    'DEFECTO REPRODUCIDO: BroadcastGuardianBar nunca muestra el informe estructurado DESPEJE DE EMERGENCIA porque handleHideAllComponents devuelve void',
  );
  assert.ok(
    (c.uiVisibleResult.auditCount ?? 0) > 0,
    'DEFECTO REPRODUCIDO: Auditoría permanece en 0 porque nunca se invoca broadcastGuardian.executeEmergencyGraphicsClear()',
  );
});

test('10A-R1-04 | [DEFECTO RC.6] Despeje con fallo parcial (ambos botones): debe producir informe PARTIAL estructurado y entrada de auditoría', () => {
  const p1 = evidence.area1_despeje.case_1c1_panico_partial_failure;
  const p2 = evidence.area1_despeje.case_1c2_guardian_partial_failure;
  assert.equal(findItem(p1.afterObs, 'ENTREVISTA_LAB', 'GFX_LOWER_THIRD').enabled, true);
  assert.equal(findItem(p2.afterObs, 'ENTREVISTA_LAB', 'GFX_LOWER_THIRD').enabled, true);
  assert.equal(
    p2.uiVisibleResult.hasStructuredPanicReport,
    true,
    'DEFECTO REPRODUCIDO: Fallo parcial solo emite toast temporal; falta informe estructurado PARTIAL en BroadcastGuardianBar',
  );
  assert.ok(
    (p2.uiVisibleResult.auditCount ?? 0) > 0,
    'DEFECTO REPRODUCIDO: Fallo parcial deja Auditoría en 0',
  );
});

test('10A-R1-05 | [DEFECTO RC.6] Despeje con OBS desconectado: debe producir informe OBS_DISCONNECTED estructurado y auditoría sin enviar órdenes OBS', () => {
  const d = evidence.area1_despeje.case_1d_disconnected;
  assert.equal(d.rpcCallsSentWhileDisconnected.length, 0);
  assert.equal(d.afterHtmlVisible.lowerThird, false);
  assert.equal(
    d.uiVisibleResult.hasStructuredPanicReport,
    true,
    'DEFECTO REPRODUCIDO: Con OBS desconectado, Despeje de Gráficas no genera informe OBS_DISCONNECTED estructurado',
  );
  assert.ok(
    (d.uiVisibleResult.auditCount ?? 0) > 0,
    'DEFECTO REPRODUCIDO: Con OBS desconectado, Despeje de Gráficas deja Auditoría en 0',
  );
});

test('10A-R1-06 | Republicación posterior al despeje: permite volver a publicar desde Content Studio', () => {
  const r = evidence.area1_despeje.case_1e_republish_after_clear;
  assert.equal(r.publishClick.clicked, true);
  assert.equal(r.republishedSucceeded, true);
  assert.ok(r.revAfterRepublish > r.revBeforeRepublish);
});

// ============================================================================
// AREA 2 — PERFIL DE SALIDA
// ============================================================================
test('10A-R1-07 | [DEFECTO RC.6] Perfil Flujo Externo debe conservarse al volver a En Vivo desde Biblioteca, Inicio y Preparación', () => {
  const a2 = evidence.area2_perfil;
  assert.equal(a2.afterSelectExternal.profileMode, 'EXTERNAL_PLATFORM_WORKFLOW');
  assert.equal(a2.afterSelectExternal.vcamRequiredLabel, 'SÍ');
  for (const rt of a2.externalRoundTrips) {
    assert.equal(
      rt.preservedExternalProfile,
      true,
      `DEFECTO REPRODUCIDO: Flujo Externo se perdió al volver desde ${rt.visitedSpace} (volvió silenciosamente a ${rt.afterReturn.profileMode}, V-CAM=${rt.afterReturn.vcamRequiredLabel}, Preflight=${rt.afterReturn.preflightText})`,
    );
  }
});

test('10A-R1-08 | Perfil Directo OBS -> YouTube se mantiene al volver desde Biblioteca, Inicio y Preparación (por valor inicial por defecto)', () => {
  for (const rt of evidence.area2_perfil.directRoundTrips) {
    assert.equal(rt.preservedDirectProfile, true);
    assert.equal(rt.afterReturn.vcamRequiredLabel, 'NO');
  }
});

// ============================================================================
// AREA 3 — PREPARACIÓN vs EN VIVO
// ============================================================================
test('10A-R1-09 | [DEFECTO RC.6] En perfil Directo YouTube (V-CAM OFF, sin StreamYard), Preparación no debe quedar bloqueada cuando En Vivo está READY', () => {
  const d = evidence.area3_preparacion.directYoutubeProfile;
  assert.match(d.enVivoPanel.preflightText, /READY\(0 bloq/);
  assert.equal(
    d.preparacionPanel.badgeReady,
    true,
    'DEFECTO REPRODUCIDO: En perfil Directo OBS -> YouTube con controles pertinentes marcados, Preparación queda en "Verificaciones pendientes" exigiendo Cámara Virtual y StreamYard mientras En Vivo reporta READY(0 bloq)',
  );
});

test('10A-R1-10 | En perfil Flujo Externo, En Vivo exige Cámara Virtual y Preparación se completa solo al activar V-CAM y marcar StreamYard', () => {
  const e = evidence.area3_preparacion.externalWorkflowProfile;
  assert.match(e.enVivoVcamOff.preflightText, /BLOCKED\(1 bloq/);
  assert.equal(e.enVivoVcamOff.startStreamDisabled, true);
  assert.match(e.enVivoVcamOn.preflightText, /READY\(0 bloq/);
  assert.equal(e.preparacionVcamOnBeforeStreamyard.badgePending, true);
  assert.equal(e.preparacionVcamOnWithStreamyard.badgeReady, true);
});

// ============================================================================
// AREA 4 — MODO PROTEGIDO x MODO ESTUDIO (DOCUMENTACIÓN DE POLÍTICA EFECTIVA)
// ============================================================================
test('10A-R1-11 | Modo Protegido ON + Modo Estudio OFF bloquea cambio directo a Program (0 SetCurrentProgramScene)', () => {
  const c1 = evidence.area4_modo_protegido.combo1_protectedON_studioOFF;
  assert.equal(c1.protectedMode, true);
  assert.equal(c1.finalProgramScene, 'PROGRAMA_LAB');
  assert.equal(c1.rpcCalls.filter((r) => r.requestType === 'SetCurrentProgramScene').length, 0);
  assert.equal(c1.transitionButtonsDisabled, true);
});

test('10A-R1-12 | Modo Estudio ON: seleccionar escena solo actualiza Preview y nunca cambia Program', () => {
  const c2 = evidence.area4_modo_protegido.combo2_protectedON_studioON;
  const c3 = evidence.area4_modo_protegido.combo3_protectedOFF_studioON;
  assert.equal(c2.step1_selectPreview.programSceneAfterPreviewClick, 'PROGRAMA_LAB');
  assert.equal(c2.step1_selectPreview.previewSceneAfterPreviewClick, 'ENTREVISTA_LAB');
  assert.equal(c3.step1_selectPreview.programSceneAfterPreviewClick, 'PROGRAMA_LAB');
  assert.equal(c3.step1_selectPreview.previewSceneAfterPreviewClick, 'ENTREVISTA_LAB');
});

test('10A-R1-13 | [POLÍTICA AMBIGUA DOCUMENTADA] Modo Protegido ON + Modo Estudio ON: la transición a Program se ejecuta sin bloquear ni pedir confirmación, aunque desactivar Modo Estudio sí está bloqueado', () => {
  const c2 = evidence.area4_modo_protegido.combo2_protectedON_studioON;
  // Documented effective policy in RC.6 (NOT modified in 10A-R1):
  // - Disabling Studio Mode while Protected Mode is ON IS blocked (App.tsx:687).
  // - Triggering Studio Mode transition while Protected Mode is ON IS allowed directly (App.tsx:660) with 0 Guardian audit entries!
  assert.equal(c2.step3_disableStudioWhileProtected.studioModeRemainedOn, true);
  assert.equal(
    c2.step2_triggerTransitionWhileProtected.changedProgramDespiteProtectedMode,
    false,
    'POLÍTICA EFECTIVA AMBIGUA REPRODUCIDA: con Modo Protegido ON y Modo Estudio ON, "Transición a Program" envió TriggerStudioModeTransition y cambió Program a ENTREVISTA_LAB sin confirmación ni registro en Auditoría (auditCount=0)',
  );
});

test('10A-R1-14 | Modo Protegido OFF (con y sin Modo Estudio): permite transición en Estudio y cambio directo de Program sin Estudio', () => {
  const c3 = evidence.area4_modo_protegido.combo3_protectedOFF_studioON;
  const c4 = evidence.area4_modo_protegido.combo4_protectedOFF_studioOFF;
  assert.equal(c3.step2_executeFadeTransition.programSceneAfterTransition, 'ENTREVISTA_LAB');
  assert.equal(c3.step3_disableStudioWhenUnprotected.studioModeAfterToggle, false);
  assert.equal(c4.finalProgramScene, 'ENTREVISTA_LAB');
  assert.equal(c4.rpcCalls.filter((r) => r.requestType === 'SetCurrentProgramScene').length, 1);
});
