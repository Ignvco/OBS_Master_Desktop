/**
 * OBS MASTER V5.0 — Fase 10A-R2 Independent Evidence Verification Suite
 *
 * Strictly separates assertions for ownership, persistent report, audit count,
 * deep republication vs visibility, real local overlay DOM rendering, fault injection,
 * double-click mutex, offline/no-replay, session profile, Preparación matrix,
 * Modo Protegido characterization, unrelated controls, and safety invariants.
 *
 * Usage:
 *   EVIDENCE_10A_R2=/path/to/evidence-10a-r2.json node --test tests-lab/10a-r2/10a-r2-verify.test.mjs
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const evidencePath = process.env.EVIDENCE_10A_R2;
if (!evidencePath || !fs.existsSync(evidencePath)) {
  throw new Error(`Missing EVIDENCE_10A_R2 file: ${evidencePath}`);
}
const doc = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
const { meta, evidence, fullSimulatorRpcTrace } = doc;

describe('10A-R2 Verification — Safety & Lab Isolation Guarantees', () => {
  it('R2-SAFE-01: Zero forbidden OBS stream, record, virtual-cam, profile, or audio mutations', () => {
    assert.equal(meta.forbiddenCallsCount, 0, `Forbidden OBS calls observed: ${JSON.stringify(meta.forbiddenCalls)}`);
    assert.equal(meta.blockedExternalNetworkRequests.length, 0, 'External network calls must be 0');
    assert.ok(Array.isArray(fullSimulatorRpcTrace) && fullSimulatorRpcTrace.length > 0, 'Full simulator RPC trace must be recorded');
    assert.equal(meta.obsRealVideoVerified, false, 'Must explicitly state real OBS compositor video was NOT verified');
  });
});

describe('10A-R2 Verification — Emergency Graphics Clear (Separated Assertions)', () => {
  const c1 = evidence.case_r2_01_despeje_matriz;

  it('R2-CLR-01 (Ownership): Hides only verified managed visible sources and preserves external, local-other, file://, unknown-overlay, initially-hidden, camera, audio, background', () => {
    assert.equal(c1.managedItemsHidden.normal_101, true);
    assert.equal(c1.managedItemsHidden.group_201, true);
    assert.equal(c1.managedItemsHidden.reused_301, true);
    assert.equal(c1.setSceneItemEnabledCount, 3, 'Must send exactly 3 SetSceneItemEnabled calls (101, 201, 301)');

    assert.equal(c1.initiallyHidden_107_preservedNoRpc.stillDisabled, true);
    assert.equal(c1.initiallyHidden_107_preservedNoRpc.rpcCallsTargeting107, 0);

    assert.equal(c1.excludedAndUntouched.externalMatchingAlias_103, true);
    assert.equal(c1.excludedAndUntouched.unrelatedLocalPath_108, true);
    assert.equal(c1.excludedAndUntouched.fileUrl_109, true);
    assert.equal(c1.excludedAndUntouched.unknownOverlayParam_110, true);
    assert.equal(c1.excludedAndUntouched.background_104, true);
    assert.equal(c1.excludedAndUntouched.camera_105, true);
    assert.equal(c1.excludedAndUntouched.audio_106, true);
    assert.equal(c1.excludedAndUntouched.cameraInGroup_202, true);
  });

  it('R2-CLR-02 (Report): Displays persistent structured Guardian report ALL_CLEAR even with active audio mute warning', () => {
    assert.equal(c1.audioWarningActiveDuringClear, true);
    assert.equal(c1.hasStructuredPanicReport, true);
    assert.equal(c1.panicBannerStatus, 'ALL_CLEAR');
  });

  it('R2-CLR-03 (Audit): Records exactly 1 audit entry for the clear operation', () => {
    assert.equal(c1.auditDelta, 1);
  });

  it('R2-CLR-04 (HTML & Overlay DOM): Hides local HTML overlays and local overlay browser DOM reflects hidden state', () => {
    assert.equal(c1.htmlStateAfterClear.lowerThirdVisibleInOBS, false);
    assert.equal(c1.htmlStateAfterClear.bannerVisibleInOBS, false);
    assert.equal(c1.htmlStateAfterClear.tickerVisibleInOBS, false);
    assert.equal(c1.localOverlayDomAfterClear.hasVisibleOverlayContent, false);
  });
});

describe('10A-R2 Verification — Deep Republication vs Visibility & Real Local Overlay DOM', () => {
  const c2 = evidence.case_r2_02_republicacion_y_overlay;

  it('R2-REPUB-01: Content Studio publication persists updated identity & content while keeping graphic hidden (publication != visibility)', () => {
    assert.equal(c2.editRes.edited, true);
    assert.ok(c2.revAfterRepub > c2.revBefore, 'Station revision must increment on publication');
    assert.equal(c2.publishedGraphicIdentity.type, 'lower-third');
    assert.equal(c2.publishedGraphicIdentity.publishedContentName, c2.expectedUpdatedTitle);

    // Publication MUST NOT automatically turn visibility ON in OBS or HTML!
    assert.equal(c2.afterRepublishBeforeEnable.htmlVisibleInOBS, false);
    assert.equal(c2.afterRepublishBeforeEnable.obsItem101Enabled, false);
    assert.equal(c2.afterRepublishBeforeEnable.localOverlayHasVisibleContent, false);
  });

  it('R2-REPUB-02: Re-enabling via En Vivo enables simulated OBS item 101 AND real local browser overlay DOM renders updated title', () => {
    assert.equal(c2.reEnableViaEnVivo.toggleRes.clicked, true);
    assert.equal(c2.reEnableViaEnVivo.rpcSetEnabledTrueSent, true);
    assert.equal(c2.reEnableViaEnVivo.obsItem101Enabled, true);
    assert.equal(c2.reEnableViaEnVivo.htmlVisibleInOBS, true);
    assert.equal(c2.reEnableViaEnVivo.localOverlayRendersUpdatedTitle, true);
    assert.equal(c2.obsRealVideoVerified, false);
  });
});

describe('10A-R2 Verification — Fault Injection, Double-Click Mutex & Offline No-Replay', () => {
  const c3 = evidence.case_r2_03_fallos_lectura_y_grupo;
  const c4 = evidence.case_r2_04_doble_clic_y_offline_sin_replay;

  it('R2-FAULT-01: GetInputSettings failure preserves uncertain sources untouched, reports PARTIAL, logs 1 audit entry', () => {
    assert.equal(c3.inputSettingsFailure.item101Untouched, true);
    assert.equal(c3.inputSettingsFailure.item301Untouched, true);
    assert.equal(c3.inputSettingsFailure.setItemCallsTargeting101Or301, 0);
    assert.equal(c3.inputSettingsFailure.verifiableGroupItem201Hidden, true);
    assert.equal(c3.inputSettingsFailure.panicBannerStatus, 'PARTIAL');
    assert.equal(c3.inputSettingsFailure.auditDelta, 1);
  });

  it('R2-FAULT-02: GetGroupSceneItemList failure reports PARTIAL and logs 1 audit entry', () => {
    assert.equal(c3.groupListFailure.groupItem201Untouched, true);
    assert.equal(c3.groupListFailure.normalItem101Hidden, true);
    assert.equal(c3.groupListFailure.panicBannerStatus, 'PARTIAL');
    assert.equal(c3.groupListFailure.auditDelta, 1);
  });

  it('R2-MUTEX-01: Rapid double-click on Pánico sends 1 set of OBS calls (3) and 1 audit entry', () => {
    assert.equal(c4.doubleClick.setSceneItemEnabledCount, 3);
    assert.equal(c4.doubleClick.auditDelta, 1);
    assert.equal(c4.doubleClick.panicBannerStatus, 'ALL_CLEAR');
  });

  it('R2-OFFLINE-01: Pánico works coherently offline (HTML hidden, OBS_DISCONNECTED, 0 OBS calls, 1 audit) and reconnect replays 0 commands', () => {
    assert.equal(c4.offlineClear.panicButtonEnabledOffline, true);
    assert.equal(c4.offlineClear.rpcCallsWhileOffline, 0);
    assert.equal(c4.offlineClear.htmlLowerThirdHidden, true);
    assert.equal(c4.offlineClear.panicBannerStatus, 'OBS_DISCONNECTED');
    assert.equal(c4.offlineClear.auditDelta, 1);

    assert.equal(c4.reconnectNoReplay.replayedSetSceneItemEnabledCount, 0);
    assert.equal(c4.reconnectNoReplay.obsItem101StillEnabledAfterReconnect, true);
  });
});

describe('10A-R2 Verification — Session Output Profile, No Disk/OBS Persistence & Unrelated Controls', () => {
  const c5 = evidence.case_r2_05_perfil_stress_y_controles;

  it('R2-PROF-01: Output profile is session-only (not persisted to localStorage), sends 0 OBS profile/output mutations, and survives all 3 return routes with V-CAM OFF/ON', () => {
    assert.equal(c5.storagePersistedProfile, false, 'Output profile must NOT be saved to localStorage/disk');
    assert.equal(c5.obsProfileOrOutputMutationsCount, 0, 'Switching output profile must NEVER mutate OBS profile or outputs');
    assert.equal(c5.routesCheck.length, 6);
    for (const r of c5.routesCheck) {
      assert.equal(r.observedProfile, 'EXTERNAL_PLATFORM_WORKFLOW', `Lost profile returning from ${r.returnedFrom} (vcam=${r.vcamActive})`);
      assert.equal(r.vcamRequiredLabel, 'SÍ');
      if (!r.vcamActive) {
        assert.match(r.preflightText, /BLOCKED/i);
        assert.equal(r.startStreamDisabled, true);
      } else {
        assert.match(r.preflightText, /READY/i);
        assert.equal(r.startStreamDisabled, false);
      }
    }
  });

  it('R2-UNREL-01: Unrelated OBS controls (Studio Mode toggle) remain intact', () => {
    assert.equal(c5.unrelatedControlsIntact.studioModeToggleWorked, true);
  });
});

describe('10A-R2 Verification — Preparación Matrix (Positive & Negative)', () => {
  const c6 = evidence.case_r2_06_preparacion_matriz;

  it('R2-PREP-01: DIRECT_OBS_YOUTUBE removes V-CAM & StreamYard, remains pending until manual checks, and never auto-checks', () => {
    assert.equal(c6.directNegativeUnchecked.showsVirtualCamCheck, false);
    assert.equal(c6.directNegativeUnchecked.mentionsStreamYardAnywhere, false);
    assert.equal(c6.directNegativeUnchecked.badgePending, true);
    assert.equal(c6.directNegativeUnchecked.badgeReady, false);

    assert.equal(c6.directPositiveComplete.showsVirtualCamCheck, false);
    assert.equal(c6.directPositiveComplete.mentionsStreamYardAnywhere, false);
    assert.equal(c6.directPositiveComplete.badgeReady, true);
  });

  it('R2-PREP-02: EXTERNAL_PLATFORM_WORKFLOW requires V-CAM & StreamYard without inheriting check state', () => {
    assert.equal(c6.externalNegativeVcamOff.showsVirtualCamCheck, true);
    assert.equal(c6.externalNegativeVcamOff.mentionsStreamYardAnywhere, true);
    assert.equal(c6.externalNegativeVcamOff.badgePending, true);
    const syOff = c6.externalNegativeVcamOff.manualChecks.find((m) => /StreamYard preparado/i.test(m.text));
    assert.ok(syOff && syOff.checked === false, 'StreamYard check must start unchecked (no cross-inheritance)');

    assert.equal(c6.externalNegativeVcamOnNoStreamyard.badgePending, true);
    assert.equal(c6.externalPositiveComplete.badgeReady, true);
  });
});

describe('10A-R2 Verification — Modo Protegido Characterization (Policy Preserved Untouched)', () => {
  const c7 = evidence.case_r2_07_modo_protegido_caracterizacion;

  it('R2-PROT-01: Preview never modifies Program and reconnect never fires a pending transition', () => {
    assert.equal(c7.policyPreservedUnchangedForOperatorDecision, true);
    assert.equal(c7.previewNeverModifiesProgram.programBefore, 'PROGRAMA_LAB');
    assert.equal(c7.previewNeverModifiesProgram.programAfter, 'PROGRAMA_LAB');
    assert.equal(c7.previewNeverModifiesProgram.programMutationCalls, 0);
    assert.equal(c7.reconnectNeverFiresPendingTransition.transitionCallsOnReconnect, 0);
  });
});
