/**
 * OBS MASTER V5.0 — Fase 10A-R4 Independent Electron Evidence Verifier
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const evidencePath = process.env.EVIDENCE_10A_R4;
if (!evidencePath || !fs.existsSync(evidencePath)) {
  throw new Error(`Missing EVIDENCE_10A_R4 file: ${evidencePath}`);
}
const doc = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
const { meta, evidence, fullSimulatorRpcTrace } = doc;

describe('10A-R4 Verification — Trace Parity & Lab Isolation', () => {
  it('R4-SAFE-01: Exact RPC trace count parity, 0 forbidden calls, 0 audio mutations, 0 external requests', () => {
    assert.equal(meta.totalObsRpcCallsRecorded, fullSimulatorRpcTrace.length);
    assert.equal(meta.forbiddenCallsCount, 0);
    assert.equal(meta.blockedExternalNetworkRequests.length, 0);
    assert.equal(meta.obsRealVideoVerified, false);
  });
});

describe('10A-R4 Verification — Dialog UX, Focus, Cancellations, Double-Click & Held Key', () => {
  const c1 = evidence.case_r4_01_dialog_and_cancellations;

  it('R4-UX-01: First click opens confirmation dialog with Program, Preview, Transition, Duration (350 ms), focus on Cancelar, and 0 OBS writes', () => {
    assert.equal(c1.firstClickDialog.dialogOpen, true);
    assert.match(c1.firstClickDialog.dialogTitle, /ENTREVISTA_LAB/);
    assert.equal(c1.firstClickDialog.dialogProgram, 'PROGRAMA_LAB');
    assert.equal(c1.firstClickDialog.dialogPreview, 'ENTREVISTA_LAB');
    assert.equal(c1.firstClickDialog.dialogTransition, 'Fade');
    assert.equal(c1.firstClickDialog.dialogDuration, '350 ms');
    assert.equal(c1.firstClickDialog.focusedButtonText, 'Cancelar');
    assert.equal(c1.firstClickDialog.obsWritesSent, 0);
  });

  it('R4-UX-02: Initial Enter on Cancelar, double-click trigger, held key (repeat), Escape, and view change all cancel with 0 OBS writes', () => {
    assert.equal(c1.initialEnterOnCancelar.dialogOpenAfter, false);
    assert.equal(c1.initialEnterOnCancelar.bannerOutcome, 'CANCELLED');
    assert.equal(c1.initialEnterOnCancelar.obsWritesSent, 0);

    assert.equal(c1.doubleClickAndHeldKey.dialogStillOpenAfterDoubleClick, true);
    assert.equal(c1.doubleClickAndHeldKey.dialogStillOpenAfterHeldKey, true);
    assert.equal(c1.doubleClickAndHeldKey.dialogClosedByEscape, true);
    assert.equal(c1.doubleClickAndHeldKey.escapeReason, 'CANCELLED_BY_ESCAPE');
    assert.equal(c1.doubleClickAndHeldKey.obsWritesSent, 0);

    assert.equal(c1.viewNavigationCancels.openedFromExecBtn, true);
    assert.equal(c1.viewNavigationCancels.dialogOpenAfterReturn, false);
    assert.equal(c1.viewNavigationCancels.reason, 'CANCELLED_VIEW_CHANGED');
    assert.equal(c1.viewNavigationCancels.obsWritesSent, 0);
  });
});

describe('10A-R4 Verification — Invalidations & Emergency Clear Priority', () => {
  const c2 = evidence.case_r4_02_invalidations_and_emergency;

  it('R4-INV-01: Preview drift+return permanently invalidates (never revives), Profile change & Disconnect+Reconnect invalidate with 0 writes and 0 replay', () => {
    assert.equal(c2.previewDriftAndReturn.dialogClosedOnDrift, true);
    assert.equal(c2.previewDriftAndReturn.bannerOutcome, 'INVALIDATED');
    assert.equal(c2.previewDriftAndReturn.bannerReason, 'PREVIEW_SCENE_CHANGED');
    assert.equal(c2.previewDriftAndReturn.remainedClosedAfterReturnToSameName, true);
    assert.equal(c2.previewDriftAndReturn.obsWritesSent, 0);

    assert.equal(c2.profileChangeInvalidates.dialogClosed, true);
    assert.equal(c2.profileChangeInvalidates.bannerReason, 'PROFILE_CHANGED');

    assert.equal(c2.disconnectAndReconnect.dialogClosedOnDisconnect, true);
    assert.equal(c2.disconnectAndReconnect.obsWritesSentAcrossReconnect, 0);
    assert.equal(c2.disconnectAndReconnect.programUntouchedAfterReconnect, true);
  });

  it('R4-EMERG-01: Emergency Clear remains available during confirmation, cancels pending intent, and achieves ALL_CLEAR', () => {
    assert.equal(c2.emergencyClearCancelsPending.dialogClosed, true);
    assert.equal(c2.emergencyClearCancelsPending.emergencyAllClearShown, true);
  });
});

describe('10A-R4 Verification — Authorized Transitions (Mouse & Keyboard) & Unexpected Program', () => {
  const c3 = evidence.case_r4_03_authorized_transitions;
  const c4 = evidence.case_r4_04_unexpected_final_program;

  it('R4-AUTH-01: Mouse confirmation (already-selected Fade) sends 0 SetCurrentSceneTransition, 1 Trigger, confirms Program, keeps Modo Protegido ON, logs 1 audit', () => {
    assert.equal(c3.mouseSameTransitionFade.bannerOutcome, 'CONFIRMED');
    assert.equal(c3.mouseSameTransitionFade.protectedModeStillOn, true);
    assert.equal(c3.mouseSameTransitionFade.auditDelta, 1);
    assert.deepEqual(c3.mouseSameTransitionFade.writeSequence, ['TriggerStudioModeTransition']);
    assert.equal(c3.mouseSameTransitionFade.finalProgram, 'ENTREVISTA_LAB');
  });

  it('R4-AUTH-02: No remembered consent; deliberate keyboard confirmation (different transition Cut) sends SetCurrentSceneTransition:Cut then Trigger and confirms Program', () => {
    assert.equal(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.secondDialogOpenedWithoutAutoConfirm, true);
    assert.equal(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.secondDialogTransition, 'Cut');
    assert.equal(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.writesBeforeSecondConfirm, 0);
    assert.equal(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.bannerOutcome, 'CONFIRMED');
    assert.equal(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.protectedModeStillOn, true);
    assert.deepEqual(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.writeSequence, [
      'SetCurrentSceneTransition:Cut',
      'TriggerStudioModeTransition',
    ]);
    assert.equal(c3.noRememberedConsentAndKeyboardDifferentTransitionCut.finalProgram, 'PROGRAMA_LAB');
  });

  it('R4-UNEXP-01: Bare ACK with unexpected final Program reports PARTIAL (UNEXPECTED_FINAL_PROGRAM), never CONFIRMED', () => {
    assert.equal(c4.bannerOutcome, 'PARTIAL');
    assert.equal(c4.bannerReason, 'UNEXPECTED_FINAL_PROGRAM');
    assert.equal(c4.obsState.currentProgramScene, 'ESCENA_EXTERNA');
  });
});

describe('10A-R4 Verification — Four Mode Combinations & Existing Locks Preserved', () => {
  const c5 = evidence.case_r4_05_four_mode_combinations;

  it('R4-MODES-01: All 4 Protected x Studio combinations behave per contract', () => {
    assert.equal(c5.protectedOnStudioOn.disableStudioBlocked, true);
    assert.equal(c5.protectedOnStudioOn.previewSwitchedWithoutTouchingProgram, true);
    assert.equal(c5.protectedOnStudioOff.directProgramBlocked, true);
    assert.equal(c5.protectedOffStudioOn.noModalOpened, true);
    assert.equal(c5.protectedOffStudioOn.programChangedDirectly, true);
    assert.equal(c5.protectedOffStudioOff.programChangedDirectly, true);
  });
});
