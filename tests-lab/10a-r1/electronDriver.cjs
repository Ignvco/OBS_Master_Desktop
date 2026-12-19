/**
 * OBS MASTER V5.0 — Fase 10A-R1 Sandboxed Electron 45.8.1 UI Driver
 *
 * Drives the unmodified RC.6 UI served from loopback (127.0.0.1) against a loopback
 * simulated OBS WebSocket v5 server. Blocks ALL non-loopback network requests.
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
  // Strict network isolation: block ANY outbound request outside 127.0.0.1 / localhost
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

  async function saveShot(name) {
    // Wait two animation frames so offscreen BrowserWindow finishes painting before capturePage
    await win.webContents.executeJavaScript(
      'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 80))))',
    );
    const img = await win.webContents.capturePage();
    const file = path.join(SHOTS_DIR, name);
    fs.writeFileSync(file, img.toPNG());
    return 'screenshots/' + name;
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
        const toasts = Array.from(document.querySelectorAll('[role="alert"], [role="status"], .fixed [class*="rounded"]'))
          .map((el) => (el.textContent || '').replace(/\\s+/g, ' ').trim())
          .filter((t) => t.length > 0 && t.length < 300);
        const uniqueToasts = [...new Set(toasts)];
        const profileMatch = txt.match(/PERFIL:\\s*(DIRECT_OBS_YOUTUBE|EXTERNAL_PLATFORM_WORKFLOW)/);
        const vcamMatch = txt.match(/V-CAM REQUERIDA:\\s*(SÍ|NO)/);
        const auditMatch = txt.match(/Auditoría\\s*\\((\\d+)\\)/);
        const preflightBtn = findBtn(/^PREFLIGHT:/i);
        const panicTopBtn = findBtn(/^Pánico: Despejar Gráficas$/i);
        const guardianClearBtn = findBtn(/^Despeje de Gráficas$/i);
        const studioBtn = findBtn(/^Modo Estudio (ON|OFF)$/i);
        const protectedBtn = findBtn(/modo protegido/i);
        const transitionPreviewBtn = findBtn(/^Transición a Program$/i);
        const transitionExecBtn = findBtn(/^Ejecutar (Fade|Cut|transición)$/i);
        const startStreamBtn = findBtn(/^Iniciar Transmisión$/i);
        const hasStructuredPanicReport = /DESPEJE DE EMERGENCIA — (ALL_CLEAR|PARTIAL|OBS_DISCONNECTED)/i.test(txt);
        return {
          profileMode: profileMatch ? profileMatch[1] : null,
          vcamRequiredLabel: vcamMatch ? vcamMatch[1] : null,
          auditCount: auditMatch ? Number(auditMatch[1]) : null,
          preflightText: preflightBtn.text,
          panicTopBtn,
          guardianClearBtn,
          studioBtn,
          protectedBtn,
          transitionPreviewBtn,
          transitionExecBtn,
          startStreamBtn,
          hasStructuredPanicReport,
          obsConnectedText: /OBS CONECTADO/i.test(txt),
          obsDisconnectedText: /OBS DESCONECTADO/i.test(txt),
          hasPrepVerified: /Preproducción verificada/i.test(txt),
          hasPrepPending: /Verificaciones pendientes/i.test(txt),
          toasts: uniqueToasts,
        };
      })()
    `);
  }

  // Seed synthetic loopback OBS config and valid synthetic episode targeting PROGRAMA_LAB & ENTREVISTA_LAB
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
      id: 'ep-lab-10a-r1',
      number: 99,
      season: 1,
      title: 'Episodio Sintético 10A-R1',
      subtitle: 'Laboratorio aislado',
      date: '2026-12-19',
      description: 'Episodio sintético exclusivamente para reproducción funcional 10A-R1.',
      hosts: [
        { id: 'op-lab', name: 'Operador Lab', role: 'Operador de Laboratorio', handle: '@lab.sintetico' }
      ],
      tags: ['Laboratorio', '10A-R1'],
      rundown: [
        {
          id: 'blk-1',
          order: 1,
          timePlanned: '21:00:00',
          title: 'Apertura sintética',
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
          title: 'Entrevista sintética',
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

  await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'navigate to En Vivo');
  await waitUntil(async () => {
    const s = await readPageSummary();
    return { ok: s.obsConnectedText && /READY\(0 bloq/i.test(s.preflightText), ...s };
  }, 15_000, 'OBS connected & Preflight READY');

  async function resetClearScenario(opts = {}) {
    await ctrl('/obs/allow-connect');
    await ctrl(`/obs/reset?studioMode=${Boolean(opts.studioMode)}&virtualCam=${Boolean(opts.virtualCam)}`);
    await win.loadURL(APP_URL);
    await waitUntil(async () => ({ ok: (await clickButton('^En Vivo$')).clicked }), 10_000, 'nav En Vivo after reset');
    await waitUntil(async () => {
      const s = await readPageSummary();
      return { ok: s.obsConnectedText && /READY/i.test(s.preflightText), ...s };
    }, 15_000, 'En Vivo READY after reset');
    const before = await ctrl('/obs/state');
    return { beforeObs: before.obs, beforeStation: before.station, rpcMark: before.rpcMark };
  }

  const evidence = {
    area1_despeje: {},
    area2_perfil: {},
    area3_preparacion: {},
    area4_modo_protegido: {},
  };

  // =========================================================================
  // AREA 1 — DESPEJE DE EMERGENCIA (BOTH BUTTONS SEPARATELY)
  // =========================================================================

  // 1A: "Pánico: Despejar Gráficas" (normal connected)
  {
    const init = await resetClearScenario();
    const clickRes = await clickButton('^Pánico: Despejar Gráficas$');
    await sleep(900);
    const uiAfter = await readPageSummary();
    const after = await ctrl('/obs/rpc-since?mark=' + init.rpcMark);
    const shot = await saveShot('01a_panico_normal.png');
    evidence.area1_despeje.case_1a_panico_normal = {
      buttonClicked: clickRes,
      handlerTrace: 'BroadcastControlSpace.tsx:206 onClick={onHideAllComponents} -> App.tsx:414 handleHideAllComponents -> SharedStation.publish + obsService.hideOverlaySources (obsWebSocket.ts:2266)',
      beforeObs: init.beforeObs,
      afterObs: after.obs,
      beforeHtmlVisible: {
        lowerThird: init.beforeStation?.components?.['lower-third']?.visibleInOBS,
        banner: init.beforeStation?.components?.['banner']?.visibleInOBS,
        ticker: init.beforeStation?.components?.['ticker']?.visibleInOBS,
      },
      afterHtmlVisible: {
        lowerThird: after.station?.components?.['lower-third']?.visibleInOBS,
        banner: after.station?.components?.['banner']?.visibleInOBS,
        ticker: after.station?.components?.['ticker']?.visibleInOBS,
      },
      rpcCalls: after.calls,
      uiVisibleResult: {
        toasts: uiAfter.toasts,
        hasStructuredPanicReport: uiAfter.hasStructuredPanicReport,
        auditCount: uiAfter.auditCount,
      },
      screenshot: shot,
    };
  }

  // 1B: Guardian "Despeje de Gráficas" (normal connected, restored initial scene)
  {
    const init = await resetClearScenario();
    const clickRes = await clickButton('^Despeje de Gráficas$');
    await sleep(900);
    const uiAfter = await readPageSummary();
    const after = await ctrl('/obs/rpc-since?mark=' + init.rpcMark);
    const shot = await saveShot('01b_guardian_despeje_normal.png');
    evidence.area1_despeje.case_1b_guardian_despeje_normal = {
      buttonClicked: clickRes,
      handlerTrace: 'BroadcastGuardianBar.tsx:664 onClick={handleEmergencyClear} -> BroadcastGuardianBar.tsx:530 onEmergencyGraphicsClear() -> BroadcastControlSpace.tsx:228 onHideAllComponents -> App.tsx:414 handleHideAllComponents (returns void; NEVER calls broadcastGuardian.executeEmergencyGraphicsClear)',
      beforeObs: init.beforeObs,
      afterObs: after.obs,
      beforeHtmlVisible: {
        lowerThird: init.beforeStation?.components?.['lower-third']?.visibleInOBS,
        banner: init.beforeStation?.components?.['banner']?.visibleInOBS,
        ticker: init.beforeStation?.components?.['ticker']?.visibleInOBS,
      },
      afterHtmlVisible: {
        lowerThird: after.station?.components?.['lower-third']?.visibleInOBS,
        banner: after.station?.components?.['banner']?.visibleInOBS,
        ticker: after.station?.components?.['ticker']?.visibleInOBS,
      },
      rpcCalls: after.calls,
      uiVisibleResult: {
        toasts: uiAfter.toasts,
        hasStructuredPanicReport: uiAfter.hasStructuredPanicReport,
        auditCount: uiAfter.auditCount,
      },
      screenshot: shot,
    };
  }

  // 1C-1: Partial failure with "Pánico: Despejar Gráficas"
  {
    const init = await resetClearScenario();
    await ctrl('/obs/fail-item?sceneName=ENTREVISTA_LAB&sceneItemId=301');
    const clickRes = await clickButton('^Pánico: Despejar Gráficas$');
    await sleep(900);
    const uiAfter = await readPageSummary();
    const after = await ctrl('/obs/rpc-since?mark=' + init.rpcMark);
    await ctrl('/obs/fail-item');
    const shot = await saveShot('01c_panico_fallo_parcial.png');
    evidence.area1_despeje.case_1c1_panico_partial_failure = {
      buttonClicked: clickRes,
      injectedFault: 'SetSceneItemEnabled rejected (500) on ENTREVISTA_LAB / sceneItemId=301 (GFX_LOWER_THIRD)',
      beforeObs: init.beforeObs,
      afterObs: after.obs,
      rpcCalls: after.calls,
      uiVisibleResult: {
        toasts: uiAfter.toasts,
        hasStructuredPanicReport: uiAfter.hasStructuredPanicReport,
        auditCount: uiAfter.auditCount,
      },
      screenshot: shot,
    };
  }

  // 1C-2: Partial failure with Guardian "Despeje de Gráficas"
  {
    const init = await resetClearScenario();
    await ctrl('/obs/fail-item?sceneName=ENTREVISTA_LAB&sceneItemId=301');
    const clickRes = await clickButton('^Despeje de Gráficas$');
    await sleep(900);
    const uiAfter = await readPageSummary();
    const after = await ctrl('/obs/rpc-since?mark=' + init.rpcMark);
    await ctrl('/obs/fail-item');
    const shot = await saveShot('01d_guardian_despeje_fallo_parcial.png');
    evidence.area1_despeje.case_1c2_guardian_partial_failure = {
      buttonClicked: clickRes,
      injectedFault: 'SetSceneItemEnabled rejected (500) on ENTREVISTA_LAB / sceneItemId=301 (GFX_LOWER_THIRD)',
      beforeObs: init.beforeObs,
      afterObs: after.obs,
      rpcCalls: after.calls,
      uiVisibleResult: {
        toasts: uiAfter.toasts,
        hasStructuredPanicReport: uiAfter.hasStructuredPanicReport,
        auditCount: uiAfter.auditCount,
      },
      screenshot: shot,
    };
  }

  // 1D: Disconnected OBS — test BOTH buttons
  {
    await resetClearScenario();
    await ctrl('/obs/disconnect');
    await waitUntil(async () => ({ ok: (await readPageSummary()).obsDisconnectedText }), 8_000, 'OBS disconnected state');
    const uiBeforeClick = await readPageSummary();
    const markDisc = (await ctrl('/obs/state')).rpcMark;
    const panicAttempt = await clickButton('^Pánico: Despejar Gráficas$');
    const guardianAttempt = await clickButton('^Despeje de Gráficas$');
    await sleep(700);
    const uiAfterClick = await readPageSummary();
    const afterDisc = await ctrl('/obs/rpc-since?mark=' + markDisc);
    const shot = await saveShot('01e_despeje_desconectado.png');
    evidence.area1_despeje.case_1d_disconnected = {
      panicButtonStateBeforeClick: uiBeforeClick.panicTopBtn,
      guardianButtonStateBeforeClick: uiBeforeClick.guardianClearBtn,
      panicAttempt,
      guardianAttempt,
      rpcCallsSentWhileDisconnected: afterDisc.calls,
      afterHtmlVisible: {
        lowerThird: afterDisc.station?.components?.['lower-third']?.visibleInOBS,
        banner: afterDisc.station?.components?.['banner']?.visibleInOBS,
        ticker: afterDisc.station?.components?.['ticker']?.visibleInOBS,
      },
      uiVisibleResult: {
        toasts: uiAfterClick.toasts,
        hasStructuredPanicReport: uiAfterClick.hasStructuredPanicReport,
        auditCount: uiAfterClick.auditCount,
      },
      screenshot: shot,
    };
  }

  // 1E: Verify a graphic can be re-published cleanly after clear (Content Studio -> Publicar)
  {
    await resetClearScenario();
    await clickButton('^Despeje de Gráficas$');
    await sleep(700);
    const afterClearStation = (await ctrl('/obs/state')).station;
    const revBeforeRepublish = afterClearStation?._persistence?.revision ?? null;

    await clickButton('^Content Studio$');
    await sleep(900);
    // Accept the native browser window.confirm() dialog triggered by ContentStudioSpace.tsx:152 and record its exact message
    await win.webContents.executeJavaScript(`
      window.__labConfirmMessages = [];
      window.confirm = (msg) => { window.__labConfirmMessages.push(String(msg)); return true; };
      true;
    `);
    const publishClick = await clickButton('Publicar');
    await sleep(1000);
    const confirmMessages = await win.webContents.executeJavaScript(`window.__labConfirmMessages || []`);
    const afterRepublishStation = (await ctrl('/obs/state')).station;
    const revAfterRepublish = afterRepublishStation?._persistence?.revision ?? null;
    const uiStudio = await readPageSummary();
    const shot = await saveShot('01f_republicacion_post_despeje.png');
    evidence.area1_despeje.case_1e_republish_after_clear = {
      revBeforeRepublish,
      revAfterRepublish,
      publishClick,
      confirmMessages,
      republishedSucceeded: revAfterRepublish !== null && revBeforeRepublish !== null && revAfterRepublish > revBeforeRepublish,
      toasts: uiStudio.toasts,
      screenshot: shot,
    };
  }

  // =========================================================================
  // AREA 2 — PERFIL DE SALIDA (EXTERNAL_PLATFORM_WORKFLOW vs DIRECT_OBS_YOUTUBE)
  // =========================================================================
  {
    await resetClearScenario({ virtualCam: false });
    const initialDirect = await readPageSummary();
    await clickButton('^Flujo Externo$');
    await sleep(300);
    const afterSelectExternal = await readPageSummary();
    const shotExtBefore = await saveShot('02a_perfil_flujo_externo_seleccionado.png');

    const externalRoundTrips = [];
    for (const [spaceLabel, shotName] of [
      ['Biblioteca', '02b_perfil_tras_biblioteca.png'],
      ['Inicio', '02c_perfil_tras_inicio.png'],
      ['Preparación', '02d_perfil_tras_preparacion.png'],
    ]) {
      await clickButton('^Flujo Externo$');
      await sleep(250);
      const beforeLeave = await readPageSummary();
      await clickButton('^' + spaceLabel + '$');
      await sleep(500);
      await clickButton('^En Vivo$');
      await sleep(500);
      const afterReturn = await readPageSummary();
      const shot = await saveShot(shotName);
      externalRoundTrips.push({
        visitedSpace: spaceLabel,
        beforeLeave: {
          profileMode: beforeLeave.profileMode,
          vcamRequiredLabel: beforeLeave.vcamRequiredLabel,
          preflightText: beforeLeave.preflightText,
          startStreamDisabled: beforeLeave.startStreamBtn.disabled,
        },
        afterReturn: {
          profileMode: afterReturn.profileMode,
          vcamRequiredLabel: afterReturn.vcamRequiredLabel,
          preflightText: afterReturn.preflightText,
          startStreamDisabled: afterReturn.startStreamBtn.disabled,
        },
        preservedExternalProfile: afterReturn.profileMode === 'EXTERNAL_PLATFORM_WORKFLOW',
        screenshot: shot,
      });
    }

    const directRoundTrips = [];
    for (const spaceLabel of ['Biblioteca', 'Inicio', 'Preparación']) {
      await clickButton('^Directo OBS');
      await sleep(200);
      const beforeLeave = await readPageSummary();
      await clickButton('^' + spaceLabel + '$');
      await sleep(400);
      await clickButton('^En Vivo$');
      await sleep(400);
      const afterReturn = await readPageSummary();
      directRoundTrips.push({
        visitedSpace: spaceLabel,
        beforeLeave: {
          profileMode: beforeLeave.profileMode,
          vcamRequiredLabel: beforeLeave.vcamRequiredLabel,
          preflightText: beforeLeave.preflightText,
        },
        afterReturn: {
          profileMode: afterReturn.profileMode,
          vcamRequiredLabel: afterReturn.vcamRequiredLabel,
          preflightText: afterReturn.preflightText,
        },
        preservedDirectProfile: afterReturn.profileMode === 'DIRECT_OBS_YOUTUBE',
      });
    }

    evidence.area2_perfil = {
      initialDefault: {
        profileMode: initialDirect.profileMode,
        vcamRequiredLabel: initialDirect.vcamRequiredLabel,
        preflightText: initialDirect.preflightText,
      },
      afterSelectExternal: {
        profileMode: afterSelectExternal.profileMode,
        vcamRequiredLabel: afterSelectExternal.vcamRequiredLabel,
        preflightText: afterSelectExternal.preflightText,
        startStreamDisabled: afterSelectExternal.startStreamBtn.disabled,
        screenshot: shotExtBefore,
      },
      externalRoundTrips,
      directRoundTrips,
    };
  }

  // =========================================================================
  // AREA 3 — PREPARACIÓN vs EN VIVO (DIRECTO YOUTUBE vs FLUJO EXTERNO)
  // =========================================================================
  {
    await resetClearScenario({ virtualCam: false });
    const enVivoDirect = await readPageSummary();
    const shotEnVivoDirect = await saveShot('03a_en_vivo_directo_ready.png');

    await clickButton('^Preparación$');
    await sleep(500);
    await clickButton('^Pre-vuelo$');
    await sleep(400);

    const checkedDirect = await win.webContents.executeJavaScript(`
      (() => {
        const labels = Array.from(document.querySelectorAll('label'));
        const toggled = [];
        for (const lbl of labels) {
          const text = (lbl.textContent || '').trim();
          const cb = lbl.querySelector('input[type="checkbox"]');
          if (!cb) continue;
          if (/Imagen real de cámara revisada|Audio de la Mac comprobado/i.test(text) && !cb.checked) {
            cb.click();
            toggled.push(text.split('\\n')[0].trim());
          }
        }
        return toggled;
      })()
    `);
    await sleep(400);

    const readPrepDiagnostics = async () => await win.webContents.executeJavaScript(`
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
          showsStreamyardHint: /Activar y comprobar en StreamYard/i.test(txt),
          manualChecks: manual,
        };
      })()
    `);

    const prepDirectState = await readPrepDiagnostics();
    const shotPrepDirect = await saveShot('03b_preparacion_directo_pendiente.png');

    await clickButton('^En Vivo$');
    await sleep(400);
    await clickButton('^Flujo Externo$');
    await sleep(300);
    const enVivoExternalVcamOff = await readPageSummary();
    const shotEnVivoExtOff = await saveShot('03c_en_vivo_externo_vcam_off.png');

    await ctrl('/obs/vcam?active=true');
    await sleep(400);
    const enVivoExternalVcamOn = await readPageSummary();
    await clickButton('^Preparación$');
    await sleep(400);
    await clickButton('^Pre-vuelo$');
    await sleep(400);
    const prepExternalBeforeStreamyard = await readPrepDiagnostics();

    await win.webContents.executeJavaScript(`
      (() => {
        const labels = Array.from(document.querySelectorAll('label'));
        for (const lbl of labels) {
          const text = (lbl.textContent || '').trim();
          const cb = lbl.querySelector('input[type="checkbox"]');
          if (cb && /StreamYard preparado/i.test(text) && !cb.checked) cb.click();
        }
        return true;
      })()
    `);
    await sleep(400);
    const prepExternalComplete = await readPrepDiagnostics();
    const shotPrepExtComplete = await saveShot('03d_preparacion_externo_completa.png');

    evidence.area3_preparacion = {
      directYoutubeProfile: {
        virtualCamActive: false,
        manualChecksToggled: checkedDirect,
        enVivoPanel: {
          profileMode: enVivoDirect.profileMode,
          vcamRequiredLabel: enVivoDirect.vcamRequiredLabel,
          preflightText: enVivoDirect.preflightText,
          startStreamDisabled: enVivoDirect.startStreamBtn.disabled,
          screenshot: shotEnVivoDirect,
        },
        preparacionPanel: {
          ...prepDirectState,
          screenshot: shotPrepDirect,
        },
        inconsistencyReproduced: /READY/i.test(enVivoDirect.preflightText) && prepDirectState.badgePending,
      },
      externalWorkflowProfile: {
        enVivoVcamOff: {
          profileMode: enVivoExternalVcamOff.profileMode,
          vcamRequiredLabel: enVivoExternalVcamOff.vcamRequiredLabel,
          preflightText: enVivoExternalVcamOff.preflightText,
          startStreamDisabled: enVivoExternalVcamOff.startStreamBtn.disabled,
          screenshot: shotEnVivoExtOff,
        },
        enVivoVcamOn: {
          profileMode: enVivoExternalVcamOn.profileMode,
          preflightText: enVivoExternalVcamOn.preflightText,
          startStreamDisabled: enVivoExternalVcamOn.startStreamBtn.disabled,
        },
        preparacionVcamOnBeforeStreamyard: prepExternalBeforeStreamyard,
        preparacionVcamOnWithStreamyard: {
          ...prepExternalComplete,
          screenshot: shotPrepExtComplete,
        },
      },
    };
  }

  // =========================================================================
  // AREA 4 — MODO PROTEGIDO x MODO ESTUDIO (2x2 MATRIX, 2 SCENES)
  // =========================================================================
  {
    async function setProtectedMode(desired) {
      const s = await readPageSummary();
      const currentlyOn = /Desactivar modo protegido/i.test(s.protectedBtn.text);
      if (currentlyOn !== desired) {
        await clickButton('modo protegido');
        await sleep(250);
      }
      const after = await readPageSummary();
      return /Desactivar modo protegido/i.test(after.protectedBtn.text);
    }

    async function clickSceneButton(sceneName) {
      return await win.webContents.executeJavaScript(`
        (() => {
          const btns = Array.from(document.querySelectorAll('button'));
          const btn = btns.find((b) => (b.textContent || '').includes(${JSON.stringify(sceneName)}) && !/Enviar a Program/i.test(b.textContent || ''));
          if (!btn) return { found: false, clicked: false };
          if (btn.disabled) return { found: true, clicked: false, disabled: true };
          btn.click();
          return { found: true, clicked: true, disabled: false, text: (btn.textContent || '').replace(/\\s+/g, ' ').trim() };
        })()
      `);
    }

    // 4.1 Protected ON + Studio OFF
    await resetClearScenario({ studioMode: false });
    const prot1 = await setProtectedMode(true);
    const mark1 = (await ctrl('/obs/state')).rpcMark;
    const sceneClick1 = await clickSceneButton('ENTREVISTA_LAB');
    await sleep(500);
    const ui1 = await readPageSummary();
    const after1 = await ctrl('/obs/rpc-since?mark=' + mark1);
    const shot1 = await saveShot('04a_protegido_ON_estudio_OFF.png');

    // 4.2 Protected ON + Studio ON
    await resetClearScenario({ studioMode: true });
    const prot2 = await setProtectedMode(true);
    const mark2a = (await ctrl('/obs/state')).rpcMark;
    const sceneClick2 = await clickSceneButton('ENTREVISTA_LAB');
    await sleep(500);
    const afterPreview2 = await ctrl('/obs/rpc-since?mark=' + mark2a);

    const mark2b = (await ctrl('/obs/state')).rpcMark;
    const transClick2 = await clickButton('^Transición a Program$');
    await sleep(600);
    const afterTrans2 = await ctrl('/obs/rpc-since?mark=' + mark2b);

    const mark2c = (await ctrl('/obs/state')).rpcMark;
    const studioToggle2 = await clickButton('^Modo Estudio ON$');
    await sleep(400);
    const afterStudioToggle2 = await ctrl('/obs/rpc-since?mark=' + mark2c);
    const ui2 = await readPageSummary();
    const shot2 = await saveShot('04b_protegido_ON_estudio_ON_transicion.png');

    // 4.3 Protected OFF + Studio ON
    await resetClearScenario({ studioMode: true });
    const prot3 = await setProtectedMode(false);
    const mark3a = (await ctrl('/obs/state')).rpcMark;
    const sceneClick3 = await clickSceneButton('ENTREVISTA_LAB');
    await sleep(500);
    const afterPreview3 = await ctrl('/obs/rpc-since?mark=' + mark3a);

    const mark3b = (await ctrl('/obs/state')).rpcMark;
    const transClick3 = await clickButton('^Ejecutar Fade$');
    await sleep(600);
    const afterTrans3 = await ctrl('/obs/rpc-since?mark=' + mark3b);

    const mark3c = (await ctrl('/obs/state')).rpcMark;
    const studioToggle3 = await clickButton('^Modo Estudio ON$');
    await sleep(400);
    const afterStudioToggle3 = await ctrl('/obs/rpc-since?mark=' + mark3c);
    const ui3 = await readPageSummary();
    const shot3 = await saveShot('04c_protegido_OFF_estudio_ON.png');

    // 4.4 Protected OFF + Studio OFF
    await resetClearScenario({ studioMode: false });
    const prot4 = await setProtectedMode(false);
    const mark4 = (await ctrl('/obs/state')).rpcMark;
    const sceneClick4 = await clickSceneButton('ENTREVISTA_LAB');
    await sleep(500);
    const after4 = await ctrl('/obs/rpc-since?mark=' + mark4);
    const ui4 = await readPageSummary();
    const shot4 = await saveShot('04d_protegido_OFF_estudio_OFF.png');

    evidence.area4_modo_protegido = {
      combo1_protectedON_studioOFF: {
        protectedMode: prot1,
        studioMode: false,
        action: 'Click ENTREVISTA_LAB in Scene Switcher',
        sceneClick: sceneClick1,
        transitionButtonsDisabled: ui1.transitionPreviewBtn.disabled && ui1.transitionExecBtn.disabled,
        rpcCalls: after1.calls,
        finalProgramScene: after1.obs.currentProgramScene,
        finalPreviewScene: after1.obs.currentPreviewScene,
        toasts: ui1.toasts,
        auditCount: ui1.auditCount,
        screenshot: shot1,
      },
      combo2_protectedON_studioON: {
        protectedMode: prot2,
        studioMode: true,
        step1_selectPreview: {
          sceneClick: sceneClick2,
          rpcCalls: afterPreview2.calls,
          programSceneAfterPreviewClick: afterPreview2.obs.currentProgramScene,
          previewSceneAfterPreviewClick: afterPreview2.obs.currentPreviewScene,
        },
        step2_triggerTransitionWhileProtected: {
          transitionClick: transClick2,
          rpcCalls: afterTrans2.calls,
          programSceneAfterTransition: afterTrans2.obs.currentProgramScene,
          previewSceneAfterTransition: afterTrans2.obs.currentPreviewScene,
          changedProgramDespiteProtectedMode: afterTrans2.obs.currentProgramScene === 'ENTREVISTA_LAB',
        },
        step3_disableStudioWhileProtected: {
          studioToggleClick: studioToggle2,
          rpcCalls: afterStudioToggle2.calls,
          studioModeRemainedOn: afterStudioToggle2.obs.studioMode === true,
          toasts: ui2.toasts,
        },
        auditCount: ui2.auditCount,
        screenshot: shot2,
      },
      combo3_protectedOFF_studioON: {
        protectedMode: prot3,
        studioMode: true,
        step1_selectPreview: {
          sceneClick: sceneClick3,
          rpcCalls: afterPreview3.calls,
          programSceneAfterPreviewClick: afterPreview3.obs.currentProgramScene,
          previewSceneAfterPreviewClick: afterPreview3.obs.currentPreviewScene,
        },
        step2_executeFadeTransition: {
          transitionClick: transClick3,
          rpcCalls: afterTrans3.calls,
          programSceneAfterTransition: afterTrans3.obs.currentProgramScene,
          previewSceneAfterTransition: afterTrans3.obs.currentPreviewScene,
        },
        step3_disableStudioWhenUnprotected: {
          studioToggleClick: studioToggle3,
          rpcCalls: afterStudioToggle3.calls,
          studioModeAfterToggle: afterStudioToggle3.obs.studioMode,
        },
        auditCount: ui3.auditCount,
        screenshot: shot3,
      },
      combo4_protectedOFF_studioOFF: {
        protectedMode: prot4,
        studioMode: false,
        action: 'Click ENTREVISTA_LAB in Scene Switcher',
        sceneClick: sceneClick4,
        rpcCalls: after4.calls,
        finalProgramScene: after4.obs.currentProgramScene,
        finalPreviewScene: after4.obs.currentPreviewScene,
        toasts: ui4.toasts,
        auditCount: ui4.auditCount,
        screenshot: shot4,
      },
    };
  }

  await ctrl('/report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(evidence),
  });
  win.destroy();
  app.quit();
}).catch((err) => {
  console.error('DRIVER_10A_R1_ERROR:', err);
  app.exit(1);
});
