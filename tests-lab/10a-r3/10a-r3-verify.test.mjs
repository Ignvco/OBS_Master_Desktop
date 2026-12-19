/**
 * OBS MASTER V5.0 — Fase 10A-R3 Independent Electron + Overlay Evidence Verifier
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const evidencePath = process.env.EVIDENCE_10A_R3;
if (!evidencePath || !fs.existsSync(evidencePath)) {
  throw new Error(`Missing EVIDENCE_10A_R3 file: ${evidencePath}`);
}
const doc = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
const { meta, evidence, fullSimulatorRpcTrace } = doc;

describe('10A-R3 Verification — Trace Integrity & Lab Isolation', () => {
  it('R3-SAFE-01: Exact RPC trace count parity, 0 forbidden calls, 0 external requests, real OBS video explicitly false', () => {
    assert.equal(meta.totalObsRpcCallsRecorded, fullSimulatorRpcTrace.length, 'Meta RPC count must match fullSimulatorRpcTrace length exactly');
    assert.equal(meta.forbiddenCallsCount, 0);
    assert.equal(meta.blockedExternalNetworkRequests.length, 0);
    assert.equal(meta.obsRealVideoVerified, false);
  });
});

describe('10A-R3 Verification — Both UI Buttons Preserve is_local_file=true with Residual Managed URL', () => {
  const both = evidence.case_r3_01_both_buttons_local_file_preserved;

  for (const [btnKey, label] of [
    ['panicTopButton', 'Pánico: Despejar Gráficas'],
    ['guardianClearButton', 'Despeje de Gráficas'],
  ]) {
    it(`R3-LOCAL-${btnKey}: ${label} hides exact managed items (101, 201, 301), preserves is_local_file=true (111) + external (103) + hidden (107) + camera/audio/bg, reports ALL_CLEAR, logs 1 audit`, () => {
      const r = both[btnKey];
      assert.equal(r.clicked.clicked, true);
      assert.equal(r.panicBannerStatus, 'ALL_CLEAR');
      assert.equal(r.auditDelta, 1);
      assert.equal(r.hasLocalFileExcludedMention, true);
      assert.equal(r.hasExternalExcludedMention, true);
      assert.deepEqual(r.writeTargets, [
        'PROGRAMA_LAB:101:false',
        'GRP_GRAFICAS:201:false',
        'ENTREVISTA_LAB:301:false',
      ]);
      assert.equal(r.managedHidden.normal_101, true);
      assert.equal(r.managedHidden.group_201, true);
      assert.equal(r.managedHidden.reused_301, true);
      assert.equal(r.preservedUntouched.localFileResidualUrl_111, true);
      assert.equal(r.preservedUntouched.externalHomonym_103, true);
      assert.equal(r.preservedUntouched.initiallyHidden_107_zeroWrites, true);
      assert.equal(r.preservedUntouched.camera_105, true);
      assert.equal(r.preservedUntouched.audio_106, true);
      assert.equal(r.preservedUntouched.background_104, true);
      assert.equal(r.preservedUntouched.cameraInGroup_202, true);
      assert.equal(r.htmlLowerThirdHidden, true);
      assert.equal(r.localOverlayHidden, true);
    });
  }
});

describe('10A-R3 Verification — Malformed Payloads, Ambiguous Local File & Mid-Clear Disconnect', () => {
  const c2 = evidence.case_r3_02_malformed_and_ambiguous_in_ui;
  const c3 = evidence.case_r3_03_mid_clear_disconnect_no_replay;

  it('R3-MALFORMED-01: Malformed GetSceneItemList ({}) in UI prevents ALL_CLEAR (reports PARTIAL), continues clearing verifiable scenes, logs 1 audit', () => {
    assert.equal(c2.malformedSceneItems.panicBannerStatus, 'PARTIAL');
    assert.equal(c2.malformedSceneItems.auditDelta, 1);
    assert.equal(c2.malformedSceneItems.verifiable101Hidden, true);
    assert.equal(c2.malformedSceneItems.verifiable201Hidden, true);
    assert.equal(c2.malformedSceneItems.malformed301Untouched, true);
  });

  it('R3-AMBIG-01: Ambiguous local_file mode in UI preserves source untouched (0 writes), reports PARTIAL, logs 1 audit', () => {
    assert.equal(c2.ambiguousLocalFile.panicBannerStatus, 'PARTIAL');
    assert.equal(c2.ambiguousLocalFile.auditDelta, 1);
    assert.equal(c2.ambiguousLocalFile.ambiguous111Untouched, true);
    assert.equal(c2.ambiguousLocalFile.zeroWritesTargeting111, true);
  });

  it('R3-DROP-01: Mid-clear OBS disconnect reports PARTIAL, aborts remaining writes, and replays 0 commands after auto-reconnect', () => {
    assert.equal(c3.panicBannerStatus, 'PARTIAL');
    assert.equal(c3.auditDelta, 1);
    assert.deepEqual(c3.writesBeforeDrop, [101]);
    assert.equal(c3.replayedWritesAfterReconnect, 0);
    assert.equal(c3.item301StillEnabledAfterReconnect, true);
  });
});

describe('10A-R3 Verification — Post-Clear Republication vs Visibility & 1920x1080 Local Overlay', () => {
  const c4 = evidence.case_r3_04_republish_and_overlay_dom;

  it('R3-REPUB-01: Publication updates content while remaining hidden; En Vivo toggle enables OBS item 101 and renders updated title in 1920x1080 local overlay', () => {
    assert.equal(c4.editRes.edited, true);
    assert.ok(c4.revAfterRepub > c4.revBefore);
    assert.equal(c4.publishedContentName, c4.expectedTitle);
    assert.equal(c4.afterRepublishStillHidden.htmlVisibleInOBS, false);
    assert.equal(c4.afterRepublishStillHidden.obsItem101Enabled, false);
    assert.equal(c4.afterRepublishStillHidden.overlayHasVisibleContent, false);

    assert.equal(c4.afterReEnableInEnVivo.htmlVisibleInOBS, true);
    assert.equal(c4.afterReEnableInEnVivo.obsItem101Enabled, true);
    assert.equal(c4.afterReEnableInEnVivo.overlayRendersUpdatedTitle, true);
    assert.equal(c4.obsRealVideoVerified, false);
  });
});
