/**
 * OBS MASTER V5.0 — Fase 10A-R5B Additional Electron Verification Suite (Step 4)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const EVIDENCE_PATH = process.env.R5B_EVIDENCE_JSON;
assert.ok(EVIDENCE_PATH && fs.existsSync(EVIDENCE_PATH), `Missing R5B_EVIDENCE_JSON: ${EVIDENCE_PATH}`);
const report = JSON.parse(fs.readFileSync(EVIDENCE_PATH, 'utf8'));
const ev = report.evidence;
const outDir = path.dirname(EVIDENCE_PATH);

describe('10A-R5B Additional Sandboxed Electron Verification (InputSettingsChanged + Recovery + Controls + Emergency Clear)', () => {
  it('R5B-E00: Safety invariants, simulator source existence, 0 forbidden/audio calls, 0 external requests, exact RPC trace parity', () => {
    assert.equal(report.meta.rcVersion, '4.2.0-rc.8');
    assert.equal(ev.directHome.engineVersion, report.meta.rcVersion);
    assert.equal(report.meta.forbiddenCallsCount, 0);
    assert.equal(report.meta.blockedExternalNetworkRequests.length, 0);
    assert.equal(report.meta.obsRealVideoVerified, false);
    assert.equal(report.meta.totalObsRpcCallsRecorded, report.fullSimulatorRpcTrace.length);
    assert.equal(ev.sourceExistsInSimulator, true);
  });

  it('OM-11G.6: Inicio directo con motor disponible y cámara virtual apagada', () => {
    const home = ev.directHome;
    assert.equal(home.engineStatus, 'READY');
    assert.equal(home.virtualCamActive, false);
    assert.equal(home.camera, 'false');
    assert.equal(home.ok, true);
    assert.match(home.label, /Opcional/);
    assert.match(home.message, /Confirma.*YouTube/);
  });

  it('R5B-E01: InputSettingsChanged on final read BEFORE Fade -> INVALIDATED, 0 writes, Program unchanged, 1 audit, deliberate reconfirmation succeeds', () => {
    const c = ev.case_r5b_01_input_settings_before_fade;
    assert.equal(c.firstAttempt.bannerOutcome, 'INVALIDATED');
    assert.notEqual(c.firstAttempt.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.firstAttempt.writes, []);
    assert.equal(c.firstAttempt.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.firstAttempt.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.firstAttempt.screenshot)));

    assert.equal(c.recoveryReconfirm.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.recoveryReconfirm.writes, ['TriggerStudioModeTransition']);
    assert.equal(c.recoveryReconfirm.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.recoveryReconfirm.auditDelta, 1);
  });

  it('R5B-E02: InputSettingsChanged on final read BEFORE selecting Cut -> INVALIDATED, 0 writes, transition stays Fade, deliberate reconfirmation succeeds', () => {
    const c = ev.case_r5b_02_input_settings_before_cut;
    assert.equal(c.firstAttempt.bannerOutcome, 'INVALIDATED');
    assert.deepEqual(c.firstAttempt.writes, []);
    assert.equal(c.firstAttempt.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.firstAttempt.finalTransitionName, 'Fade');
    assert.equal(c.firstAttempt.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.firstAttempt.screenshot)));

    assert.equal(c.recoveryReconfirm.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.recoveryReconfirm.writes, ['SetCurrentSceneTransition:Cut', 'TriggerStudioModeTransition']);
    assert.equal(c.recoveryReconfirm.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.recoveryReconfirm.finalTransitionName, 'Cut');
    assert.equal(c.recoveryReconfirm.auditDelta, 1);
  });

  it('R5B-E03: InputSettingsChanged on final read AFTER selecting Cut -> PARTIAL, 1 Set only, 0 Trigger, no automatic revert, deliberate reconfirmation triggers once', () => {
    const c = ev.case_r5b_03_input_settings_after_cut;
    assert.equal(c.firstAttempt.bannerOutcome, 'PARTIAL');
    assert.deepEqual(c.firstAttempt.writes, ['SetCurrentSceneTransition:Cut']);
    assert.equal(c.firstAttempt.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.firstAttempt.finalTransitionName, 'Cut');
    assert.equal(c.firstAttempt.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.firstAttempt.screenshot)));

    assert.equal(c.recoveryReconfirm.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.recoveryReconfirm.writes, ['TriggerStudioModeTransition']);
    assert.equal(c.recoveryReconfirm.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.recoveryReconfirm.finalTransitionName, 'Cut');
    assert.equal(c.recoveryReconfirm.auditDelta, 1);
  });

  it('R5B-E04: Legitimate control Fade completes exactly one transition (0 Set, 1 Trigger, CONFIRMED)', () => {
    const c = ev.case_r5b_04_control_fade;
    assert.equal(c.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.writes, ['TriggerStudioModeTransition']);
    assert.equal(c.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.auditDelta, 1);
  });

  it('R5B-E05: Legitimate control Cut completes exactly one transition (Set Cut + 1 Trigger, CONFIRMED)', () => {
    const c = ev.case_r5b_05_control_cut;
    assert.equal(c.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.writes, ['SetCurrentSceneTransition:Cut', 'TriggerStudioModeTransition']);
    assert.equal(c.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.finalTransitionName, 'Cut');
    assert.equal(c.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.screenshot)));
  });

  it('R5B-E06: Emergency Graphics Clear remains available during confirmation, cancels intent, hides managed overlay, preserves camera & mic', () => {
    const c = ev.case_r5b_06_emergency_clear_available;
    assert.equal(c.dialogClosed, true);
    assert.equal(c.hasEmergencyAllClear, true);
    assert.deepEqual(c.transitionWrites, []);
    assert.equal(c.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.lowerThirdEnabled, false);
    assert.equal(c.cameraPreserved, true);
    assert.equal(c.micPreserved, true);
    assert.ok(fs.existsSync(path.join(outDir, c.screenshot)));
  });
});
