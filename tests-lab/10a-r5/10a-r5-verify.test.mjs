/**
 * OBS MASTER V5.0 — Fase 10A-R5 Electron Evidence Verification Test Suite
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const EVIDENCE_PATH = process.env.R5_EVIDENCE_JSON;
assert.ok(EVIDENCE_PATH && fs.existsSync(EVIDENCE_PATH), `Missing R5_EVIDENCE_JSON: ${EVIDENCE_PATH}`);
const report = JSON.parse(fs.readFileSync(EVIDENCE_PATH, 'utf8'));
const ev = report.evidence;
const outDir = path.dirname(EVIDENCE_PATH);

describe('10A-R5 Real Sandboxed Electron 45.8.1 Verification', () => {
  it('Safety invariants: 0 forbidden/audio OBS calls, 0 external network requests, exact fullSimulatorRpcTrace parity', () => {
    assert.equal(report.meta.rcVersion, '4.2.0-rc.6');
    assert.equal(report.meta.forbiddenCallsCount, 0);
    assert.equal(report.meta.blockedExternalNetworkRequests.length, 0);
    assert.equal(report.meta.obsRealVideoVerified, false);
    assert.equal(report.meta.totalObsRpcCallsRecorded, report.fullSimulatorRpcTrace.length);
    assert.ok(report.fullSimulatorRpcTrace.length > 0);
  });

  it('1. Control Fade in Electron UI: 0 Set, 1 Trigger, CONFIRMED, Program=ENTREVISTA_LAB, 1 audit entry', () => {
    const c = ev.case_r5_01_control_fade;
    assert.equal(c.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.writes, ['TriggerStudioModeTransition']);
    assert.equal(c.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.auditDelta, 1);
  });

  it('2. Control Cut in Electron UI: Set(Cut) with live CurrentSceneTransitionChanged + revalidate + Trigger -> CONFIRMED, Program=ENTREVISTA_LAB', () => {
    const c = ev.case_r5_02_control_cut;
    assert.equal(c.bannerOutcome, 'CONFIRMED');
    assert.deepEqual(c.writes, ['SetCurrentSceneTransition:Cut', 'TriggerStudioModeTransition']);
    assert.equal(c.finalProgramScene, 'ENTREVISTA_LAB');
    assert.equal(c.finalTransitionName, 'Cut');
    assert.equal(c.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.screenshot)));
  });

  it('3. Mid-revalidation Preview drift BEFORE Fade in Electron UI: INVALIDATED, 0 writes, Program stays PROGRAMA_LAB', () => {
    const c = ev.case_r5_03_preview_drift_before_fade;
    assert.equal(c.bannerOutcome, 'INVALIDATED');
    assert.deepEqual(c.writes, []);
    assert.equal(c.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.finalPreviewScene, 'ESCENA_EXTERNA');
    assert.equal(c.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.screenshot)));
  });

  it('4. Mid-revalidation Preview drift AFTER Set(Cut) in Electron UI: PARTIAL, 1 Set, 0 Trigger, no blind revert, Program stays PROGRAMA_LAB', () => {
    const c = ev.case_r5_04_preview_drift_after_set_cut;
    assert.equal(c.bannerOutcome, 'PARTIAL');
    assert.deepEqual(c.writes, ['SetCurrentSceneTransition:Cut']);
    assert.equal(c.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.finalPreviewScene, 'ESCENA_EXTERNA');
    assert.equal(c.finalTransitionName, 'Cut');
    assert.equal(c.auditDelta, 1);
    assert.ok(fs.existsSync(path.join(outDir, c.screenshot)));
  });

  it('5. Mid-revalidation external SceneTransitionStarted in Electron UI: INVALIDATED, 0 writes, Program stays PROGRAMA_LAB', () => {
    const c = ev.case_r5_05_external_transition_in_progress;
    assert.equal(c.bannerOutcome, 'INVALIDATED');
    assert.deepEqual(c.writes, []);
    assert.equal(c.finalProgramScene, 'PROGRAMA_LAB');
    assert.equal(c.auditDelta, 1);
  });
});
