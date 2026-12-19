/**
 * OBS MASTER V5.0 — Fase 10A-R2 Sandboxed Electron 45.8.1 UI + Real Local Overlay Driver
 *
 * Drives the compiled OBS MASTER UI (mainWin) AND a real local overlay BrowserWindow
 * (overlayWin at http://127.0.0.1:<enginePort>/?overlay=lower-third) against the loopback
 * mock OBS WebSocket v5 server. Blocks ALL non-loopback network requests.
 * Never uses guardianScenario. Never clicks StartStream.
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
  // Strict loopback-only network isolation
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    try {
      const u = new URL(details.url);
      if (u.protocol === 'devtools:' || u.protocol === 'data:' || u.protocol === 'blob:') {
        return callback({});
      }
      if (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1') {
        return callback({});
      }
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
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  const overlayWin = new BrowserWindow({
    show: false,
    width: 1920,
    height: 1080,
    backgroundColor: '#000000',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  async function saveShot(targetWin, name) {
    await targetWin.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 90))))',
    );
    const img = await targetWin.webContents.capturePage();
    const file = path.join(SHOTS_DIR, name);
    fs.writeFileSync(file, img.toPNG());
    return 'screenshots/' + name;
  }

  async function readOverlayDom() {
    return await overlayWin.webContents.executeJavaScript(`
      (() => {
        const text = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const visibleElements = Array.from(document.querySelectorAll('body *')).filter((el) => {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.05 && rect.width > 10 && rect.height > 10;
        });
        return {
          url: window.location.href,
          innerText: text,
          hasVisibleOverlayContent: text.length > 0 && visibleElements.length > 0,
          visibleElementCount: visibleElements.length,
        };
      })()
    `);
  }

  async function clickButton(pattern, opts = {}) {
    return await win.webContents.executeJavaScript(`
      (() => {
        const re = new RegExp(${JSON.stringify(pattern)}, 'i');
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find((b) => {
          const text = (b.textContent || '').replace(/\\s+/g, ' ').trim();
          const title = (b.getAttribute('title') || '').trim();
          const aria = (b.getAttribute('aria-label') || '').trim();
          return re.test(text) || re.test(title) || re.test(aria);
        });
        if (!btn) return { found: false, disabled: true, clicked: false, label: null };
        const label = (btn.textContent || btn.getAttribute('aria-label') || btn.getAttribute('title') || '').replace(/\\s+/g, ' ').trim();
        if (btn.disabled && !${Boolean(opts.allowDisabled)}) {
          return { found: true, disabled: true, clicked: false, label };
        }
        btn.click();
        return { found: true, disabled: Boolean(btn.disabled), clicked: !btn.disabled, label };
      })()
    `);
  }

  async function readPageSummary() {
    return await win.webContents.executeJavaScript(`
      (() => {
        const txt = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const btns = Array.from(document.querySelectorAll('button'));
        const findBtn = (re) => {
          const b = btns.find((el) => {
            const label = (el.textContent || '').replace(/\\s+/g, ' ').trim();
            const aria = (el.getAttribute('aria-label') || '').trim();
            return re.test(label) || re.test(aria);
          });
          if (!b) return { exists: false, disabled: true, text: '' };
          return {
            exists: true,
            disabled: Boolean(b.disabled),
            text: (b.textContent || b.getAttribute('aria-label') || b.getAttribute('title') || '').replace(/\\s+/g, ' ').trim(),
          };
        };
        const profileMatch = txt.match(/PERFIL:\\s*(DIRECT_OBS_YOUTUBE|EXTERNAL_PLATFORM_WORKFLOW)/);
        const vcamMatch = txt.match(/V-CAM REQUERIDA:\\s*(SÍ|NO)/);
        const auditMatch = txt.match(/Auditoría\\s*\\((\\d+)\\)/);
        const panicBannerMatch = txt.match(/DESPEJE DE EMERGENCIA — (ALL_CLEAR|PARTIAL|OBS_DISCONNECTED)/i);
        const preflightBtn = findBtn(/^PREFLIGHT:/i);
        const panicTopBtn = findBtn(/^Pánico: Despejar Gráficas$/i);
        const guardianClearBtn = findBtn(/^Despeje de Gráficas$/i);
        const studioBtn = findBtn(/^Modo Estudio (ON|OFF)$/i);
        const protectedBtn = findBtn(/modo protegido/i);
        const transitionPreviewBtn = findBtn(/^Transición a Program$/i);
        const transitionExecBtn = findBtn(/^Ejecutar (Fade|Cut|transición)$/i);
        const startStreamBtn = findBtn(/^Iniciar Transmisión$/i);
        return {
          bodyTextSnippet: txt.slice(0, 4000),
          profileMode: profileMatch ? profileMatch[1] : null,
          vcamRequiredLabel: vcamMatch ? vcamMatch[1] : null,
          auditCount: auditMatch ? Number(auditMatch[1]) : null,
          panicBannerStatus: panicBannerMatch ? panicBannerMatch[1].toUpperCase() : null,
          hasStructuredPanicReport: Boolean(panicBannerMatch),
          preflightText: preflightBtn.text,
          panicTopBtn,
          guardianClearBtn,
          studioBtn,
          protectedBtn,
          transitionPreviewBtn,
          transitionExecBtn,
          startStreamBtn,
          obsConnectedText: /OBS conectado|OFF_AIR_CONFIRMED/i.test(txt),
          obsDisconnectedText: /OBS_DISCONNECTED|Desconectado/i.test(txt),
        };
      })()
    `);
  }

  async function seedLoopbackConfigAndEpisode() {
    await win.loadURL(APP_URL);
    await win.webContents.executeJavaScript(`
      localStorage.setItem('stdq_obs_connection_config', JSON.stringify({
        host: '127.0.0.1',
        port: ${OBS_PORT},
        autoConnect: true,
        useSsl: false,
        password: ''
      }));
      const synthEpisode = {
        id: 'ep-lab-10a-r2',
        number: 100,
        season: 1,
        title: 'Episodio Sintético 10A-R2',
        subtitle: 'Laboratorio aislado R2',
        date: '2026-12-19',
        description: 'Episodio sintético exclusivamente para verificación independiente 10A-R2.',
        hosts: [
          { id: 'op-lab', name: 'Operador Lab', role: 'Operador de Laboratorio', handle: '@lab.sintetico' }
        ],
        tags: ['Laboratorio', '10A-R2'],
        rundown: [
          {
            id: 'blk-1',
            order: 1,
            timePlanned: '21:00:00',
            title: 'Apertura sintética R2',
            presenter: 'Operador Lab',
            durationSeconds: 300,
            obsSceneTarget: 'PROGRAMA_LAB',
            graphicComponents: ['lower-third'],
            notes: 'Bloque sintético 1',
            status: 'pending',
            introVideoAttached: false
          },
          {
            id: 'blk-2',
            order: 2,
            timePlanned: '21:05:00',
            title: 'Entrevista sintética R2',
            presenter: 'Operador Lab',
            durationSeconds: 600,
            obsSceneTarget: 'ENTREVISTA_LAB',
            graphicComponents: ['banner'],
            notes: 'Bloque sintético 2',
            status: 'pending',
            introVideoAttached: false
          }
        ],
        questions: ['¿Pregunta de prueba sintética?'],
        phrases: ['Frase de prueba sintética'],
        scriptures: [],
        quotes: [],
        tickerNews: ['Titular sintético de laboratorio'],
        preparation: { startTime: '21:00', manualChecks: {} }
      };
      localStorage.setItem('stdq_obs_master_episode_v3', JSON.stringify(synthEpisode));
      true;
    `);
    await win.loadURL(APP_URL);
    await overlayWin.loadURL(`${APP_URL}/?overlay=lower-third`);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'navigate to En Vivo');
    await waitUntil(async () => {
      const s = await readPageSummary();
      return { ok: s.obsConnectedText && !s.guardianClearBtn.disabled, s };
    }, 15_000, 'OBS connected & Guardian READY');
  }

  async function resetScenario(opts = {}) {
    await ctrl('/obs/allow-connect');
    const qs = new URLSearchParams({
      studioMode: String(Boolean(opts.studioMode)),
      virtualCam: String(Boolean(opts.virtualCam)),
      audioMuted: String(Boolean(opts.audioMuted)),
    });
    const resetRes = await ctrl('/obs/reset?' + qs.toString());
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo after reset');
    await waitUntil(async () => {
      const s = await readPageSummary();
      return { ok: s.obsConnectedText && !s.guardianClearBtn.disabled, s };
    }, 15_000, 'OBS connected after reset');
    await sleep(300);
    const st = await ctrl('/obs/state');
    return { rpcMark: st.rpcMark, beforeObs: resetRes.obs, beforeStation: st.station };
  }

  await seedLoopbackConfigAndEpisode();

  const evidence = {};

  // =========================================================================
  // R2-01 — DEEP EMERGENCY CLEAR MATRIX (EXCLUDED + INITIALLY HIDDEN + AUDIT)
  // =========================================================================
  {
    const init = await resetScenario({ audioMuted: true });
    const uiBefore = await readPageSummary();
    await sleep(300);
    const overlayBefore = await readOverlayDom();

    const mark = (await ctrl('/obs/state')).rpcMark;
    const clickRes = await clickButton('^Despeje de Gráficas$');
    await sleep(900);
    const after = await ctrl('/obs/rpc-since?mark=' + mark);
    const uiAfter = await readPageSummary();
    const overlayAfter = await readOverlayDom();
    const shot = await saveShot(win, 'r2_01_despeje_matriz_completa.png');

    const setItemCalls = after.calls.filter((c) => c.requestType === 'SetSceneItemEnabled');
    const progItems = after.obs.scenes.PROGRAMA_LAB;
    const grpItems = after.obs.groups.GRP_GRAFICAS;
    const entItems = after.obs.scenes.ENTREVISTA_LAB;

    evidence.case_r2_01_despeje_matriz = {
      audioWarningActiveDuringClear: true,
      buttonClicked: clickRes,
      auditBefore: uiBefore.auditCount,
      auditAfter: uiAfter.auditCount,
      auditDelta: (uiAfter.auditCount ?? 0) - (uiBefore.auditCount ?? 0),
      panicBannerStatus: uiAfter.panicBannerStatus,
      hasStructuredPanicReport: uiAfter.hasStructuredPanicReport,
      setSceneItemEnabledCalls: setItemCalls,
      setSceneItemEnabledCount: setItemCalls.length,
      managedItemsHidden: {
        normal_101: progItems.find((i) => i.sceneItemId === 101)?.enabled === false,
        group_201: grpItems.find((i) => i.sceneItemId === 201)?.enabled === false,
        reused_301: entItems.find((i) => i.sceneItemId === 301)?.enabled === false,
      },
      initiallyHidden_107_preservedNoRpc: {
        stillDisabled: progItems.find((i) => i.sceneItemId === 107)?.enabled === false,
        rpcCallsTargeting107: setItemCalls.filter((c) => c.requestData?.sceneItemId === 107).length,
      },
      excludedAndUntouched: {
        externalMatchingAlias_103: progItems.find((i) => i.sceneItemId === 103)?.enabled === true,
        unrelatedLocalPath_108: progItems.find((i) => i.sceneItemId === 108)?.enabled === true,
        fileUrl_109: progItems.find((i) => i.sceneItemId === 109)?.enabled === true,
        unknownOverlayParam_110: progItems.find((i) => i.sceneItemId === 110)?.enabled === true,
        background_104: progItems.find((i) => i.sceneItemId === 104)?.enabled === true,
        camera_105: progItems.find((i) => i.sceneItemId === 105)?.enabled === true,
        audio_106: progItems.find((i) => i.sceneItemId === 106)?.enabled === true,
        cameraInGroup_202: grpItems.find((i) => i.sceneItemId === 202)?.enabled === true,
      },
      htmlStateAfterClear: {
        lowerThirdVisibleInOBS: after.station?.components?.['lower-third']?.visibleInOBS,
        bannerVisibleInOBS: after.station?.components?.['banner']?.visibleInOBS,
        tickerVisibleInOBS: after.station?.components?.['ticker']?.visibleInOBS,
      },
      localOverlayDomBeforeClear: overlayBefore,
      localOverlayDomAfterClear: overlayAfter,
      screenshot: shot,
    };
  }

  // =========================================================================
  // R2-02 — DEEP REPUBLICATION vs VISIBILITY + REAL LOCAL OVERLAY DOM
  // =========================================================================
  {
    const uniqueTitle = 'TITULO VERIFICADO R2 10A';
    const stationBefore = (await ctrl('/obs/state')).station;
    const revBefore = stationBefore?._persistence?.revision ?? null;

    await clickButton('^Content Studio$');
    await sleep(800);
    // Open Contenido tab in inspector and update #content-name for lower-third
    await clickButton('Contenido');
    await sleep(350);
    const editRes = await win.webContents.executeJavaScript(`
      (() => {
        const input = document.getElementById('content-name');
        if (!input) return { edited: false, reason: 'input #content-name not found' };
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(uniqueTitle)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return { edited: true, value: input.value };
      })()
    `);
    // Wait for debounced draft save to settle so Publicar button is enabled
    await waitUntil(async () => {
      const st = await win.webContents.executeJavaScript(`
        (() => {
          const b = Array.from(document.querySelectorAll('button')).find((el) => /Publicar/i.test((el.textContent || '').trim()));
          return { ok: Boolean(b && !b.disabled), found: Boolean(b), disabled: b ? Boolean(b.disabled) : true };
        })()
      `);
      return st;
    }, 8_000, 'Publicar button enabled after draft edit');

    // Confirm publication dialog and click Publicar
    await win.webContents.executeJavaScript(`
      window.__r2Confirms = [];
      window.confirm = (m) => { window.__r2Confirms.push(String(m)); return true; };
      true;
    `);
    const publishClick = await clickButton('Publicar');
    await sleep(1200);
    const confirmMsgs = await win.webContents.executeJavaScript('window.__r2Confirms || []');

    const afterRepub = await ctrl('/obs/state');
    const revAfterRepub = afterRepub.station?._persistence?.revision ?? null;
    const publishedLowerThird = afterRepub.station?.components?.['lower-third'];
    const obsItem101AfterRepub = afterRepub.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled;
    const overlayAfterRepub = await readOverlayDom();
    const shotRepubHidden = await saveShot(win, 'r2_02a_republicado_oculto.png');

    // Now re-enable via intended En Vivo control -> verify OBS item 101 re-enabled AND real local overlay renders updated title!
    await clickButton('^En Vivo$');
    await sleep(600);
    const markEnable = (await ctrl('/obs/state')).rpcMark;
    const toggleRes = await win.webContents.executeJavaScript(`
      (() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const ltBtn = btns.find((b) => /Lower Third/i.test(b.textContent || '') && /GFX_LOWER_THIRD/i.test(b.getAttribute('title') || ''));
        if (!ltBtn) return { found: false, clicked: false };
        ltBtn.click();
        return { found: true, clicked: true, title: ltBtn.getAttribute('title') };
      })()
    `);
    await sleep(900);
    const afterEnable = await ctrl('/obs/rpc-since?mark=' + markEnable);
    const obsItem101AfterEnable = afterEnable.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled;
    const htmlVisibleAfterEnable = afterEnable.station?.components?.['lower-third']?.visibleInOBS;
    const overlayAfterEnable = await readOverlayDom();
    const shotOverlayLive = await saveShot(overlayWin, 'r2_02b_overlay_local_reactivado.png');

    evidence.case_r2_02_republicacion_y_overlay = {
      expectedUpdatedTitle: uniqueTitle,
      editRes,
      publishClick,
      confirmMsgs,
      revBefore,
      revAfterRepub,
      publishedGraphicIdentity: {
        id: publishedLowerThird?.id,
        type: publishedLowerThird?.type,
        publishedContentName: publishedLowerThird?.content?.name,
      },
      afterRepublishBeforeEnable: {
        htmlVisibleInOBS: publishedLowerThird?.visibleInOBS,
        obsItem101Enabled: obsItem101AfterRepub,
        localOverlayShowsText: overlayAfterRepub.innerText.includes(uniqueTitle),
        localOverlayHasVisibleContent: overlayAfterRepub.hasVisibleOverlayContent,
      },
      reEnableViaEnVivo: {
        toggleRes,
        rpcSetEnabledTrueSent: afterEnable.calls.some(
          (c) => c.requestType === 'SetSceneItemEnabled' && c.requestData?.sceneItemId === 101 && c.requestData?.sceneItemEnabled === true,
        ),
        obsItem101Enabled: obsItem101AfterEnable,
        htmlVisibleInOBS: htmlVisibleAfterEnable,
        localOverlayDom: overlayAfterEnable,
        localOverlayRendersUpdatedTitle: overlayAfterEnable.innerText.includes(uniqueTitle) && overlayAfterEnable.hasVisibleOverlayContent,
      },
      obsRealVideoVerified: false,
      screenshots: {
        republishedStillHidden: shotRepubHidden,
        localOverlayReactivated: shotOverlayLive,
      },
    };
  }

  // =========================================================================
  // R2-03 — FAULT INJECTION: GetInputSettings & GetGroupSceneItemList ERRORS
  // =========================================================================
  {
    // 3A: GetInputSettings failure on GFX_LOWER_THIRD -> must stay untouched (101 & 301 = true), PARTIAL, 1 audit
    await resetScenario();
    await ctrl('/obs/fail-input-settings?sourceName=GFX_LOWER_THIRD');
    const uiBeforeA = await readPageSummary();
    const markA = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Despeje de Gráficas$');
    await sleep(900);
    const afterA = await ctrl('/obs/rpc-since?mark=' + markA);
    const uiAfterA = await readPageSummary();
    const shotA = await saveShot(win, 'r2_03_despeje_incertidumbre_partial.png');
    await ctrl('/obs/fail-input-settings');

    // 3B: GetGroupSceneItemList failure on GRP_GRAFICAS -> PARTIAL, 1 audit
    await resetScenario();
    await ctrl('/obs/fail-group?groupName=GRP_GRAFICAS');
    const uiBeforeB = await readPageSummary();
    const markB = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^Pánico: Despejar Gráficas$');
    await sleep(900);
    const afterB = await ctrl('/obs/rpc-since?mark=' + markB);
    const uiAfterB = await readPageSummary();
    await ctrl('/obs/fail-group');

    evidence.case_r2_03_fallos_lectura_y_grupo = {
      inputSettingsFailure: {
        auditDelta: (uiAfterA.auditCount ?? 0) - (uiBeforeA.auditCount ?? 0),
        panicBannerStatus: uiAfterA.panicBannerStatus,
        item101Untouched: afterA.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled === true,
        item301Untouched: afterA.obs.scenes.ENTREVISTA_LAB.find((i) => i.sceneItemId === 301)?.enabled === true,
        verifiableGroupItem201Hidden: afterA.obs.groups.GRP_GRAFICAS.find((i) => i.sceneItemId === 201)?.enabled === false,
        setItemCallsTargeting101Or301: afterA.calls.filter(
          (c) => c.requestType === 'SetSceneItemEnabled' && (c.requestData?.sceneItemId === 101 || c.requestData?.sceneItemId === 301),
        ).length,
        screenshot: shotA,
      },
      groupListFailure: {
        auditDelta: (uiAfterB.auditCount ?? 0) - (uiBeforeB.auditCount ?? 0),
        panicBannerStatus: uiAfterB.panicBannerStatus,
        groupItem201Untouched: afterB.obs.groups.GRP_GRAFICAS.find((i) => i.sceneItemId === 201)?.enabled === true,
        normalItem101Hidden: afterB.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled === false,
      },
    };
  }

  // =========================================================================
  // R2-04 — DOUBLE-CLICK MUTEX + OFFLINE CLEAR + RECONNECT NO-REPLAY
  // =========================================================================
  {
    await resetScenario();
    const uiBeforeDbl = await readPageSummary();
    const markDbl = (await ctrl('/obs/state')).rpcMark;
    // Rapid synchronous double-click on Pánico: Despejar Gráficas
    await win.webContents.executeJavaScript(`
      (() => {
        const b = Array.from(document.querySelectorAll('button')).find((el) => /^Pánico: Despejar Gráficas$/i.test((el.textContent || '').trim()));
        if (!b) return false;
        b.click();
        b.click();
        return true;
      })()
    `);
    await sleep(900);
    const afterDbl = await ctrl('/obs/rpc-since?mark=' + markDbl);
    const uiAfterDbl = await readPageSummary();

    // Offline clear + reconnect no-replay
    await resetScenario();
    await ctrl('/obs/disconnect');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsDisconnectedText }), 8_000, 'OBS disconnected');
    const uiBeforeOff = await readPageSummary();
    const markOff = (await ctrl('/obs/state')).rpcMark;
    const panicOfflineClick = await clickButton('^Pánico: Despejar Gráficas$');
    await sleep(700);
    const afterOff = await ctrl('/obs/rpc-since?mark=' + markOff);
    const uiAfterOff = await readPageSummary();
    const shotOff = await saveShot(win, 'r2_04_offline_sin_replay.png');

    // Now allow reconnect and wait for automatic WebSocket reconnect (same renderer instance, no reload!) — verify 0 SetSceneItemEnabled replayed!
    const markReconn = (await ctrl('/obs/state')).rpcMark;
    await ctrl('/obs/allow-connect');
    await waitUntil(async () => {
      const s = await readPageSummary();
      return { ok: s.obsConnectedText, s };
    }, 15_000, 'OBS automatic reconnect after offline clear');
    await sleep(800);
    const afterReconn = await ctrl('/obs/rpc-since?mark=' + markReconn);
    const replayedSetItemCalls = afterReconn.calls.filter((c) => c.requestType === 'SetSceneItemEnabled');

    evidence.case_r2_04_doble_clic_y_offline_sin_replay = {
      doubleClick: {
        setSceneItemEnabledCount: afterDbl.calls.filter((c) => c.requestType === 'SetSceneItemEnabled').length,
        auditDelta: (uiAfterDbl.auditCount ?? 0) - (uiBeforeDbl.auditCount ?? 0),
        panicBannerStatus: uiAfterDbl.panicBannerStatus,
      },
      offlineClear: {
        panicButtonEnabledOffline: !uiBeforeOff.panicTopBtn.disabled,
        panicOfflineClick,
        rpcCallsWhileOffline: afterOff.calls.length,
        htmlLowerThirdHidden: afterOff.station?.components?.['lower-third']?.visibleInOBS === false,
        panicBannerStatus: uiAfterOff.panicBannerStatus,
        auditDelta: (uiAfterOff.auditCount ?? 0) - (uiBeforeOff.auditCount ?? 0),
        screenshot: shotOff,
      },
      reconnectNoReplay: {
        replayedSetSceneItemEnabledCount: replayedSetItemCalls.length,
        obsItem101StillEnabledAfterReconnect: afterReconn.obs.scenes.PROGRAMA_LAB.find((i) => i.sceneItemId === 101)?.enabled === true,
      },
    };
  }

  // =========================================================================
  // R2-05 — OUTPUT PROFILE STRESS + NO DISK / NO OBS MUTATION + UNRELATED CONTROLS
  // =========================================================================
  {
    await resetScenario({ virtualCam: false });
    const markProf = (await ctrl('/obs/state')).rpcMark;

    // Rapid toggle stress
    await clickButton('^Flujo Externo$');
    await clickButton('^Directo OBS');
    await clickButton('^Flujo Externo$');
    await sleep(250);

    // Check localStorage does NOT persist profile
    const storageCheck = await win.webContents.executeJavaScript(`
      (() => {
        const dump = {};
        for (let i = 0; i < localStorage.length; i += 1) {
          const k = localStorage.key(i);
          dump[k] = localStorage.getItem(k);
        }
        const serialized = JSON.stringify(dump);
        return {
          keys: Object.keys(dump),
          containsExternalWorkflow: /EXTERNAL_PLATFORM_WORKFLOW|productionProfile/i.test(serialized),
        };
      })()
    `);

    const routesCheck = [];
    for (const vcamActive of [false, true]) {
      await ctrl(`/obs/vcam?active=${vcamActive}`);
      await sleep(300);
      for (const space of ['Biblioteca', 'Inicio', 'Preparación']) {
        await clickButton('^' + space + '$');
        await sleep(350);
        await clickButton('^En Vivo$');
        await sleep(350);
        const s = await readPageSummary();
        routesCheck.push({
          expectedProfile: 'EXTERNAL_PLATFORM_WORKFLOW',
          vcamActive,
          returnedFrom: space,
          observedProfile: s.profileMode,
          vcamRequiredLabel: s.vcamRequiredLabel,
          preflightText: s.preflightText,
          startStreamDisabled: s.startStreamBtn.disabled,
        });
      }
    }
    const shotProf = await saveShot(win, 'r2_05_perfil_rutas_retorno.png');

    // Verify unrelated controls remain intact (Studio Mode toggle + Scene switcher)
    const studioBefore = (await ctrl('/obs/state')).obs.studioMode;
    await clickButton('^Modo Estudio (ON|OFF)$');
    await sleep(450);
    const studioAfter = (await ctrl('/obs/state')).obs.studioMode;
    await clickButton('^Modo Estudio (ON|OFF)$');
    await sleep(350);

    const profRpc = (await ctrl('/obs/rpc-since?mark=' + markProf)).calls;
    const obsProfileOrOutputMutations = profRpc.filter((c) =>
      ['SetCurrentProfile', 'StartVirtualCam', 'StopVirtualCam', 'StartStream', 'StopStream'].includes(c.requestType),
    );

    // Restore Direct profile
    await clickButton('^Directo OBS');
    await sleep(200);

    evidence.case_r2_05_perfil_stress_y_controles = {
      storagePersistedProfile: storageCheck.containsExternalWorkflow,
      storageKeys: storageCheck.keys,
      routesCheck,
      obsProfileOrOutputMutationsCount: obsProfileOrOutputMutations.length,
      unrelatedControlsIntact: {
        studioModeToggleWorked: studioBefore !== studioAfter,
      },
      screenshot: shotProf,
    };
  }

  // =========================================================================
  // R2-06 — PREPARACIÓN POSITIVE & NEGATIVE MATRIX (ZERO AUTO-CHECK / NO INHERITANCE)
  // =========================================================================
  {
    await resetScenario({ virtualCam: false });
    await clickButton('^Directo OBS');
    await sleep(200);
    await clickButton('^Preparación$');
    await sleep(450);
    await clickButton('^Pre-vuelo$');
    await sleep(350);

    const readPrep = async () => await win.webContents.executeJavaScript(`
      (() => {
        const txt = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
        const manual = Array.from(document.querySelectorAll('label')).map((lbl) => {
          const cb = lbl.querySelector('input[type="checkbox"]');
          if (!cb) return null;
          return { text: (lbl.textContent || '').replace(/\\s+/g, ' ').trim(), checked: Boolean(cb.checked) };
        }).filter(Boolean);
        return {
          badgeReady: /Preproducción verificada/i.test(txt),
          badgePending: /Verificaciones pendientes/i.test(txt),
          showsVirtualCamCheck: /Cámara virtual activa/i.test(txt),
          mentionsStreamYardAnywhere: /StreamYard/i.test(txt),
          manualChecks: manual,
        };
      })()
    `);

    const toggleCheck = async (regexSrc, targetChecked) => await win.webContents.executeJavaScript(`
      (() => {
        const re = new RegExp(${JSON.stringify(regexSrc)}, 'i');
        for (const lbl of document.querySelectorAll('label')) {
          const cb = lbl.querySelector('input[type="checkbox"]');
          if (cb && re.test(lbl.textContent || '') && Boolean(cb.checked) !== ${Boolean(targetChecked)}) {
            cb.click();
            return true;
          }
        }
        return false;
      })()
    `);

    // Ensure clean unchecked start
    await toggleCheck('Imagen real de cámara revisada', false);
    await toggleCheck('Audio de la Mac comprobado', false);
    await sleep(250);
    const directNegativeUnchecked = await readPrep();

    await toggleCheck('Imagen real de cámara revisada', true);
    await toggleCheck('Audio de la Mac comprobado', true);
    await sleep(300);
    const directPositiveComplete = await readPrep();

    // Switch to External -> verify streamyard appears UNCHECKED (no cross-inheritance) & V-CAM check appears
    await clickButton('^En Vivo$');
    await sleep(300);
    await clickButton('^Flujo Externo$');
    await sleep(250);
    await clickButton('^Preparación$');
    await sleep(400);
    await clickButton('^Pre-vuelo$');
    await sleep(300);
    const externalNegativeVcamOff = await readPrep();

    // Turn V-CAM ON -> still pending because streamyard manual check is UNCHECKED
    await ctrl('/obs/vcam?active=true');
    await sleep(400);
    const externalNegativeVcamOnNoStreamyard = await readPrep();

    // Check StreamYard manually -> now green!
    await toggleCheck('StreamYard preparado', true);
    await sleep(300);
    const externalPositiveComplete = await readPrep();
    const shotPrep = await saveShot(win, 'r2_06_preparacion_matriz_perfiles.png');

    evidence.case_r2_06_preparacion_matriz = {
      directNegativeUnchecked,
      directPositiveComplete,
      externalNegativeVcamOff,
      externalNegativeVcamOnNoStreamyard,
      externalPositiveComplete,
      screenshot: shotPrep,
    };
  }

  // =========================================================================
  // R2-07 — MODO PROTEGIDO CHARACTERIZATION (POLICY UNCHANGED, PREVIEW & NO-REPLAY)
  // =========================================================================
  {
    await resetScenario({ studioMode: true });
    // Ensure Modo Protegido is ON
    const sInit = await readPageSummary();
    if (!/Desactivar modo protegido/i.test(sInit.protectedBtn.text)) {
      await clickButton('modo protegido');
      await sleep(250);
    }

    // 7A: Click Preview scene -> MUST NEVER modify Program
    const markPrev = (await ctrl('/obs/state')).rpcMark;
    await clickButton('^ENTREVISTA_LAB$');
    await sleep(450);
    const afterPrev = await ctrl('/obs/rpc-since?mark=' + markPrev);

    // 7B: Disconnect OBS & allow automatic reconnect (same renderer instance!) -> MUST NEVER fire a pending TriggerStudioModeTransition
    await ctrl('/obs/disconnect');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsDisconnectedText }), 8_000, 'OBS disconnect for protected check');
    const markReconnProt = (await ctrl('/obs/state')).rpcMark;
    await ctrl('/obs/allow-connect');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsConnectedText }), 15_000, 'OBS auto-reconnect for protected check');
    await sleep(600);
    const afterReconnProt = await ctrl('/obs/rpc-since?mark=' + markReconnProt);
    const shotProt = await saveShot(win, 'r2_07_modo_protegido_caracterizacion.png');

    evidence.case_r2_07_modo_protegido_caracterizacion = {
      policyPreservedUnchangedForOperatorDecision: true,
      previewNeverModifiesProgram: {
        programBefore: 'PROGRAMA_LAB',
        programAfter: afterPrev.obs.currentProgramScene,
        programMutationCalls: afterPrev.calls.filter((c) =>
          c.requestType === 'SetCurrentProgramScene' || c.requestType === 'TriggerStudioModeTransition',
        ).length,
      },
      reconnectNeverFiresPendingTransition: {
        transitionCallsOnReconnect: afterReconnProt.calls.filter((c) =>
          c.requestType === 'TriggerStudioModeTransition' || c.requestType === 'SetCurrentProgramScene',
        ).length,
      },
      screenshot: shotProt,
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
  console.error('ELECTRON_DRIVER_R2_FATAL:', err);
  app.exit(1);
});
