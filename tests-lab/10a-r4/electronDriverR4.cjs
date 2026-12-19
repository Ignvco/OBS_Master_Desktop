/**
 * OBS MASTER V5.0 — Fase 10A-R4 Sandboxed Electron 45.8.1 Driver
 *
 * Tests Option B protected transition UX, keyboard/mouse flows, cancel/Escape/view-change/Emergency-Clear,
 * invalidation on Preview drift+return, Profile change, Disconnect+Reconnect,
 * authorized transitions (same transition & different transition via mouse & keyboard),
 * unexpected final Program, and all 4 mode combinations.
 */
const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const APP_URL = process.env.LAB_APP_URL;
const OBS_PORT = Number(process.env.LAB_OBS_PORT);
const CTRL_URL = process.env.LAB_CTRL_URL;
const SHOTS_DIR = process.env.LAB_SHOTS_DIR;
const USER_DATA_DIR = process.env.LAB_USER_DATA_DIR;

app.setPath('userData', USER_DATA_DIR);
app.on('window-all-closed', (e) => e.preventDefault());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ctrl(p, init) {
  const r = await fetch(CTRL_URL + p, init);
  return await r.json();
}
async function waitUntil(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await fn();
    if (last && last.ok) return last;
    await sleep(150);
  }
  throw new Error(`Timeout waiting for ${label}: ${JSON.stringify(last)}`);
}

