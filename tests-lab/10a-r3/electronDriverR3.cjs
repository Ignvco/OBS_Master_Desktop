/**
 * OBS MASTER V5.0 — Fase 10A-R3 Sandboxed Electron 45.8.1 UI + 1920x1080 Local Overlay Driver
 *
 * Exercises BOTH emergency clear buttons against:
 * 1. is_local_file=true with residual valid managed overlay URL (must preserve with 0 writes)
 * 2. Malformed GetSceneItemList ({}) on second scene (must report PARTIAL, never ALL_CLEAR)
 * 3. Ambiguous local_file mode (must preserve untouched & report PARTIAL)
 * 4. Mid-clear OBS disconnect + auto-reconnect (must abort remaining writes & replay 0 commands on reconnect)
 * 5. Post-clear republication vs visibility + 1920x1080 real local overlay DOM reactivation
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
    await sleep(200);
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

  const overlayWin = new BrowserWindow({
    show: false,
    width: 1920,
    height: 1080,
    backgroundColor: '#000000',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });

  async function saveShot(targetWin, name) {
    await targetWin.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 90))))',
    );
    const img = await targetWin.webContents.capturePage();
    fs.writeFileSync(path.join(SHOTS_DIR, name), img.toPNG());
    return 'screenshots/' + name;
  }

  async function readOverlayDom() {
    return await overlayWin.webContents.executeJavaScript(`
      (() => {
        const text = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const visibleElements = Array.from(document.querySelectorAll('body *')).filter((el) => {
          const st = window.getComputedStyle(el);
          const rc = el.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && Number(st.opacity) > 0.05 && rc.width > 10 && rc.height > 10;
        });
        return { innerText: text, hasVisibleOverlayContent: text.length > 0 && visibleElements.length > 0 };
      })()
    `);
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

  async function readPageSummary() {
    return await win.webContents.executeJavaScript(`
      (() => {
        const txt = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const auditMatch = txt.match(/Auditoría\\s*\\((\\d+)\\)/);
        const bannerMatch = txt.match(/DESPEJE DE EMERGENCIA — (ALL_CLEAR|PARTIAL|OBS_DISCONNECTED)/i);
        return {
          auditCount: auditMatch ? Number(auditMatch[1]) : null,
          panicBannerStatus: bannerMatch ? bannerMatch[1].toUpperCase() : null,
          hasLocalFileExcludedMention: /GFX_ARCHIVO_RESIDUAL/i.test(txt),
          hasExternalExcludedMention: /GFX_CINTA/i.test(txt),
          obsConnectedText: /OBS CONECTADO/i.test(txt),
          obsDisconnectedText: /OBS DESCONECTADO|OBS_DISCONNECTED/i.test(txt),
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
        id: 'ep-lab-10a-r3', number: 101, season: 1, title: 'Episodio Sintético 10A-R3',
        subtitle: 'Laboratorio aislado R3', date: '2026-12-19', description: 'Pruebas 10A-R3',
        hosts: [{ id: 'op', name: 'Operador Lab', role: 'Operador', handle: '@lab' }],
        tags: ['10A-R3'],
        rundown: [
          { id: 'b1', order: 1, timePlanned: '21:00:00', title: 'Apertura', presenter: 'Operador Lab', durationSeconds: 300, obsSceneTarget: 'PROGRAMA_LAB', graphicComponents: ['lower-third'], notes: '', status: 'pending', introVideoAttached: false },
          { id: 'b2', order: 2, timePlanned: '21:05:00', title: 'Entrevista', presenter: 'Operador Lab', durationSeconds: 300, obsSceneTarget: 'ENTREVISTA_LAB', graphicComponents: ['banner'], notes: '', status: 'pending', introVideoAttached: false }
        ],
        questions: [], phrases: [], scriptures: [], quotes: [], tickerNews: [],
        preparation: { startTime: '21:00', manualChecks: {} }
      }));
      true;
    `);
    await win.loadURL(APP_URL);
    await overlayWin.loadURL(`${APP_URL}/?overlay=lower-third`);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsConnectedText }), 15_000, 'OBS connected');
  }

  async function resetScenario() {
    await ctrl('/obs/allow-connect');
    await ctrl('/obs/reset');
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsConnectedText }), 15_000, 'OBS connected after reset');
    await sleep(300);
  }

  await seedAndConnect();
  const evidence = {};

  // =========================================================================
  // R3-01: BOTH BUTTONS WITH is_local_file=true + RESIDUAL VALID OVERLAY URL
  // =========================================================================
  {
    const bothButtons = {};
    for (const [key, labelPattern, shotName] of [
      ['panicTopButton', '^Pánico: Despejar Gráficas$', 'r3_01a_panico_archivo_local_preservado.png'],
      ['guardianClearButton', '^Despeje de Gráficas$', 'r3_01b_guardian_archivo_local_preservado.png'],
    ]) {
      await resetScenario();
      const beforeUi = await readPageSummary();
      const mark = (await ctrl('/obs/state')).rpcMark;
      const clicked = await clickButton(labelPattern);
      await sleep(900);
      const after = await ctrl('/obs/rpc-since?mark=' + mark);
      const afterUi = await readPageSummary();
      const overlayDom = await readOverlayDom();
      const shot = await saveShot(win, shotName);

      const writes = after.calls.filter((c) => c.requestType === 'SetSceneItemEnabled');
      const prog = after.obs.scenes.PROGRAMA_LAB;
      const grp = after.obs.groups.GRP_GRAFICAS;
      const ent = after.obs.scenes.ENTREVISTA_LAB;

      bothButtons[key] = {
        clicked,
        auditDelta: (afterUi.auditCount ?? 0) - (beforeUi.auditCount ?? 0),
        panicBannerStatus: afterUi.panicBannerStatus,
        hasLocalFileExcludedMention: afterUi.hasLocalFileExcludedMention,
        hasExternalExcludedMention: afterUi.hasExternalExcludedMention,
        writeTargets: writes.map((w) => `${w.requestData.sceneName}:${w.requestData.sceneItemId}:${w.requestData.sceneItemEnabled}`),
        managedHidden: {
          normal_101: prog.find((i) => i.sceneItemId === 101)?.enabled === false,
          group_201: grp.find((i) => i.sceneItemId === 201)?.enabled === false,
          reused_301: ent.find((i) => i.sceneItemId === 301)?.enabled === false,
        },
        preservedUntouched: {
          localFileResidualUrl_111: prog.find((i) => i.sceneItemId === 111)?.enabled === true,
          externalHomonym_103: prog.find((i) => i.sceneItemId === 103)?.enabled === true,
          initiallyHidden_107_zeroWrites: prog.find((i) => i.sceneItemId === 107)?.enabled === false && !writes.some((w) => w.requestData.sceneItemId === 107),
          camera_105: prog.find((i) => i.sceneItemId === 105)?.enabled === true,
          audio_106: prog.find((i) => i.sceneItemId === 106)?.enabled === true,
          background_104: prog.find((i) => i.sceneItemId === 104)?.enabled === true,
          cameraInGroup_202: grp.find((i) => i.sceneItemId === 202)?.enabled === true,
        },
        htmlLowerThirdHidden: after.station?.components?.['lower-third']?.visibleInOBS === false,
        localOverlayHidden: overlayDom.hasVisibleOverlayContent === false,
        screenshot: shot,
      };
    }
    evidence.case_r3_01_both_buttons_local_file_preserved = bothButtons;
  }

  // =========================================================================
  // R3-02: MALFORMED GetSceneItemList ({}) + AMBIGUOUS local_file IN LIVE UI
  // =========================================================================
  {
    // 2A: Malformed GetSceneItemList ({}) on ENTREVISTA_LAB -> PARTIAL, verifiable PROGRAMME_LAB + GRP still cleared
    await resetScenario();
    await ctrl('/obs/malformed-scene-items?sceneName=ENTREVISTA_LAB');
    const beforeMalformed = await readPageSummary();
    const markMal = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Despeje de Gráficas$');
    await sleep(900);
    const afterMal = await ctrl('/obs/rpc-since?mark=' + markMal);
    const uiMal = await readPageSummary();
    const shotMal = await saveShot(win, 'r3_02a_malformed_scene_items_partial.png');
    await ctrl('/obs/malformed-scene-items');

    // 2B: Ambiguous local_file mode (local_file without is_local_file) -> untouched + PARTIAL
    await resetScenario();
    await ctrl('/obs/ambiguous-local-file?active=true');
    const beforeAmb = await readPageSummary();
    const markAmb = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Pánico: Despejar Gráficas$');
    await sleep(900);
    const afterAmb = await ctrl('/obs/rpc-since?mark=' + markAmb);
    const uiAmb = await readPageSummary();
    const shotAmb = await saveShot(win, 'r3_02b_ambiguous_local_file_partial.png');
    await ctrl('/obs/ambiguous-local-file?active=false');

    evidence.case_r3_02_malformed_and_ambiguous_in_ui = {
      malformedSceneItems: {
        panicBannerStatus: uiMal.panicBannerStatus,
        auditDelta: (uiMal.auditCount ?? 0) - (beforeMalformed.auditCount ?? 0),
        verifiable101Hidden: afterMal.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled === false,
        verifiable201Hidden: afterMal.obs.groups.GRP_GRAFICAS.find((i) => i.sceneItemId === 201)?.enabled === false,
        malformed301Untouched: afterMal.obs.scenes.ENTREVISTA_LAB.find((i) => i.sceneItemId === 301)?.enabled === true,
        screenshot: shotMal,
      },
      ambiguousLocalFile: {
        panicBannerStatus: uiAmb.panicBannerStatus,
        auditDelta: (uiAmb.auditCount ?? 0) - (beforeAmb.auditCount ?? 0),
        ambiguous111Untouched: afterAmb.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 111)?.enabled === true,
        zeroWritesTargeting111: !afterAmb.calls.some((c) => c.requestType === 'SetSceneItemEnabled' && c.requestData?.sceneItemId === 111),
        screenshot: shotAmb,
      },
    };
  }

  // =========================================================================
  // R3-03: MID-CLEAR OBS DISCONNECT + AUTO-RECONNECT NO-REPLAY
  // =========================================================================
  {
    await resetScenario();
    await ctrl('/obs/disconnect-after-write?sceneItemId=101');
    const beforeDrop = await readPageSummary();
    const markDrop = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Despeje de Gráficas$');
    await sleep(1000);
    const afterDrop = await ctrl('/obs/rpc-since?mark=' + markDrop);
    const uiDrop = await readPageSummary();
    const shotDrop = await saveShot(win, 'r3_03_mid_clear_disconnect_partial.png');

    // Allow auto-reconnect on the same renderer instance and verify 0 SetSceneItemEnabled replayed!
    const markReconn = (await ctrl('/obs/state')).rpcMark;
    await ctrl('/obs/allow-connect');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsConnectedText }), 15_000, 'OBS auto-reconnect after mid-clear drop');
    await sleep(800);
    const afterReconn = await ctrl('/obs/rpc-since?mark=' + markReconn);

    evidence.case_r3_03_mid_clear_disconnect_no_replay = {
      panicBannerStatus: uiDrop.panicBannerStatus,
      auditDelta: (uiDrop.auditCount ?? 0) - (beforeDrop.auditCount ?? 0),
      writesBeforeDrop: afterDrop.calls.filter((c) => c.requestType === 'SetSceneItemEnabled').map((c) => c.requestData.sceneItemId),
      replayedWritesAfterReconnect: afterReconn.calls.filter((c) => c.requestType === 'SetSceneItemEnabled').length,
      item301StillEnabledAfterReconnect: afterReconn.obs.scenes.ENTREVISTA_LAB.find((i) => i.sceneItemId === 301)?.enabled === true,
      screenshot: shotDrop,
    };
  }

  // =========================================================================
  // R3-04: POST-CLEAR REPUBLICATION vs VISIBILITY + 1920x1080 OVERLAY DOM
  // =========================================================================
  {
    await resetScenario();
    await clickButton('^Despeje de Gráficas$');
    await sleep(800);

    const uniqueTitle = 'TITULO VERIFICADO R3 10A';
    const revBefore = (await ctrl('/obs/state')).station?._persistence?.revision ?? 0;

    await clickButton('^Content Studio$');
    await sleep(700);
    await clickButton('Contenido');
    await sleep(300);
    const editRes = await win.webContents.executeJavaScript(`
      (() => {
        const input = document.getElementById('content-name');
        if (!input) return { edited: false };
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(uniqueTitle)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return { edited: true, value: input.value };
      })()
    `);
    await waitUntil(async () => {
      return await win.webContents.executeJavaScript(`
        (() => {
          const b = Array.from(document.querySelectorAll('button')).find((el) => /Publicar/i.test((el.textContent || '').trim()));
          return { ok: Boolean(b && !b.disabled) };
        })()
      `);
    }, 8_000, 'Publicar enabled');
    await win.webContents.executeJavaScript('window.confirm = () => true; true;');
    await clickButton('Publicar');
    await sleep(1100);

    const afterRepub = await ctrl('/obs/state');
    const overlayAfterRepub = await readOverlayDom();

    await clickButton('^En Vivo$');
    await sleep(600);
    await win.webContents.executeJavaScript(`
      (() => {
        const b = Array.from(document.querySelectorAll('button')).find((el) => /Lower Third/i.test(el.textContent || '') && /GFX_LOWER_THIRD/i.test(el.getAttribute('title') || ''));
        if (b) b.click();
        return Boolean(b);
      })()
    `);
    await sleep(900);
    const afterEnable = await ctrl('/obs/state');
    const overlayAfterEnable = await readOverlayDom();
    const shotOverlay = await saveShot(overlayWin, 'r3_04_overlay_1920x1080_reactivado.png');

    evidence.case_r3_04_republish_and_overlay_dom = {
      expectedTitle: uniqueTitle,
      editRes,
      revBefore,
      revAfterRepub: afterRepub.station?._persistence?.revision ?? 0,
      publishedContentName: afterRepub.station?.components?.['lower-third']?.content?.name,
      afterRepublishStillHidden: {
        htmlVisibleInOBS: afterRepub.station?.components?.['lower-third']?.visibleInOBS,
        obsItem101Enabled: afterRepub.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled,
        overlayHasVisibleContent: overlayAfterRepub.hasVisibleOverlayContent,
      },
      afterReEnableInEnVivo: {
        htmlVisibleInOBS: afterEnable.station?.components?.['lower-third']?.visibleInOBS,
        obsItem101Enabled: afterEnable.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled,
        overlayRendersUpdatedTitle: overlayAfterEnable.innerText.includes(uniqueTitle) && overlayAfterEnable.hasVisibleOverlayContent,
      },
      obsRealVideoVerified: false,
      screenshot: shotOverlay,
    };
  }

  await ctrl('/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(evidence),
  });

  overlayWin.destroy();
  win.destroy();
  app.exit(0);
}).catch((err) => {
  console.error('ELECTRON_DRIVER_R3_FATAL:', err);
  app.exit(1);
});
