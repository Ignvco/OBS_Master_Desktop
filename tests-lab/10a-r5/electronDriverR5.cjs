/**
 * OBS MASTER V5.0 — Fase 10A-R5 Sandboxed Electron 45.8.1 Driver
 *
 * Exercises the real compiled UI + real BroadcastGuardian + real OBSWebSocketService
 * inside sandboxed Electron 45.8.1 against the loopback OBS v5 simulator:
 *  1. Control Fade: 0 Set, 1 Trigger, CONFIRMED, Program=ENTREVISTA_LAB.
 *  2. Control Cut: Set('Cut') with live CurrentSceneTransitionChanged -> revalidate -> 1 Trigger -> CONFIRMED, Program=ENTREVISTA_LAB.
 *  3. Delayed revalidation + injected CurrentPreviewSceneChanged('ESCENA_EXTERNA') BEFORE Fade (pre-event GetSceneList):
 *     INVALIDATED, 0 writes, Program=PROGRAMA_LAB.
 *  4. Delayed 2nd revalidation + injected CurrentPreviewSceneChanged('ESCENA_EXTERNA') AFTER Set('Cut') (pre-event GetSceneList):
 *     PARTIAL, writes=['SetCurrentSceneTransition:Cut'], 0 Trigger, no blind revert, Program=PROGRAMA_LAB.
 *  5. Delayed revalidation + injected external SceneTransitionStarted BEFORE Fade:
 *     INVALIDATED, 0 writes, Program=PROGRAMA_LAB.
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
        const sel = document.querySelector('select[aria-label="Seleccionar transición de OBS"]') || document.querySelector('select');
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
          auditCount: auditMatch ? Number(auditMatch[1]) : null,
          dialogOpen: Boolean(dlg),
          bannerOutcome: banner ? banner.getAttribute('data-transition-outcome') : null,
          bannerReason: banner ? banner.getAttribute('data-transition-reason') : null,
          bannerText: banner ? (banner.textContent || '').replace(/\\s+/g, ' ').trim() : null,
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
        id: 'ep-lab-10a-r5', number: 103, season: 1, title: 'Episodio Sintético 10A-R5',
        subtitle: 'Laboratorio aislado R5', date: '2026-12-20', description: 'Pruebas 10A-R5',
        hosts: [{ id: 'op', name: 'Operador Lab', role: 'Operador', handle: '@lab' }],
        tags: ['10A-R5'],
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

  async function resetScenario() {
    await ctrl('/obs/reset');
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => ({ ok: (await readUi()).obsConnected }), 15_000, 'OBS connected after reset');
    await sleep(300);
  }

  const extractWrites = (calls) =>
    calls
      .filter((c) => c.requestType === 'SetCurrentSceneTransition' || c.requestType === 'TriggerStudioModeTransition')
      .map((c) => (c.requestType === 'SetCurrentSceneTransition' ? `SetCurrentSceneTransition:${c.requestData.transitionName}` : c.requestType));

  await seedAndConnect();
  const evidence = {};

  // 1. Control positive: Fade (already active -> 0 Set, 1 Trigger, CONFIRMED)
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Transición a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog Fade');
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED' && (ui.auditCount || 0) > auditBefore, ui };
    }, 8000, 'Fade CONFIRMED + audit');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    evidence.case_r5_01_control_fade = {
      bannerOutcome: done.ui.bannerOutcome,
      bannerReason: done.ui.bannerReason,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
      finalTransitionName: rpc.obs.currentTransitionName,
    };
  }

  // 2. Control positive: Cut (different transition -> Set('Cut') + live event + revalidate + Trigger -> CONFIRMED)
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await selectTransition('Cut');
    await sleep(150);
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Transición a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog Cut');
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: ui.bannerOutcome === 'CONFIRMED', ui };
    }, 8000, 'Cut CONFIRMED');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    const shot = await saveShot('r5_01_control_cut_confirmed.png');
    evidence.case_r5_02_control_cut = {
      bannerOutcome: done.ui.bannerOutcome,
      bannerReason: done.ui.bannerReason,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
      finalTransitionName: rpc.obs.currentTransitionName,
      screenshot: shot,
    };
  }

  // 3. Delayed revalidation + injected Preview('ESCENA_EXTERNA') BEFORE Fade -> INVALIDATED, 0 writes, Program unchanged
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await clickButton('^Transición a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog before Fade drift');
    await ctrl('/obs/arm-hook?onRpc=GetSceneList&matchCallIndex=1&delayMs=120&injectEvent=preview_externa');
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: Boolean(ui.bannerOutcome), ui };
    }, 8000, 'Fade drift banner');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    const shot = await saveShot('r5_02_preview_drift_invalidated_0_writes.png');
    evidence.case_r5_03_preview_drift_before_fade = {
      bannerOutcome: done.ui.bannerOutcome,
      bannerReason: done.ui.bannerReason,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
      finalPreviewScene: rpc.obs.currentPreviewScene,
      screenshot: shot,
    };
  }

  // 4. Delayed 2nd revalidation + injected Preview('ESCENA_EXTERNA') AFTER Set('Cut') -> PARTIAL, 1 Set, 0 Trigger, Program unchanged
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await selectTransition('Cut');
    await sleep(150);
    await clickButton('^Transición a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog before trasSet');
    await ctrl('/obs/arm-hook?onRpc=GetSceneList&matchCallIndex=2&delayMs=120&injectEvent=preview_externa');
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: Boolean(ui.bannerOutcome), ui };
    }, 8000, 'trasSet PARTIAL banner');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    const shot = await saveShot('r5_03_tras_set_partial_0_trigger.png');
    evidence.case_r5_04_preview_drift_after_set_cut = {
      bannerOutcome: done.ui.bannerOutcome,
      bannerReason: done.ui.bannerReason,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
      finalPreviewScene: rpc.obs.currentPreviewScene,
      finalTransitionName: rpc.obs.currentTransitionName,
      screenshot: shot,
    };
  }

  // 5. Delayed revalidation + injected external SceneTransitionStarted BEFORE Fade -> INVALIDATED, 0 writes
  {
    await resetScenario();
    const auditBefore = (await readUi()).auditCount || 0;
    await clickButton('^Transición a Program$');
    await waitUntil(async () => ({ ok: (await readUi()).dialogOpen }), 5000, 'dialog before external transition');
    await ctrl('/obs/arm-hook?onRpc=GetSceneList&matchCallIndex=1&delayMs=120&injectEvent=transition_started');
    const mark = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Confirmar transición$');
    const done = await waitUntil(async () => {
      const ui = await readUi();
      return { ok: Boolean(ui.bannerOutcome), ui };
    }, 8000, 'external transition banner');
    const rpc = await ctrl('/obs/rpc-since?mark=' + mark);
    evidence.case_r5_05_external_transition_in_progress = {
      bannerOutcome: done.ui.bannerOutcome,
      bannerReason: done.ui.bannerReason,
      auditDelta: (done.ui.auditCount || 0) - auditBefore,
      writes: extractWrites(rpc.calls),
      finalProgramScene: rpc.obs.currentProgramScene,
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
  console.error('ELECTRON_DRIVER_R5_FATAL:', err);
  app.exit(1);
});