app.whenReady().then(async () => {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    try {
      const u = new URL(details.url);
      if (u.protocol === 'devtools:' || u.protocol === 'data:' || u.protocol === 'blob:') return callback({});
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1') return callback({});
      void fetch(CTRL_URL + '/blocked-external?url=' + encodeURIComponent(details.url)).catch(() => {});
      return callback({ cancel: true });
    } catch {
      return callback({ cancel: true });
    }
  });

  const win = new BrowserWindow({
    show: false,
    width: 1440,
    height: 980,
    backgroundColor: '#090A0E',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });

  async function saveShot(name) {
    await win.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 90))))',
    );
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(SHOTS_DIR, name), img.toPNG());
    return 'screenshots/' + name;
  }

  async function clickButton(pattern) {
    return await win.webContents.executeJavaScript(`
      (() => {
        const re = new RegExp(${JSON.stringify(pattern)}, 'i');
        const btn = Array.from(document.querySelectorAll('button')).find((b) => {
          const text = (b.textContent || '').replace(/\\s+/g, ' ').trim();
          const title = (b.getAttribute('title') || '').trim();
          const aria = (b.getAttribute('aria-label') || '').trim();
          return re.test(text) || re.test(title) || re.test(aria);
        });
        if (!btn) return { found: false, disabled: true, clicked: false };
        if (btn.disabled) return { found: true, disabled: true, clicked: false };
        btn.click();
        return { found: true, disabled: false, clicked: true };
      })()
    `);
  }

  async function readUi() {
    return await win.webContents.executeJavaScript(`
      (() => {
        const txt = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const dlg = document.querySelector('[data-testid="protected-transition-dialog"]');
        const banner = document.querySelector('[data-testid="protected-transition-outcome-banner"]');
        const activeEl = document.activeElement;
        const auditMatch = txt.match(/Auditoría\\s*\\((\\d+)\\)/);
        const protBtn = Array.from(document.querySelectorAll('button')).find((b) => /modo protegido/i.test((b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent || '')));
        return {
          obsConnected: /OBS CONECTADO/i.test(txt),
          obsDisconnected: /OBS DESCONECTADO|OBS_DISCONNECTED/i.test(txt),
          protectedModeOn: Boolean(protBtn && /Desactivar modo protegido/i.test(protBtn.getAttribute('aria-label') || protBtn.getAttribute('title') || protBtn.textContent || '')),
          auditCount: auditMatch ? Number(auditMatch[1]) : null,
          dialogOpen: Boolean(dlg),
          dialogIntentId: dlg ? dlg.getAttribute('data-intent-id') : null,
          dialogTitle: dlg ? (dlg.querySelector('#protected-transition-dialog-title')?.textContent || '').trim() : null,
          dialogProgram: dlg ? (dlg.querySelector('[data-testid="ptx-program-scene"]')?.textContent || '').trim() : null,
          dialogPreview: dlg ? (dlg.querySelector('[data-testid="ptx-preview-scene"]')?.textContent || '').trim() : null,
          dialogTransition: dlg ? (dlg.querySelector('[data-testid="ptx-transition-name"]')?.textContent || '').trim() : null,
          dialogDuration: dlg ? (dlg.querySelector('[data-testid="ptx-transition-duration"]')?.textContent || '').trim() : null,
          focusedButtonText: activeEl ? (activeEl.textContent || '').replace(/\\s+/g, ' ').trim() : null,
          bannerOutcome: banner ? banner.getAttribute('data-transition-outcome') : null,
          bannerReason: banner ? banner.getAttribute('data-transition-reason') : null,
          hasEmergencyAllClear: /DESPEJE DE EMERGENCIA — ALL_CLEAR/i.test(txt),
        };
      })()
    `);
  }

  async function seedAndConnect() {
    await win.loadURL(APP_URL);
    await win.webContents.executeJavaScript(`
      localStorage.setItem('stdq_obs_connection_config', JSON.stringify({
        host: '127.0.0.1', port: ${OBS_PORT}, autoConnect: true, useSsl: false, password: ''
      }));
      localStorage.setItem('stdq_obs_master_episode_v3', JSON.stringify({
        id: 'ep-lab-10a-r4', number: 102, season: 1, title: 'Episodio Sintético 10A-R4',
        subtitle: 'Laboratorio aislado R4', date: '2026-12-19', description: 'Pruebas 10A-R4',
        hosts: [{ id: 'op', name: 'Operador Lab', role: 'Operador', handle: '@lab' }],
        tags: ['10A-R4'],
        rundown: [
          { id: 'b1', order: 1, timePlanned: '21:00:00', title: 'Apertura', presenter: 'Operador Lab', durationSeconds: 300, obsSceneTarget: 'PROGRAMA_LAB', graphicComponents: ['lower-third'], notes: '', status: 'pending', introVideoAttached: false }
        ],
        questions: [], phrases: [], scriptures: [], quotes: [], tickerNews: [],
        preparation: { startTime: '21:00', manualChecks: {} }
      }));
      true;
    `);
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => ({ ok: (await readUi()).obsConnected }), 15_000, 'OBS connected');
  }

  async function resetScenario({ studioMode = true } = {}) {
    await ctrl('/obs/allow-connect');
    await ctrl(`/obs/reset?studioMode=${studioMode}`);
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => ({ ok: (await readUi()).obsConnected }), 15_000, 'OBS connected after reset');
    await sleep(300);
  }

  await seedAndConnect();
  const evidence = {};

  // =========================================================================
  // 1. FIRST CLICK, INITIAL FOCUS ON CANCELAR, INITIAL ENTER, DOUBLE-CLICK, HELD KEY, ESCAPE, VIEW CHANGE
  // =========================================================================
  {
    await resetScenario({ studioMode: true });
    const mark0 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Transición a Program$');
    await sleep(300);
    const uiDialogOpen = await readUi();
    const shotDialog = await saveShot('r4_01_dialogo_confirmacion_abierto.png');
    const rpcAfterFirstClick = (await ctrl('/obs/rpc-since?mark=' + mark0)).calls;

    // Initial Enter while focus is on Cancelar -> MUST cancel (0 OBS writes)
    await win.webContents.executeJavaScript(`
      (() => {
        const el = document.activeElement;
        if (el) el.click();
        return el ? el.textContent.trim() : null;
      })()
    `);
    await sleep(250);
    const uiAfterInitialCancel = await readUi();
    const rpcAfterCancel = (await ctrl('/obs/rpc-since?mark=' + mark0)).calls;

    // Double-click trigger + held key (repeat: true) -> NEVER confirms (0 OBS writes)
    const markDbl = (await ctrl('/obs/state')).rpcMark;
    await win.webContents.executeJavaScript(`
      (() => {
        const b = Array.from(document.querySelectorAll('button')).find((el) => /^Transición a Program$/i.test((el.textContent || '').trim()));
        if (b) { b.click(); b.click(); }
      })()
    `);
    await sleep(250);
    const uiAfterDbl = await readUi();
    // Simulate held Enter (repeat: true) on Confirmar transición -> MUST NOT confirm!
    await win.webContents.executeJavaScript(`
      (() => {
        const c = Array.from(document.querySelectorAll('button')).find((el) => /^Confirmar transición$/i.test((el.textContent || '').trim()));
        if (c) {
          c.focus();
          c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }));
        }
      })()
    `);
    await sleep(250);
    const uiAfterHeldKey = await readUi();

    // Press Escape -> MUST cancel cleanly
    await win.webContents.executeJavaScript(`
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', repeat: false, bubbles: true, cancelable: true }));
    `);
    await sleep(250);
    const uiAfterEscape = await readUi();
    const rpcDblEsc = (await ctrl('/obs/rpc-since?mark=' + markDbl)).calls;

    // Open dialog again, then navigate to Biblioteca -> MUST cancel (CANCELLED_VIEW_CHANGED)
    const markNav = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Ejecutar Fade$');
    await sleep(250);
    const openedFromExecBtn = (await readUi()).dialogOpen;
    await clickButton('^Biblioteca$');
    await sleep(300);
    await clickButton('^En Vivo$');
    await sleep(300);
    const uiAfterViewReturn = await readUi();
    const rpcNav = (await ctrl('/obs/rpc-since?mark=' + markNav)).calls;

    evidence.case_r4_01_dialog_and_cancellations = {
      firstClickDialog: {
        dialogOpen: uiDialogOpen.dialogOpen,
        dialogTitle: uiDialogOpen.dialogTitle,
        dialogProgram: uiDialogOpen.dialogProgram,
        dialogPreview: uiDialogOpen.dialogPreview,
        dialogTransition: uiDialogOpen.dialogTransition,
        dialogDuration: uiDialogOpen.dialogDuration,
        focusedButtonText: uiDialogOpen.focusedButtonText,
        obsWritesSent: rpcAfterFirstClick.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
        screenshot: shotDialog,
      },
      initialEnterOnCancelar: {
        dialogOpenAfter: uiAfterInitialCancel.dialogOpen,
        bannerOutcome: uiAfterInitialCancel.bannerOutcome,
        obsWritesSent: rpcAfterCancel.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
      },
      doubleClickAndHeldKey: {
        dialogStillOpenAfterDoubleClick: uiAfterDbl.dialogOpen,
        dialogStillOpenAfterHeldKey: uiAfterHeldKey.dialogOpen,
        dialogClosedByEscape: !uiAfterEscape.dialogOpen,
        escapeReason: uiAfterEscape.bannerReason,
        obsWritesSent: rpcDblEsc.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
      },
      viewNavigationCancels: {
        openedFromExecBtn,
        dialogOpenAfterReturn: uiAfterViewReturn.dialogOpen,
        reason: uiAfterViewReturn.bannerReason,
        obsWritesSent: rpcNav.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
      },
    };
  }

  // =========================================================================
  // 2. INVALIDATIONS: PREVIEW CHANGE+RETURN, PROFILE CHANGE, DISCONNECT+RECONNECT, EMERGENCY CLEAR
  // =========================================================================
  {
    // 2A: Preview changes to ESCENA_EXTERNA and returns to ENTREVISTA_LAB -> permanently invalidated, NEVER revives
    await resetScenario({ studioMode: true });
    const markInv = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Transición a Program$');
    await sleep(250);
    await ctrl('/obs/ext-preview?sceneName=ESCENA_EXTERNA');
    await sleep(300);
    const uiAfterDrift = await readUi();
    const shotInv = await saveShot('r4_02_confirmacion_invalidada_cambio_preview.png');
    await ctrl('/obs/ext-preview?sceneName=ENTREVISTA_LAB');
    await sleep(300);
    const uiAfterReturnSameName = await readUi();
    const rpcInv = (await ctrl('/obs/rpc-since?mark=' + markInv)).calls;

    // 2B: Profile change while dialog open -> invalidated
    await resetScenario({ studioMode: true });
    await clickButton('^Transición a Program$');
    await sleep(250);
    await clickButton('^Flujo Externo$');
    await sleep(300);
    const uiAfterProfile = await readUi();

    // 2C: Disconnect & reconnect while dialog open -> invalidated, 0 writes, 0 replay on reconnect
    await resetScenario({ studioMode: true });
    const markDisc = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Transición a Program$');
    await sleep(250);
    await ctrl('/obs/disconnect');
    await waitUntil(async () => ({ ok: (await readUi()).obsDisconnected }), 8_000, 'OBS disconnected with dialog open');
    const uiAfterDisc = await readUi();
    await ctrl('/obs/allow-connect');
    await waitUntil(async () => ({ ok: (await readUi()).obsConnected }), 15_000, 'OBS reconnected');
    await sleep(500);
    const rpcDiscReconn = (await ctrl('/obs/rpc-since?mark=' + markDisc)).calls;
    const obsAfterReconn = (await ctrl('/obs/state')).obs;

    // 2D: Emergency Clear button inside dialog -> cancels confirmation AND executes ALL_CLEAR!
    await resetScenario({ studioMode: true });
    await clickButton('^Transición a Program$');
    await sleep(250);
    await clickButton('^Despeje de Emergencia$');
    await sleep(800);
    const uiAfterEmerg = await readUi();

    evidence.case_r4_02_invalidations_and_emergency = {
      previewDriftAndReturn: {
        dialogClosedOnDrift: !uiAfterDrift.dialogOpen,
        bannerOutcome: uiAfterDrift.bannerOutcome,
        bannerReason: uiAfterDrift.bannerReason,
        remainedClosedAfterReturnToSameName: !uiAfterReturnSameName.dialogOpen,
        obsWritesSent: rpcInv.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
        screenshot: shotInv,
      },
      profileChangeInvalidates: {
        dialogClosed: !uiAfterProfile.dialogOpen,
        bannerReason: uiAfterProfile.bannerReason,
      },
      disconnectAndReconnect: {
        dialogClosedOnDisconnect: !uiAfterDisc.dialogOpen,
        obsWritesSentAcrossReconnect: rpcDiscReconn.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
        programUntouchedAfterReconnect: obsAfterReconn.currentProgramScene === 'PROGRAMA_LAB',
      },
      emergencyClearCancelsPending: {
        dialogClosed: !uiAfterEmerg.dialogOpen,
        emergencyAllClearShown: uiAfterEmerg.hasEmergencyAllClear,
      },
    };
  }

  // =========================================================================
  // 3. AUTHORIZED TRANSITIONS: MOUSE (SAME TRANSITION) & KEYBOARD (DIFFERENT TRANSITION) + NO REMEMBERED CONSENT
  // =========================================================================
  {
    await resetScenario({ studioMode: true });
    const auditBefore = (await readUi()).auditCount ?? 0;
    const markSame = (await ctrl('/obs/state')).rpcMark;

    // 3A: Mouse click Confirmar transición with already-selected Fade
    await clickButton('^Transición a Program$');
    await sleep(250);
    await clickButton('^Confirmar transición$');
    await sleep(700);
    const afterSame = await ctrl('/obs/rpc-since?mark=' + markSame);
    const uiAfterSame = await readUi();
    const shotConf = await saveShot('r4_03_transicion_autorizada_confirmada.png');

    // Verify no remembered consent: next click opens dialog again (0 writes until confirmed)
    const markSecond = (await ctrl('/obs/state')).rpcMark;
    // Select different transition "Cut" in dropdown first!
    await win.webContents.executeJavaScript(`
      (() => {
        const sel = document.querySelector('select[aria-label="Transición instalada en OBS"]');
        if (!sel) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
        setter.call(sel, 'Cut');
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return sel.value === 'Cut';
      })()
    `);
    await sleep(200);
    await clickButton('^Ejecutar Cut$');
    await sleep(250);
    const uiSecondDialog = await readUi();
    const rpcBeforeSecondConfirm = (await ctrl('/obs/rpc-since?mark=' + markSecond)).calls;

    // 3B: Deliberate keyboard confirmation (focus Confirmar transición + non-repeat Enter/click)
    await win.webContents.executeJavaScript(`
      (() => {
        const btn = Array.from(document.querySelectorAll('button')).find((b) => /^Confirmar transición$/i.test((b.textContent || '').trim()));
        if (!btn) return false;
        btn.focus();
        btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: false, bubbles: true, cancelable: true }));
        btn.click();
        return document.activeElement === btn;
      })()
    `);
    await sleep(700);
    const afterDiff = await ctrl('/obs/rpc-since?mark=' + markSecond);
    const uiAfterDiff = await readUi();

    const sameWrites = afterSame.calls.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition');
    const diffWrites = afterDiff.calls.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition');

    evidence.case_r4_03_authorized_transitions = {
      mouseSameTransitionFade: {
        bannerOutcome: uiAfterSame.bannerOutcome,
        protectedModeStillOn: uiAfterSame.protectedModeOn,
        auditDelta: (uiAfterSame.auditCount ?? 0) - auditBefore,
        writeSequence: sameWrites.map((c) => c.requestType),
        finalProgram: afterSame.obs.currentProgramScene,
        screenshot: shotConf,
      },
      noRememberedConsentAndKeyboardDifferentTransitionCut: {
        secondDialogOpenedWithoutAutoConfirm: uiSecondDialog.dialogOpen,
        secondDialogTransition: uiSecondDialog.dialogTransition,
        writesBeforeSecondConfirm: rpcBeforeSecondConfirm.filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition').length,
        bannerOutcome: uiAfterDiff.bannerOutcome,
        protectedModeStillOn: uiAfterDiff.protectedModeOn,
        writeSequence: diffWrites.map((c) => c.requestType === 'SetCurrentSceneTransition' ? `SetCurrentSceneTransition:${c.requestData.transitionName}` : c.requestType),
        finalProgram: afterDiff.obs.currentProgramScene,
      },
    };
  }

  // =========================================================================
  // 4. UNEXPECTED FINAL PROGRAM (BARE ACK MUST NOT DECLARE CONFIRMED)
  // =========================================================================
  {
    await resetScenario({ studioMode: true });
    await ctrl('/obs/unexpected-program?sceneName=ESCENA_EXTERNA');
    await clickButton('^Transición a Program$');
    await sleep(250);
    await clickButton('^Confirmar transición$');
    await sleep(900);
    const uiUnexp = await readUi();
    const shotUnexp = await saveShot('r4_04_program_final_inesperado.png');
    await ctrl('/obs/unexpected-program');

    evidence.case_r4_04_unexpected_final_program = {
      bannerOutcome: uiUnexp.bannerOutcome,
      bannerReason: uiUnexp.bannerReason,
      obsState: (await ctrl('/obs/state')).obs,
      screenshot: shotUnexp,
    };
  }

  // =========================================================================
  // 5. FOUR MODE COMBINATIONS & EXISTING LOCKS
  // =========================================================================
  {
    // 5A: Protected ON + Studio ON -> disabling Studio Mode blocked; Preview changes freely without Program change
    await resetScenario({ studioMode: true });
    const markLock = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Modo Estudio ON$');
    await sleep(250);
    await clickButton('ESCENA_EXTERNA');
    await sleep(300);
    const afterLock = await ctrl('/obs/rpc-since?mark=' + markLock);

    // 5B: Protected ON + Studio OFF -> direct Program blocked
    await resetScenario({ studioMode: false });
    const markDirectBlk = (await ctrl('/obs/state')).rpcMark;
    await clickButton('ENTREVISTA_LAB');
    await sleep(300);
    const afterDirectBlk = await ctrl('/obs/rpc-since?mark=' + markDirectBlk);

    // 5C: Protected OFF + Studio ON -> unprotected direct transition works without modal
    await resetScenario({ studioMode: true });
    await clickButton('Desactivar modo protegido');
    await sleep(200);
    const markUnprotStudio = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Transición a Program$');
    await sleep(500);
    const afterUnprotStudio = await ctrl('/obs/rpc-since?mark=' + markUnprotStudio);
    const uiUnprotStudio = await readUi();

    // 5D: Protected OFF + Studio OFF -> direct Program switch works
    await resetScenario({ studioMode: false });
    await clickButton('Desactivar modo protegido');
    await sleep(200);
    const markUnprotDirect = (await ctrl('/obs/state')).rpcMark;
    await clickButton('ENTREVISTA_LAB');
    await sleep(400);
    const afterUnprotDirect = await ctrl('/obs/rpc-since?mark=' + markUnprotDirect);

    evidence.case_r4_05_four_mode_combinations = {
      protectedOnStudioOn: {
        disableStudioBlocked: !afterLock.calls.some((c) => c.requestType === 'SetStudioModeEnabled'),
        previewSwitchedWithoutTouchingProgram: afterLock.obs.currentPreviewScene === 'ESCENA_EXTERNA' && afterLock.obs.currentProgramScene === 'PROGRAMA_LAB',
      },
      protectedOnStudioOff: {
        directProgramBlocked: !afterDirectBlk.calls.some((c) => c.requestType === 'SetCurrentProgramScene') && afterDirectBlk.obs.currentProgramScene === 'PROGRAMA_LAB',
      },
      protectedOffStudioOn: {
        noModalOpened: !uiUnprotStudio.dialogOpen,
        programChangedDirectly: afterUnprotStudio.obs.currentProgramScene === 'ENTREVISTA_LAB',
      },
      protectedOffStudioOff: {
        programChangedDirectly: afterUnprotDirect.obs.currentProgramScene === 'ENTREVISTA_LAB',
      },
    };
  }

  await ctrl('/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(evidence),
  });

  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error('ELECTRON_DRIVER_R4_FATAL:', err);
  app.exit(1);
});
