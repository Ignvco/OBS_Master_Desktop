/**
 * OBS MASTER V5.0 — Fase 10A-R5B Sandboxed Electron 45.8.1 Driver (Step 4)
 *
 * Uses the real compiled UI, real React hooks, real BroadcastGuardian, and real OBSWebSocketService
 * inside sandboxed Electron 45.8.1 against the loopback OBS v5 simulator to verify:
 *  1. InputSettingsChanged (existing scene source CAMARA_INVITADO_AJENA) on last read BEFORE Fade:
 *     INVALIDATED, 0 writes, Program unchanged, 1 audit entry, no false success -> resync -> deliberate reconfirmation CONFIRMED (1 transition).
 *  2. InputSettingsChanged on last read BEFORE selecting Cut:
 *     INVALIDATED, 0 writes (neither Set nor Trigger), Program unchanged, transition still Fade, 1 audit entry -> resync -> deliberate reconfirmation CONFIRMED.
 *  3. InputSettingsChanged on last read AFTER selecting Cut (before Trigger):
 *     PARTIAL, writes=['SetCurrentSceneTransition:Cut'], 0 Trigger, 0 retries, no automatic revert (transition stays Cut), Program unchanged, 1 audit entry
 *     -> resync -> deliberate reconfirmation CONFIRMED (1 single Trigger, Program becomes ENTREVISTA_LAB).
 *  4. Legitimate control Fade: 0 Set, 1 Trigger, CONFIRMED.
 *  5. Legitimate control Cut: Set('Cut') + 1 Trigger, CONFIRMED.
 *  6. Emergency Graphics Clear remains immediately available while confirmation is open (cancels intent, hides managed LOWER_THIRD_STDQ, preserves camera/audio, ALL_CLEAR).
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
    await sleep(120);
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

  async function selectTransition(name) {
    return await win.webContents.executeJavaScript(`
      (() => {
        const sel = document.querySelector('select[aria-label="Transición instalada en OBS"]');
        if (!sel) return { ok: false };
        const proto = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
        if (proto && proto.set) proto.set.call(sel, ${JSON.stringify(name)});
        else sel.value = ${JSON.stringify(name)};
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: sel.value };
      })()
    `);
  }

  async function readUi() {
    return await win.webContents.executeJavaScript(`
      (() => {
        const txt = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const dlg = document.querySelector('[data-testid="protected-transition-dialog"]');
        const banner = document.querySelector('[data-testid="protected-transition-outcome-banner"]');
        const auditMatch = txt.match(/Auditoría\\s*\\((\\d+)\\)/);
        return {
          obsConnected: /OBS CONECTADO/i.test(txt),
          guardianReady: /OFF AIR — READY/i.test(txt),
          auditCount: auditMatch ? Number(auditMatch[1]) : null,
          dialogOpen: Boolean(dlg),
          bannerOutcome: banner ? banner.getAttribute('data-transition-outcome') : null,
          bannerReason: banner ? banner.getAttribute('data-transition-reason') : null,
          bannerText: banner ? (banner.textContent || '').replace(/\\s+/g, ' ').trim() : null,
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
        id: 'ep-lab-10a-r5b', number: 104, season: 1, title: 'Episodio Sintético 10A-R5B',
        subtitle: 'Laboratorio aislado R5B', date: '2026-12-20', description: 'Pruebas 10A-R5B',
        hosts: [{ id: 'op', name: 'Operador Lab', role: 'Operador', handle: '@lab' }],
        tags: ['10A-R5B'],
        rundown: [
          { id: 'b1', order: 1, timePlanned: '21:00:00', title: 'Apertura', presenter: 'Operador Lab', durationSeconds: 300, obsSceneTarget: 'PROGRAMA_LAB', graphicComponents: ['lower-third'], notes: '', status: 'pending', introVideoAttached: false }
        ],
        questions: [], phrases: [], scriptures: [], quotes: [], tickerNews: [],
        preparation: { startTime: '21:00', manualChecks: {} }
      }));
      true;
    `);
    await win.loadURL(APP_URL);
    const home = await waitUntil(async () => win.webContents.executeJavaScript(`
      (() => {
        const banner = document.querySelector('.rc8-status-banner');
        const camera = document.querySelector('.rc8-switch-btn');
        return {
          ok: Boolean(banner?.classList.contains('is-ready')),
          message: banner?.textContent,
          camera: camera?.getAttribute('aria-pressed'),
          label: camera?.parentElement?.textContent
        };
      })()
    `), 15000, 'Inicio directo con motor READY y cámara virtual opcional');
    const health = await (await fetch(APP_URL + '/api/station/health')).json();
    evidence.directHome = { ...home, engineVersion: health.version, engineStatus: health.status,
      virtualCamActive: (await ctrl('/obs/state')).obs.virtualCamActive };
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.obsConnected && ui.guardianReady, ui };
    }, 15_000, 'OBS connected & Guardian READY');
  }

  async function resetScenario() {
    await ctrl('/obs/reset');
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.obsConnected && ui.guardianReady, ui };
    }, 15_000, 'OBS connected & Guardian READY after reset');
    await sleep(300);
  }

  const extractTransitionWrites = (calls) =>
    calls
      .filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition')
      .map((c) => (c.requestType === 'SetCurrentSceneTransition' ? `SetCurrentSceneTransition:${c.requestData.transitionName}` : c.requestType));

  const evidence = {};
  await seedAndConnect();

  // Verify the injected source actually exists in the simulator's scene
  const sourceCheck = await ctrl('/obs/has-input?name=CAMARA_INVITADO_AJENA');
  evidence.sourceExistsInSimulator = Boolean(sourceCheck.exists);

  // =========================================================================
  // 1. InputSettingsChanged on final GetSceneList BEFORE Fade + recovery & deliberate reconfirmation
  // =========================================================================
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog before Fade InputSettingsChanged');
    await ctrl('/obs/arm-hook?onRpc=GetSceneList&matchCallIndex=1&delayMs=110&injectEvent=input_settings_changed&inputName=CAMARA_INVITADO_AJENA');
    const mark1 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Confirmar transición$');
    const done1 = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: Boolean(ui.bannerOutcome) && (ui.auditCount || 0) > auditBefore, ui };
    }, 8000, 'Fade InputSettingsChanged banner');
    const rpc1 = await ctrl('/obs/rpc-since?mark=' + mark1);
    const shot1 = await saveShot('r5b_01_input_settings_before_fade_invalidated.png');

    // Wait for automatic read-only resync to restore Guardian READY, then perform deliberate new confirmation
    await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.obsConnected && ui.guardianReady, ui };
    }, 10_000, 'resync READY after Fade invalidation');
    await sleep(250);
    const auditBeforeReconfirm = (await readUi()).auditCount || 0;
    const mark2 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'reconfirm dialog Fade');
    await clickButton('^Confirmar transición$');
    const done2 = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED' && (ui.auditCount || 0) > auditBeforeReconfirm, ui };
    }, 8000, 'reconfirm Fade CONFIRMED');
    const rpc2 = await ctrl('/obs/rpc-since?mark=' + mark2);

    evidence.case_r5b_01_input_settings_before_fade = {
      firstAttempt: {
        bannerOutcome: done1.ui.bannerOutcome,
        bannerReason: done1.ui.bannerReason,
        auditDelta: (done1.ui.auditCount || 0) - auditBefore,
        writes: extractTransitionWrites(rpc1.calls),
        finalProgramScene: rpc1.obs.currentProgramScene,
        screenshot: shot1,
      },
      recoveryReconfirm: {
        bannerOutcome: done2.ui.bannerOutcome,
        bannerReason: done2.ui.bannerReason,
        auditDelta: (done2.ui.auditCount || 0) - auditBeforeReconfirm,
        writes: extractTransitionWrites(rpc2.calls),
        finalProgramScene: rpc2.obs.currentProgramScene,
      },
    };
  }

  // =========================================================================
  // 2. InputSettingsChanged on final GetSceneList BEFORE selecting Cut + recovery & deliberate reconfirmation
  // =========================================================================
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await selectTransition('Cut');
    await sleep(150);
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog before Cut InputSettingsChanged');
    await ctrl('/obs/arm-hook?onRpc=GetSceneList&matchCallIndex=1&delayMs=110&injectEvent=input_settings_changed&inputName=CAMARA_INVITADO_AJENA');
    const mark1 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Confirmar transición$');
    const done1 = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: Boolean(ui.bannerOutcome) && (ui.auditCount || 0) > auditBefore, ui };
    }, 8000, 'Cut-before InputSettingsChanged banner');
    const rpc1 = await ctrl('/obs/rpc-since?mark=' + mark1);
    const shot2 = await saveShot('r5b_02_input_settings_before_cut_0_writes.png');

    await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.obsConnected && ui.guardianReady, ui };
    }, 10_000, 'resync READY after Cut-before invalidation');
    await sleep(250);
    await selectTransition('Cut');
    await sleep(150);
    const auditBeforeReconfirm = (await readUi()).auditCount || 0;
    const mark2 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'reconfirm dialog Cut-before');
    await clickButton('^Confirmar transición$');
    const done2 = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED' && (ui.auditCount || 0) > auditBeforeReconfirm, ui };
    }, 8000, 'reconfirm Cut-before CONFIRMED');
    const rpc2 = await ctrl('/obs/rpc-since?mark=' + mark2);

    evidence.case_r5b_02_input_settings_before_cut = {
      firstAttempt: {
        bannerOutcome: done1.ui.bannerOutcome,
        bannerReason: done1.ui.bannerReason,
        auditDelta: (done1.ui.auditCount || 0) - auditBefore,
        writes: extractTransitionWrites(rpc1.calls),
        finalProgramScene: rpc1.obs.currentProgramScene,
        finalTransitionName: rpc1.obs.currentTransitionName,
        screenshot: shot2,
      },
      recoveryReconfirm: {
        bannerOutcome: done2.ui.bannerOutcome,
        bannerReason: done2.ui.bannerReason,
        auditDelta: (done2.ui.auditCount || 0) - auditBeforeReconfirm,
        writes: extractTransitionWrites(rpc2.calls),
        finalProgramScene: rpc2.obs.currentProgramScene,
        finalTransitionName: rpc2.obs.currentTransitionName,
      },
    };
  }

  // =========================================================================
  // 3. InputSettingsChanged on final GetSceneList AFTER selecting Cut (PARTIAL, 0 Trigger, no revert) + recovery
  // =========================================================================
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await selectTransition('Cut');
    await sleep(150);
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog after Cut InputSettingsChanged');
    await ctrl('/obs/arm-hook?onRpc=GetSceneList&matchCallIndex=2&delayMs=110&injectEvent=input_settings_changed&inputName=CAMARA_INVITADO_AJENA');
    const mark1 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Confirmar transición$');
    const done1 = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: Boolean(ui.bannerOutcome) && (ui.auditCount || 0) > auditBefore, ui };
    }, 8000, 'Cut-after InputSettingsChanged PARTIAL banner');
    const rpc1 = await ctrl('/obs/rpc-since?mark=' + mark1);
    const shot3 = await saveShot('r5b_03_input_settings_after_cut_partial.png');

    // Wait for resync to recover READY, then confirm Cut deliberately -> single Trigger only!
    await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.obsConnected && ui.guardianReady, ui };
    }, 10_000, 'resync READY after Cut-after PARTIAL');
    await sleep(250);
    const auditBeforeReconfirm = (await readUi()).auditCount || 0;
    const mark2 = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'reconfirm dialog after PARTIAL');
    await clickButton('^Confirmar transición$');
    const done2 = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED' && (ui.auditCount || 0) > auditBeforeReconfirm, ui };
    }, 8000, 'reconfirm after PARTIAL CONFIRMED');
    const rpc2 = await ctrl('/obs/rpc-since?mark=' + mark2);

    evidence.case_r5b_03_input_settings_after_cut = {
      firstAttempt: {
        bannerOutcome: done1.ui.bannerOutcome,
        bannerReason: done1.ui.bannerReason,
        auditDelta: (done1.ui.auditCount || 0) - auditBefore,
        writes: extractTransitionWrites(rpc1.calls),
        finalProgramScene: rpc1.obs.currentProgramScene,
        finalTransitionName: rpc1.obs.currentTransitionName,
        screenshot: shot3,
      },
      recoveryReconfirm: {
        bannerOutcome: done2.ui.bannerOutcome,
        bannerReason: done2.ui.bannerReason,
        auditDelta: (done2.ui.auditCount || 0) - auditBeforeReconfirm,
        writes: extractTransitionWrites(rpc2.calls),
        finalProgramScene: rpc2.obs.currentProgramScene,
        finalTransitionName: rpc2.obs.currentTransitionName,
      },
    };
  }

  // =========================================================================
  // 4. Legitimate positive controls: Fade and Cut (each completes a single transition)
  // =========================================================================
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog control Fade');
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED' && (ui.auditCount || 0) > auditBefore, ui };
    }, 8000, 'control Fade CONFIRMED');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    evidence.case_r5b_04_control_fade = {
      bannerOutcome: done.ui.bannerOutcome,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractTransitionWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
    };
  }

  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await selectTransition('Cut');
    await sleep(150);
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog control Cut');
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED' && (ui.auditCount || 0) > auditBefore, ui };
    }, 8000, 'control Cut CONFIRMED');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    const shot4 = await saveShot('r5b_04_control_cut_confirmed.png');
    evidence.case_r5b_05_control_cut = {
      bannerOutcome: done.ui.bannerOutcome,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractTransitionWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
      finalTransitionName: rpc.obs.currentTransitionName,
      screenshot: shot4,
    };
  }

  // =========================================================================
  // 5. Emergency Graphics Clear remains available while confirmation dialog is open
  // =========================================================================
  {
    await resetScenario();
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Enviar a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog open before emergency clear');
    await clickButton('Despejar Gráficas|Despeje de Gráficas');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: !ui.dialogOpen && ui.hasEmergencyAllClear, ui };
    }, 8000, 'Emergency Clear ALL_CLEAR');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    const shot5 = await saveShot('r5b_05_emergency_clear_available.png');
    const progItems = rpc.obs.sceneItems.PROGRAMA_LAB || [];
    evidence.case_r5b_06_emergency_clear_available = {
      dialogClosed: !done.ui.dialogOpen,
      hasEmergencyAllClear: done.ui.hasEmergencyAllClear,
      transitionWrites: extractTransitionWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
      lowerThirdEnabled: progItems.find((i) => i.sourceName === 'LOWER_THIRD_STDQ')?.sceneItemEnabled ?? null,
      cameraPreserved: progItems.find((i) => i.sourceName === 'CAMARA_PRINCIPAL_AJENA')?.sceneItemEnabled ?? null,
      micPreserved: progItems.find((i) => i.sourceName === 'MIC_STUDIO_AJENO')?.sceneItemEnabled ?? null,
      screenshot: shot5,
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
  console.error('ELECTRON_DRIVER_R5B_FATAL:', err);
  app.exit(1);
});
