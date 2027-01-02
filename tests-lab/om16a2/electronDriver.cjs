/**
 * OBS MASTER V10 — OM-16A.3 Hardened Sandboxed Electron 45.8.1 UI & Overlay Driver.
 *
 * Security & isolation invariants (§08):
 * - Enforces and audits on every BrowserWindow:
 *     sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true
 * - Dedicated isolated temp `OBS_MASTER_USER_DATA` profile.
 * - Strict `session.defaultSession.webRequest.onBeforeRequest` firewall:
 *     Allows ONLY `data:`, `blob:`, and loopback URLs whose port is in the explicit
 *     allowlist (`ALLOWED_PORTS` = lab proxy port + lab Mock OBS port).
 *     Cancels and records ANY attempt to reach port 4455, port 3000, foreign local ports,
 *     or external hosts.
 * - Pre-configures `stdq_obs_connection_config` via `/__om16a3_bootstrap__` BEFORE
 *   loading the application so `obsWebSocket.ts` NEVER attempts default port 4455.
 * - Verifies Graphics Engine identity (`sha256(dataDir)`) before executing scenarios.
 * - Zero silent success: any `did-fail-load`, `render-process-gone`, missing mandatory
 *   DOM element, security violation, or uncaught exception writes an error report and
 *   exits with non-zero code (2).
 */
'use strict';

const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');

const APP_URL = process.env.OM16A3_APP_URL;
const ENGINE_DIRECT_URL = process.env.OM16A3_ENGINE_DIRECT_URL;
const OBS_PORT = Number(process.env.OM16A3_OBS_PORT || 0);
const EXPECTED_DATA_DIR_HASH = process.env.OM16A3_DATA_DIR_HASH || '';
const USER_DATA_DIR = process.env.OBS_MASTER_USER_DATA;
const OUT_FILE = process.env.OM16A3_UI_OUT_FILE;
const SCENARIOS = (process.env.OM16A3_UI_SCENARIOS || 'H01.1,H01.2,H01.3,H01.4,H01.5,M1,M2,M3')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const M1_UI_SECONDS = Math.max(2, Number(process.env.OM16A3_M1_UI_SECONDS || 4));
const TOTAL_TIMEOUT_MS = Math.max(30_000, Number(process.env.OM16A3_DRIVER_TIMEOUT_MS || 180_000));

if (!APP_URL || !ENGINE_DIRECT_URL || !USER_DATA_DIR || !OUT_FILE || !EXPECTED_DATA_DIR_HASH) {
  console.error('OM16A3_DRIVER_ERROR: missing required env vars (OM16A3_APP_URL, OM16A3_ENGINE_DIRECT_URL, OM16A3_DATA_DIR_HASH, OBS_MASTER_USER_DATA, OM16A3_UI_OUT_FILE)');
  process.exit(2);
}

const appOriginUrl = new URL(APP_URL);
const engineDirectUrlObj = new URL(ENGINE_DIRECT_URL);
const ALLOWED_PORTS = new Set([
  Number(appOriginUrl.port),
  ...(OBS_PORT > 0 ? [OBS_PORT] : []),
]);

app.setPath('userData', USER_DATA_DIR);
app.on('window-all-closed', (e) => e.preventDefault());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const watchdog = setTimeout(() => {
  console.error(`OM16A3_DRIVER_TIMEOUT: exceeded ${TOTAL_TIMEOUT_MS} ms`);
  app.exit(2);
}, TOTAL_TIMEOUT_MS);
watchdog.unref();

function collectAppMetricsByRole() {
  const raw = app.getAppMetrics();
  const buckets = {
    electronMain: { cpuPercent: 0, workingSetMb: 0, processCount: 0 },
    electronRenderer: { cpuPercent: 0, workingSetMb: 0, processCount: 0 },
    electronGpu: { cpuPercent: 0, workingSetMb: 0, processCount: 0 },
    otherUtility: { cpuPercent: 0, workingSetMb: 0, processCount: 0 },
  };
  for (const m of raw) {
    const cpu = Number(m.cpu?.percentCPUUsage ?? 0);
    const memMb = Number(((m.memory?.workingSetSize ?? 0) / 1024).toFixed(3));
    if (m.type === 'Browser') {
      buckets.electronMain.cpuPercent += cpu;
      buckets.electronMain.workingSetMb += memMb;
      buckets.electronMain.processCount += 1;
    } else if (m.type === 'Tab') {
      buckets.electronRenderer.cpuPercent += cpu;
      buckets.electronRenderer.workingSetMb += memMb;
      buckets.electronRenderer.processCount += 1;
    } else if (m.type === 'GPU') {
      buckets.electronGpu.cpuPercent += cpu;
      buckets.electronGpu.workingSetMb += memMb;
      buckets.electronGpu.processCount += 1;
    } else {
      buckets.otherUtility.cpuPercent += cpu;
      buckets.otherUtility.workingSetMb += memMb;
      buckets.otherUtility.processCount += 1;
    }
  }
  for (const k of Object.keys(buckets)) {
    buckets[k].cpuPercent = Number(buckets[k].cpuPercent.toFixed(2));
    buckets[k].workingSetMb = Number(buckets[k].workingSetMb.toFixed(3));
  }
  return buckets;
}

async function directEngineFetch(urlPath, init = {}) {
  const res = await fetch(`${ENGINE_DIRECT_URL}${urlPath}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
    ...init,
    headers: {
      Origin: ENGINE_DIRECT_URL,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, text, json };
}

app.whenReady().then(async () => {
  const securityAudit = {
    windowsAudited: [],
    allWindowsSandboxed: true,
    allContextIsolated: true,
    allNodeIntegrationDisabled: true,
    allWebSecurityEnabled: true,
    allowedPorts: Array.from(ALLOWED_PORTS),
    blockedConnections: [],
    firewallSelfTestBlocked4455: false,
    firewallSelfTestBlockedExternal: false,
  };

  const navigationFailures = [];
  const rendererCrashes = [];
  const pageErrors = [];

  // Audit every BrowserWindow created
  app.on('browser-window-created', (_ev, win) => {
    const prefs = win.webContents.getLastWebPreferences ? win.webContents.getLastWebPreferences() : null;
    const entry = {
      id: win.id,
      sandbox: prefs ? Boolean(prefs.sandbox) : true,
      contextIsolation: prefs ? Boolean(prefs.contextIsolation) : true,
      nodeIntegration: prefs ? Boolean(prefs.nodeIntegration) : false,
      webSecurity: prefs ? Boolean(prefs.webSecurity) : true,
    };
    securityAudit.windowsAudited.push(entry);
    if (!entry.sandbox) securityAudit.allWindowsSandboxed = false;
    if (!entry.contextIsolation) securityAudit.allContextIsolated = false;
    if (entry.nodeIntegration) securityAudit.allNodeIntegrationDisabled = false;
    if (!entry.webSecurity) securityAudit.allWebSecurityEnabled = false;
  });

  // Strict network firewall: allow ONLY explicit lab loopback ports + data:/blob:
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    try {
      const u = new URL(details.url);
      if (u.protocol === 'data:' || u.protocol === 'blob:') {
        return callback({});
      }
      const isLoopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1';
      const port = Number(u.port || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80));
      if (isLoopback && ALLOWED_PORTS.has(port)) {
        return callback({});
      }
      if (details.url.includes('__om16a3_fw_probe_4455__')) {
        securityAudit.firewallSelfTestBlocked4455 = true;
        return callback({ cancel: true });
      }
      if (details.url.includes('__om16a3_fw_probe_ext__')) {
        securityAudit.firewallSelfTestBlockedExternal = true;
        return callback({ cancel: true });
      }
      securityAudit.blockedConnections.push({ url: details.url, resourceType: details.resourceType, atMs: Date.now() });
      return callback({ cancel: true });
    } catch {
      securityAudit.blockedConnections.push({ url: details.url, parseError: true, atMs: Date.now() });
      return callback({ cancel: true });
    }
  });

  // Verify Graphics Engine identity before loading UI
  const health = await directEngineFetch('/api/station/health');
  if (health.status !== 200 || health.json?.service !== 'graphics-engine' || health.json?.dataDirHash !== EXPECTED_DATA_DIR_HASH) {
    throw new Error(`Engine identity check failed: status=${health.status} hash=${health.json?.dataDirHash} expected=${EXPECTED_DATA_DIR_HASH}`);
  }

  function createAuditedWindow({ width, height, show = true, backgroundColor = '#090A0D' }) {
    const win = new BrowserWindow({
      show,
      width,
      height,
      backgroundColor,
      webPreferences: {
        sandbox: true,
        ...(SCENARIOS.includes('H03.3') && process.env.OM16_HEADLESS === '1' ? { backgroundThrottling: false } : {}),
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
      },
    });
    win.webContents.on('did-fail-load', (_e, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame && !String(validatedURL).includes('__om16a3_fw_probe_')) {
        navigationFailures.push({ errorCode, errorDescription, validatedURL });
      }
    });
    win.webContents.on('render-process-gone', (_e, details) => {
      rendererCrashes.push(details);
    });
    win.webContents.on('unresponsive', () => {
      rendererCrashes.push({ reason: 'unresponsive' });
    });
    return win;
  }

  async function installPageHelpers(win) {
    await win.webContents.executeJavaScript(`
      (() => {
        window.__OM16A3_ERRORS__ = [];
        window.__OM16A3_CONFIRMS__ = [];
        window.addEventListener('error', (e) => window.__OM16A3_ERRORS__.push(String(e.message || e.error)));
        window.addEventListener('unhandledrejection', (e) => window.__OM16A3_ERRORS__.push(String(e.reason)));
        window.confirm = (msg) => {
          window.__OM16A3_CONFIRMS__.push(String(msg || ''));
          return true;
        };
        window.alert = (msg) => {
          window.__OM16A3_CONFIRMS__.push('ALERT:' + String(msg || ''));
        };
      })();
    `);
  }

  async function loadBootstrappedApp(win) {
    // 1. Pre-load bootstrap sets stdq_obs_connection_config BEFORE app JS ever executes
    await win.loadURL(`${APP_URL}/__om16a3_bootstrap__`);
    const bootOk = await win.webContents.executeJavaScript(`
      (() => {
        const raw = localStorage.getItem('stdq_obs_connection_config');
        const cfg = raw ? JSON.parse(raw) : null;
        return { bootstrapped: Boolean(window.__OM16A3_BOOTSTRAPPED__), obsConfig: cfg };
      })()
    `);
    if (!bootOk.bootstrapped) throw new Error('Bootstrap page failed to initialize localStorage before app load');
    if (bootOk.obsConfig?.port === 4455) throw new Error('Bootstrap left OBS port at default 4455!');

    // 2. Load actual application
    await win.loadURL(`${APP_URL}/`);
    await installPageHelpers(win);
    // Wait for React shell to mount
    const mounted = await waitForCondition(win, `Boolean(document.querySelector('.om05b-shell'))`, 10_000);
    if (!mounted) throw new Error('Mandatory root .om05b-shell did not mount within 10 s');
    return bootOk.obsConfig;
  }

  async function reloadAppClean(win) {
    await win.loadURL(`${APP_URL}/`);
    await installPageHelpers(win);
    const mounted = await waitForCondition(win, `Boolean(document.querySelector('.om05b-shell'))`, 10_000);
    if (!mounted) throw new Error('Mandatory root .om05b-shell did not mount after reload');
  }

  async function waitForCondition(win, jsExpr, timeoutMs = 8000, pollMs = 50) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await win.webContents.executeJavaScript(`Boolean(${jsExpr})`);
      if (val) return true;
      await sleep(pollMs);
    }
    return false;
  }

  async function clickButtonStrict(win, regexPattern, labelForErr) {
    const res = await win.webContents.executeJavaScript(`
      (() => {
        const re = new RegExp(${JSON.stringify(regexPattern)}, 'i');
        const buttons = Array.from(document.querySelectorAll('button'));
        const btn = buttons.find((b) =>
          re.test((b.textContent || '').replace(/\\s+/g, ' ').trim())
          || re.test((b.getAttribute('aria-label') || '').trim())
          || re.test((b.getAttribute('title') || '').trim())
        );
        if (!btn) return { ok: false, reason: 'NOT_FOUND' };
        if (btn.disabled) return { ok: false, reason: 'DISABLED', text: (btn.textContent || '').trim() };
        btn.click();
        return { ok: true, text: (btn.textContent || '').trim() };
      })()
    `);
    if (!res.ok) {
      throw new Error(`Mandatory button [${labelForErr}] failed: ${res.reason} (pattern=${regexPattern})`);
    }
    return res;
  }

  async function navigateSpace(win, buttonLabel, expectedDataSpace) {
    await clickButtonStrict(win, `^${buttonLabel}$`, `Nav:${buttonLabel}`);
    const readyCheck = expectedDataSpace === 'content-studio'
      ? `document.querySelector('.om05b-shell')?.getAttribute('data-space') === 'content-studio' && Boolean(document.querySelector('.stdq-studio-shell aside button'))`
      : expectedDataSpace === 'biblioteca'
        ? `document.querySelector('.om05b-shell')?.getAttribute('data-space') === 'biblioteca' && Boolean(document.querySelector('.lib-panel, [aria-label="Apartados de biblioteca"]'))`
        : `document.querySelector('.om05b-shell')?.getAttribute('data-space') === ${JSON.stringify(expectedDataSpace)}`;
    const ok = await waitForCondition(win, readyCheck, 8000);
    if (!ok) throw new Error(`Failed navigating to space "${expectedDataSpace}" (Suspense content did not mount)`);
    await sleep(250);
  }

  async function setInputValueStrict(win, selector, nextValue) {
    const ok = await win.webContents.executeJavaScript(`
      (() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return { ok: false, reason: 'NOT_FOUND' };
        const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
        setter.call(el, ${JSON.stringify(nextValue)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { ok: true, value: el.value };
      })()
    `);
    if (!ok.ok) throw new Error(`Mandatory input "${selector}" not found`);
    return ok;
  }

  async function openContentTab(win) {
    await clickButtonStrict(win, '^Contenido$', 'Inspector:Contenido');
    const ok = await waitForCondition(win, `Boolean(document.querySelector('input[id^="content-"], textarea[id^="content-"]'))`, 5000);
    if (!ok) throw new Error('Content tab input fields did not appear');
  }

  async function waitForSaveStatus(win, textContains, timeoutMs = 4000) {
    return await waitForCondition(
      win,
      `(document.querySelector('.studio-save-pill')?.textContent || '').includes(${JSON.stringify(textContains)})`,
      timeoutMs,
      30,
    );
  }

  async function readSavePill(win) {
    return await win.webContents.executeJavaScript(`(document.querySelector('.studio-save-pill')?.textContent || '').replace(/\\s+/g, ' ').trim()`);
  }

  const report = {
    ok: false,
    executedAtUtc: new Date().toISOString(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    engineDirectPort: Number(engineDirectUrlObj.port),
    proxyPort: Number(appOriginUrl.port),
    obsSimulatorPort: OBS_PORT,
    preloadedObsConfig: null,
    securityAudit,
    navigationFailures,
    rendererCrashes,
    pageErrors,
    cases: {},
  };

  let mainWin = null;
  let overlayWin = null;

  try {
    mainWin = createAuditedWindow({ width: 1540, height: 940, show: true });
    overlayWin = createAuditedWindow({ width: 1920, height: 1080, show: false, backgroundColor: '#000000' });

    // 1. Bootstrap + Load App + Firewall self-test
    report.preloadedObsConfig = await loadBootstrappedApp(mainWin);
    await overlayWin.loadURL(`${APP_URL}/?overlay=lower-third`);
    await sleep(400);

    // Self-test firewall blocks port 4455 & external host
    await mainWin.webContents.executeJavaScript(`
      (async () => {
        try { await fetch('http://127.0.0.1:4455/__om16a3_fw_probe_4455__'); } catch {}
        try { await fetch('https://example.invalid/__om16a3_fw_probe_ext__'); } catch {}
      })()
    `);
    await sleep(150);

    // Verify zero unexpected security/navigation failures at boot
    if (!securityAudit.allWindowsSandboxed || !securityAudit.allContextIsolated || !securityAudit.allNodeIntegrationDisabled || !securityAudit.allWebSecurityEnabled) {
      throw new Error(`Security invariant violated: ${JSON.stringify(securityAudit)}`);
    }
    if (!securityAudit.firewallSelfTestBlocked4455 || !securityAudit.firewallSelfTestBlockedExternal) {
      throw new Error('Network firewall self-test failed to cancel port 4455 or external request');
    }
    if (navigationFailures.length > 0) {
      throw new Error(`Navigation failed on boot: ${JSON.stringify(navigationFailures)}`);
    }

    // -----------------------------------------------------------------------
    // V-H01.1 — Draft conservation when publishing B or managing history < 350 ms vs > 350 ms control
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H01.1')) {
      const stateSnap = (await directEngineFetch('/api/station/state')).json?.state;
      const customIds = Object.keys(stateSnap?.draftCustomComponents ?? {});
      const customB = customIds[0];
      const customBName = stateSnap?.draftCustomComponents?.[customB]?.name;
      if (!customB || !customBName) throw new Error('V-H01.1 requires at least 1 custom graphic seeded');

      // Seed a saved revision v1 on customB so history pin/rename is immediately available
      await directEngineFetch('/api/station/publications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'save', id: customB, label: 'RevBaseH011' }),
      });
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      await waitForSaveStatus(mainWin, 'Borrador guardado', 4000);

      // Sub-case A: Edit template A (lower-third), within 100 ms switch to custom B, tweak B (making B dirty & flipping saveStatus='saved' while A's saveTimer is STILL pending!), and click Publicar on B BEFORE 350 ms!
      const ltName = stateSnap.draftComponents['lower-third'].name;
      await clickButtonStrict(mainWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLowerThird');
      await openContentTab(mainWin);
      const expectedRacePubName = 'A-RACE-PUB-100MS';
      await setInputValueStrict(mainWin, '#content-name', expectedRacePubName);
      // Immediately (~20 ms) select custom B
      await sleep(30);
      await clickButtonStrict(mainWin, customBName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectCustomB');
      // Check whether Publicar is disabled while saveStatus==='saving'
      const publishBtnDuringSaving = await mainWin.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('.studio-publish-cta');
          return { found: Boolean(btn), disabled: Boolean(btn?.disabled), savePill: (document.querySelector('.studio-save-pill')?.textContent || '').trim() };
        })()
      `);
      // Tweak B so B's un-debounced SharedStation.publish sets saveStatus='saved' in ~20ms (still < 350ms!)
      await openContentTab(mainWin);
      const expectedBPublishedName = 'B-PUB-TARGET-100MS';
      await setInputValueStrict(mainWin, '#content-name', expectedBPublishedName);
      await waitForSaveStatus(mainWin, 'Borrador guardado', 300);
      // Click Publicar on B (before 350 ms timer of A expires!)
      await clickButtonStrict(mainWin, '^Publicar$', 'PublishCustomB');
      await waitForCondition(winOr(mainWin), `!document.querySelector('.studio-publish-cta')?.textContent?.includes('Publicando')`, 4000);
      await sleep(450);

      // Reopen app and inspect persisted server state
      await reloadAppClean(mainWin);
      const afterRacePubState = (await directEngineFetch('/api/station/state')).json?.state;
      const draftANameAfterPub = afterRacePubState?.draftComponents?.['lower-third']?.content?.name ?? null;
      const pubBNameAfterPub = afterRacePubState?.customComponents?.[customB]?.content?.name ?? null;
      const pubAUnchanged = afterRacePubState?.components?.['lower-third']?.content?.name === stateSnap.components['lower-third'].content.name;

      // Sub-case B: Edit template A, within 100 ms switch to custom B and execute history 'Proteger' (pin) — enabled even during saveStatus==='saving'!
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      await clickButtonStrict(mainWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLowerThird2');
      await openContentTab(mainWin);
      const expectedRaceHistName = 'A-RACE-HIST-100MS';
      await setInputValueStrict(mainWin, '#content-name', expectedRaceHistName);
      await sleep(40);
      await clickButtonStrict(mainWin, customBName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectCustomB2');
      // Select revision v1 in history dropdown and click Gestionar -> Proteger within < 350 ms
      await mainWin.webContents.executeJavaScript(`
        (() => {
          const sel = document.querySelector('select[aria-label="Versiones anteriores"]');
          if (!sel) throw new Error('History select not found');
          const opt = Array.from(sel.options).find((o) => o.value !== '');
          if (!opt) throw new Error('No revision option found');
          const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
          setter.call(sel, opt.value);
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()
      `);
      await sleep(20);
      await clickButtonStrict(mainWin, '^Gestionar$', 'OpenHistoryManage');
      await sleep(20);
      await clickButtonStrict(mainWin, '^(Proteger|Desproteger)$', 'PinRevision');
      await sleep(450);

      await reloadAppClean(mainWin);
      const afterRaceHistState = (await directEngineFetch('/api/station/state')).json?.state;
      const draftANameAfterHist = afterRaceHistState?.draftComponents?.['lower-third']?.content?.name ?? null;

      // Sub-case C: Control — edit A, wait > 450 ms until 'Borrador guardado', then publish B, then reload
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      await clickButtonStrict(mainWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLowerThird3');
      await openContentTab(mainWin);
      const expectedControlName = 'A-CONTROL-CONFIRMED';
      await setInputValueStrict(mainWin, '#content-name', expectedControlName);
      await sleep(450);
      const saveConfirmed = await waitForSaveStatus(mainWin, 'Borrador guardado', 3000);
      const saveStatusBeforeReload = await readSavePill(mainWin);
      await reloadAppClean(mainWin);
      const afterControlState = (await directEngineFetch('/api/station/state')).json?.state;
      const draftANameAfterControl = afterControlState?.draftComponents?.['lower-third']?.content?.name ?? null;

      report.cases.V_H01_1 = {
        executed: true,
        racePublishB: {
          expectedName: expectedRacePubName,
          publishBtnDuringSaving,
          draftANameAfterReload: draftANameAfterPub,
          draftAPersistedAfterReload: draftANameAfterPub === expectedRacePubName,
          publishedBNameAfterReload: pubBNameAfterPub,
          onlyBPublished: pubBNameAfterPub === expectedBPublishedName && pubAUnchanged,
        },
        raceHistoryOp: {
          expectedName: expectedRaceHistName,
          draftANameAfterReload: draftANameAfterHist,
          draftAPersistedAfterReload: draftANameAfterHist === expectedRaceHistName,
        },
        controlWaitConfirm: {
          expectedName: expectedControlName,
          saveConfirmed,
          saveStatusBeforeReload,
          draftANameAfterReload: draftANameAfterControl,
          draftAPersistedAfterReload: draftANameAfterControl === expectedControlName,
        },
      };
    }

    // -----------------------------------------------------------------------
    // V-H01.2 — Lifecycle: navigation, tray hide/reopen, UI close with confirmed vs pending draft
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H01.2')) {
      await navigateSpace(mainWin, 'Inicio', 'inicio');
      await navigateSpace(mainWin, 'Preparación', 'preparacion');
      await navigateSpace(mainWin, 'En vivo', 'en-vivo');
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      const navOk = true;

      // Edit & confirm draft, then hide BrowserWindow (tray simulation) and verify process stays alive
      const stSnap = (await directEngineFetch('/api/station/state')).json?.state;
      const ltName = stSnap.draftComponents['lower-third'].name;
      await clickButtonStrict(mainWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLT_H012');
      await openContentTab(mainWin);
      const trayDraftVal = 'A-TRAY-PRESERVED';
      await setInputValueStrict(mainWin, '#content-name', trayDraftVal);
      await sleep(450);
      await waitForSaveStatus(mainWin, 'Borrador guardado', 3000);

      mainWin.hide();
      await sleep(250);
      const visibleWhileHidden = mainWin.isVisible();
      const destroyedWhileHidden = mainWin.isDestroyed();
      const engineAliveWhileHidden = (await directEngineFetch('/api/station/health')).status === 200;

      mainWin.show();
      await sleep(250);
      const visibleAfterReopen = mainWin.isVisible();
      const valueAfterReopen = await mainWin.webContents.executeJavaScript(`document.querySelector('#content-name')?.value ?? null`);

      // UI-only close with CONFIRMED draft (create dedicated secondary window, edit, wait >450ms, destroy window)
      const confirmedWin = createAuditedWindow({ width: 1400, height: 900, show: false });
      await loadBootstrappedApp(confirmedWin);
      await navigateSpace(confirmedWin, 'Content Studio', 'content-studio');
      await clickButtonStrict(confirmedWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLT_ConfClose');
      await openContentTab(confirmedWin);
      const confirmedCloseVal = 'A-CONFIRMED-BEFORE-UICLOSE';
      await setInputValueStrict(confirmedWin, '#content-name', confirmedCloseVal);
      await sleep(500);
      await waitForSaveStatus(confirmedWin, 'Borrador guardado', 3000);
      confirmedWin.close();
      await sleep(200);
      const engineAfterConfClose = await directEngineFetch('/api/station/state');
      const confirmedEditPersistedInEngine = engineAfterConfClose.json?.state?.draftComponents?.['lower-third']?.content?.name === confirmedCloseVal;

      // UI-only close with PENDING (<350 ms) draft!
      const pendingWin = createAuditedWindow({ width: 1400, height: 900, show: false });
      await loadBootstrappedApp(pendingWin);
      await navigateSpace(pendingWin, 'Content Studio', 'content-studio');
      await clickButtonStrict(pendingWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLT_PendClose');
      await openContentTab(pendingWin);
      const pendingCloseVal = 'A-PENDING-80MS-BEFORE-UICLOSE';
      await setInputValueStrict(pendingWin, '#content-name', pendingCloseVal);
      await sleep(80); // Well before 350 ms saveTimer!
      pendingWin.close();
      await sleep(450);
      const engineHealthAfterUiClose = await directEngineFetch('/api/station/health');
      const engineAfterPendClose = await directEngineFetch('/api/station/state');
      const pendingEditPersistedInEngine = engineAfterPendClose.json?.state?.draftComponents?.['lower-third']?.content?.name === pendingCloseVal;

      report.cases.V_H01_2 = {
        executed: true,
        navigation: { ok: navOk, spacesVisited: ['inicio', 'preparacion', 'en-vivo', 'biblioteca', 'content-studio'] },
        trayHideAndReopen: {
          hiddenWithoutExit: !visibleWhileHidden && !destroyedWhileHidden && engineAliveWhileHidden,
          reopenedVisible: visibleAfterReopen,
          draftPreserved: valueAfterReopen === trayDraftVal,
        },
        uiCloseWithConfirmedDraft: {
          expectedName: confirmedCloseVal,
          actualInEngine: engineAfterConfClose.json?.state?.draftComponents?.['lower-third']?.content?.name ?? null,
          confirmedEditPersistedInEngine,
        },
        uiCloseWithPendingDraft: {
          expectedName: pendingCloseVal,
          actualInEngine: engineAfterPendClose.json?.state?.draftComponents?.['lower-third']?.content?.name ?? null,
          pendingEditPersistedInEngine,
          engineAliveAfterUiClose: engineHealthAfterUiClose.status === 200,
        },
      };
    }

    // -----------------------------------------------------------------------
    // V-H01.3 — Real 180 pointermove drag over 3 s on custom graphic in Content Studio
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H01.3')) {
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      const stSnap = (await directEngineFetch('/api/station/state')).json?.state;
      const customId = Object.keys(stSnap.draftCustomComponents)[0];
      const customName = stSnap.draftCustomComponents[customId].name;
      await clickButtonStrict(mainWin, customName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectCustom_H013');
      await sleep(200);

      const startHealth = (await directEngineFetch('/api/station/health')).json;
      const startRev = startHealth?.publishedRevision ?? 0;
      const ioSnapBefore = await fetch(`${APP_URL}/__om16a3_io_snapshot__`, { cache: 'no-store' }).then((r) => r.json()).then((j) => j.diskIo).catch(() => null);

      // Dispatch 180 real PointerEvents over 3 s on the actual movable canvas element,
      // counting generated vs processed DOM events and intercepting fetch PATCHes in-page.
      const dragRes = await mainWin.webContents.executeJavaScript(`
        (async () => {
          const target = document.querySelector('[title="Arrastrar el componente para moverlo"]');
          if (!target) throw new Error('Canvas drag element [title="Arrastrar el componente para moverlo"] not found');
          const rect = target.getBoundingClientRect();
          const startX = rect.left + Math.min(rect.width / 2, 40);
          const startY = rect.top + Math.min(rect.height / 2, 20);

          let processedMoves = 0;
          const moveCounter = () => { processedMoves += 1; };
          target.addEventListener('pointermove', moveCounter);

          let patchRequests = 0;
          let patch503 = 0;
          const origFetch = window.fetch;
          window.fetch = async (input, init) => {
            const url = typeof input === 'string' ? input : input?.url || '';
            const isStatePatch = url.includes('/api/station/state') && String(init?.method || 'GET').toUpperCase() === 'PATCH';
            if (isStatePatch) patchRequests += 1;
            const res = await origFetch(input, init);
            if (isStatePatch && res.status === 503) patch503 += 1;
            return res;
          };

          const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
          const steps = 180;
          const spacing = 3000 / steps;
          const t0 = performance.now();

          target.dispatchEvent(new PointerEvent('pointerdown', {
            bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: 1,
            clientX: startX, clientY: startY,
          }));
          for (let s = 1; s <= steps; s += 1) {
            const wait = (t0 + s * spacing) - performance.now();
            if (wait > 1) await sleepMs(wait);
            target.dispatchEvent(new PointerEvent('pointermove', {
              bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: 1,
              clientX: startX + s * 0.8, clientY: startY - s * 0.2,
            }));
          }
          target.dispatchEvent(new PointerEvent('pointerup', {
            bubbles: true, cancelable: true, pointerId: 1, button: 0, buttons: 0,
            clientX: startX + steps * 0.8, clientY: startY - steps * 0.2,
          }));
          const dispatchMs = Number((performance.now() - t0).toFixed(3));
          // Allow client SharedStation queue to drain
          await sleepMs(1500);
          window.fetch = origFetch;
          target.removeEventListener('pointermove', moveCounter);
          return {
            pointerEventsGenerated: steps,
            pointerEventsProcessedByApp: processedMoves,
            httpPatchRequests: patchRequests,
            http503Count: patch503,
            dispatchMs,
          };
        })()
      `);

      const endHealth = (await directEngineFetch('/api/station/health')).json;
      const confirmedRevisionsDelta = (endHealth?.publishedRevision ?? 0) - startRev;
      const ioSnapAfter = await fetch(`${APP_URL}/__om16a3_io_snapshot__`, { cache: 'no-store' }).then((r) => r.json()).then((j) => j.diskIo).catch(() => null);
      const isolatedDiskIo = (ioSnapBefore && ioSnapAfter)
        ? {
            instrumented: true,
            physicalAtomicWrites: (ioSnapAfter.totalPhysicalAtomicWrites ?? 0) - (ioSnapBefore.totalPhysicalAtomicWrites ?? 0),
            totalFsyncCalls: (ioSnapAfter.totalFsyncCalls ?? 0) - (ioSnapBefore.totalFsyncCalls ?? 0),
            fileFsyncCalls: (ioSnapAfter.totalFileFsyncCalls ?? 0) - (ioSnapBefore.totalFileFsyncCalls ?? 0),
            dirFsyncCalls: (ioSnapAfter.totalDirFsyncCalls ?? 0) - (ioSnapBefore.totalDirFsyncCalls ?? 0),
            bytesWritten: (ioSnapAfter.bytesWrittenTotal ?? 0) - (ioSnapBefore.bytesWrittenTotal ?? 0),
          }
        : null;

      report.cases.V_H01_3 = {
        executed: true,
        ...dragRes,
        confirmedRevisionsDelta,
        instrumentedPhysicalWrites: isolatedDiskIo?.physicalAtomicWrites ?? null,
        instrumentedFsyncTotalOps: isolatedDiskIo?.totalFsyncCalls ?? null,
        instrumentedFileFsyncOps: isolatedDiskIo?.fileFsyncCalls ?? null,
        instrumentedDirFsyncOps: isolatedDiskIo?.dirFsyncCalls ?? null,
        instrumentedBytesWrittenToDisk: isolatedDiskIo?.bytesWritten ?? null,
      };
    }

    // -----------------------------------------------------------------------
    // V-H01.4 — Two custom graphics of same type: Ctrl+Z / Ctrl+Y AND toolbar buttons
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H01.4')) {
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');

      const createCustomEditorial = async (name) => {
        await clickButtonStrict(mainWin, 'Nueva gráfica independiente', 'OpenNewCustomForm');
        await sleep(100);
        await setInputValueStrict(mainWin, 'input[placeholder*="Invitado especial"]', name);
        await mainWin.webContents.executeJavaScript(`
          (() => {
            const sel = document.querySelector('form select');
            if (!sel) throw new Error('Template select in new graphic form not found');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
            setter.call(sel, 'lower-third');
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          })()
        `);
        await clickButtonStrict(mainWin, '^Crear y editar$', 'SubmitNewCustom');
        await sleep(300);
      };

      const nameA = 'OM16A3_SAME_A';
      const nameB = 'OM16A3_SAME_B';
      await createCustomEditorial(nameA);
      await createCustomEditorial(nameB);

      // Select A, edit A's content name -> "EDIT-A-V1"
      await clickButtonStrict(mainWin, `^${nameA}`, 'SelectCustomA_H014');
      await openContentTab(mainWin);
      await setInputValueStrict(mainWin, '#content-name', 'EDIT-A-V1');
      await sleep(250);

      // Blur input so global Ctrl+Z listener applies (ContentStudioSpace.tsx:801 ignores INPUT focus)
      await mainWin.webContents.executeJavaScript(`document.activeElement?.blur?.()`);
      // Select B (B has NO edits yet!)
      await clickButtonStrict(mainWin, `^${nameB}`, 'SelectCustomB_H014');
      await sleep(150);
      await mainWin.webContents.executeJavaScript(`document.activeElement?.blur?.()`);

      const stateBeforeCtrlZ = (await directEngineFetch('/api/station/state')).json?.state;
      const entryA0 = Object.values(stateBeforeCtrlZ.draftCustomComponents).find((c) => c.name === nameA);
      const aHeadlineBefore = entryA0?.content?.name ?? null;

      // Press Ctrl+Z while B is selected (B has NO history -> MUST NOT mutate A!)
      await mainWin.webContents.executeJavaScript(`
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
      `);
      await sleep(300);
      const stateAfterCtrlZ = (await directEngineFetch('/api/station/state')).json?.state;
      const entryA1 = Object.values(stateAfterCtrlZ.draftCustomComponents).find((c) => c.name === nameA);
      const aHeadlineAfter = entryA1?.content?.name ?? null;
      const mutatedInstanceA = aHeadlineBefore !== aHeadlineAfter;

      // Restore A to EDIT-A-V1 so we can test B with its own history via BOTH buttons and Ctrl+Z/Ctrl+Y
      await clickButtonStrict(mainWin, `^${nameA}`, 'ReSelectA');
      await openContentTab(mainWin);
      await setInputValueStrict(mainWin, '#content-name', 'EDIT-A-V1');
      await sleep(250);

      // Now select B, edit B -> "EDIT-B-V1"
      await clickButtonStrict(mainWin, `^${nameB}`, 'ReSelectB');
      await openContentTab(mainWin);
      const bInitial = await mainWin.webContents.executeJavaScript(`document.querySelector('#content-name')?.value ?? ''`);
      await setInputValueStrict(mainWin, '#content-name', 'EDIT-B-V1');
      await sleep(250);

      // Test toolbar buttons: Deshacer -> Rehacer
      await clickButtonStrict(mainWin, '^Deshacer$', 'ToolbarUndo');
      await sleep(200);
      const bAfterBtnUndo = await mainWin.webContents.executeJavaScript(`document.querySelector('#content-name')?.value ?? ''`);
      await clickButtonStrict(mainWin, '^Rehacer$', 'ToolbarRedo');
      await sleep(200);
      const bAfterBtnRedo = await mainWin.webContents.executeJavaScript(`document.querySelector('#content-name')?.value ?? ''`);
      const stAfterBtns = (await directEngineFetch('/api/station/state')).json?.state;
      const aAfterBtns = Object.values(stAfterBtns.draftCustomComponents).find((c) => c.name === nameA)?.content?.name;
      const buttonsIsolated = bAfterBtnUndo === bInitial && bAfterBtnRedo === 'EDIT-B-V1' && aAfterBtns === 'EDIT-A-V1';

      // Test keyboard Ctrl+Z & Ctrl+Y on B
      await mainWin.webContents.executeJavaScript(`document.activeElement?.blur?.()`);
      await mainWin.webContents.executeJavaScript(`
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', code: 'KeyZ', ctrlKey: true, bubbles: true, cancelable: true }));
      `);
      await sleep(250);
      const bAfterKeyUndo = await mainWin.webContents.executeJavaScript(`document.querySelector('#content-name')?.value ?? ''`);
      await mainWin.webContents.executeJavaScript(`
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y', code: 'KeyY', ctrlKey: true, bubbles: true, cancelable: true }));
      `);
      await sleep(250);
      const bAfterKeyRedo = await mainWin.webContents.executeJavaScript(`document.querySelector('#content-name')?.value ?? ''`);
      const stAfterKeys = (await directEngineFetch('/api/station/state')).json?.state;
      const aAfterKeys = Object.values(stAfterKeys.draftCustomComponents).find((c) => c.name === nameA)?.content?.name;
      const keyboardOnBIsolated = bAfterKeyUndo === bInitial && bAfterKeyRedo === 'EDIT-B-V1' && aAfterKeys === 'EDIT-A-V1';

      report.cases.V_H01_4 = {
        executed: true,
        keyboardCtrlZOnBEmpty: {
          aHeadlineBefore,
          aHeadlineAfter,
          mutatedInstanceA,
        },
        buttonsUndoRedoOnB: {
          bInitial,
          bAfterBtnUndo,
          bAfterBtnRedo,
          aAfterBtns,
          isolatedProperly: buttonsIsolated,
        },
        keyboardUndoRedoOnB: {
          bAfterKeyUndo,
          bAfterKeyRedo,
          aAfterKeys,
          isolatedProperly: keyboardOnBIsolated,
        },
      };
    }

    // -----------------------------------------------------------------------
    // V-H01.5 — Real 409 from 2nd client + clicking UI «Reintentar» button
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H01.5')) {
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      await waitForSaveStatus(mainWin, 'Borrador guardado', 4000);

      const stBefore = (await directEngineFetch('/api/station/state')).json?.state;
      const ltName = stBefore.draftComponents['lower-third'].name;

      // Second client advances server revision directly behind the UI's back!
      const c2Patch = await directEngineFetch('/api/station/state', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ countdown: { ...stBefore.countdown, remainingSeconds: 222 } }),
      });
      if (c2Patch.status !== 200) throw new Error(`Second client PATCH failed: ${c2Patch.status}`);

      // UI edits lower-third -> 350 ms saveTimer fires -> real HTTP 409 -> Error de guardado + Reintentar button!
      await clickButtonStrict(mainWin, ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'SelectLT_H015');
      await openContentTab(mainWin);
      await setInputValueStrict(mainWin, '#content-name', 'LOCAL-UI-409');
      const errorShown = await waitForSaveStatus(mainWin, 'Error de guardado', 4000);
      const retryButtonFound = await waitForCondition(
        mainWin,
        `Boolean(Array.from(document.querySelectorAll('.studio-save-pill button')).find((b) => /Reintentar/i.test(b.textContent || '')))`,
        2000,
      );

      // Count HTTP calls when clicking UI «Reintentar»
      const retryOutcome = await mainWin.webContents.executeJavaScript(`
        (async () => {
          let calls = 0;
          const origFetch = window.fetch;
          window.fetch = async (input, init) => {
            calls += 1;
            return await origFetch(input, init);
          };
          const btn = Array.from(document.querySelectorAll('.studio-save-pill button')).find((b) => /Reintentar/i.test(b.textContent || ''));
          if (btn) btn.click();
          await new Promise((r) => setTimeout(r, 500));
          window.fetch = origFetch;
          const pillAfter = (document.querySelector('.studio-save-pill')?.textContent || '').replace(/\\s+/g, ' ').trim();
          return { httpCallsOnUiRetry: calls, pillAfter };
        })()
      `);

      const uiRetryButtonRecovered = retryOutcome.pillAfter.includes('Borrador guardado');
      // Reload clears conflict and recovers normal saves
      await reloadAppClean(mainWin);
      const stAfterReload = (await directEngineFetch('/api/station/state')).json?.state;

      report.cases.V_H01_5 = {
        executed: true,
        errorShown,
        retryButtonFound,
        httpCallsOnUiRetry: retryOutcome.httpCallsOnUiRetry,
        pillAfterRetry: retryOutcome.pillAfter,
        uiRetryButtonRecovered,
        remoteCountdownPreserved: stAfterReload?.countdown?.remainingSeconds === 222,
        stateAfterReloadRecovered: true,
      };
    }

    // -----------------------------------------------------------------------
    // UI Perf M1 — Window visibility × Mission Control visibility × OBS connection state
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('M1')) {
      const sampleCell = async (label, setupFn) => {
        await setupFn();
        // Warm 500ms then sample at 1 Hz
        await sleep(500);
        const samples = [];
        for (let s = 0; s < M1_UI_SECONDS; s += 1) {
          samples.push(collectAppMetricsByRole());
          await sleep(1000);
        }
        const avg = (role, field) => Number((samples.reduce((a, x) => a + x[role][field], 0) / samples.length).toFixed(3));
        return {
          label,
          seconds: M1_UI_SECONDS,
          windowVisible: mainWin.isVisible(),
          activeSpace: await mainWin.webContents.executeJavaScript(`document.querySelector('.om05b-shell')?.getAttribute('data-space') ?? null`),
          electronMain: { cpuAvgPercent: avg('electronMain', 'cpuPercent'), workingSetAvgMb: avg('electronMain', 'workingSetMb') },
          electronRenderer: { cpuAvgPercent: avg('electronRenderer', 'cpuPercent'), workingSetAvgMb: avg('electronRenderer', 'workingSetMb') },
          electronGpu: { cpuAvgPercent: avg('electronGpu', 'cpuPercent'), workingSetAvgMb: avg('electronGpu', 'workingSetMb') },
        };
      };

      const m1Cells = [];
      m1Cells.push(await sampleCell('window_visible__mission_control_visible__obs_simulated', async () => {
        mainWin.show();
        await navigateSpace(mainWin, 'Inicio', 'inicio');
      }));
      m1Cells.push(await sampleCell('window_visible__mission_control_hidden_studio__obs_simulated', async () => {
        mainWin.show();
        await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      }));
      m1Cells.push(await sampleCell('window_hidden_tray__mission_control_hidden__obs_simulated', async () => {
        mainWin.hide();
      }));
      mainWin.show();

      report.cases.uiPerfM1 = { executed: true, cells: m1Cells };
    }

    // -----------------------------------------------------------------------
    // UI Perf M2 — Real Content Studio input -> next rAF approximation (Standard vs Custom)
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('M2')) {
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      const stSnap = (await directEngineFetch('/api/station/state')).json?.state;
      const ltName = stSnap.draftComponents['lower-third'].name;
      const customId = Object.keys(stSnap.draftCustomComponents)[0];
      const customName = stSnap.draftCustomComponents[customId].name;

      const probeContentStudio = async (targetLabel, buttonRegex) => {
        await clickButtonStrict(mainWin, buttonRegex, `M2:${targetLabel}`);
        await openContentTab(mainWin);
        await sleep(450);
        return await mainWin.webContents.executeJavaScript(`
          (async () => {
            const input = document.getElementById('content-name');
            if (!input) throw new Error('#content-name not found in M2 UI probe');
            let patchCount = 0;
            const origFetch = window.fetch;
            window.fetch = async (inp, init) => {
              const u = typeof inp === 'string' ? inp : inp?.url || '';
              if (u.includes('/api/station/state') && String(init?.method || 'GET').toUpperCase() === 'PATCH') patchCount += 1;
              return await origFetch(inp, init);
            };
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            const rafDeltas = [];
            for (let i = 1; i <= 20; i += 1) {
              const t0 = performance.now();
              setter.call(input, 'UI M2 ' + ${JSON.stringify(targetLabel)} + ' #' + i);
              input.dispatchEvent(new Event('input', { bubbles: true }));
              await new Promise((r) => requestAnimationFrame(() => r()));
              rafDeltas.push(Number((performance.now() - t0).toFixed(3)));
              await new Promise((r) => setTimeout(r, 80));
            }
            await new Promise((r) => setTimeout(r, 500));
            window.fetch = origFetch;
            rafDeltas.sort((a, b) => a - b);
            const med = rafDeltas[Math.floor(rafDeltas.length / 2)];
            return {
              policySource: 'real_content_studio_ui',
              keystrokes: 20,
              httpPatchRequests: patchCount,
              inputToNextRafMedianMs: med,
              inputToNextRafMaxMs: rafDeltas[rafDeltas.length - 1],
              rafNote: 'requestAnimationFrame aproxima el siguiente cuadro de composición; no acredita presentación física en pantalla.',
            };
          })()
        `);
      };

      const standardUi = await probeContentStudio('standard', ltName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const customUi = await probeContentStudio('custom', customName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      report.cases.uiPerfM2 = { executed: true, standardUi, customUi };
    }

    // -----------------------------------------------------------------------
    // UI Perf M3 — Real Electron mount/unmount cycles (Content Studio <-> En vivo) + DOM & Overlay parity
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('M3')) {
      await reloadAppClean(mainWin);
      await overlayWin.loadURL(`${APP_URL}/?overlay=lower-third`);
      await sleep(300);

      let metricsCycle2 = null;
      let metricsCycle10 = null;
      let domNodesCycle2 = null;
      let domNodesCycle10 = null;

      for (let c = 1; c <= 10; c += 1) {
        await navigateSpace(mainWin, 'Content Studio', 'content-studio');
        await navigateSpace(mainWin, 'En vivo', 'en-vivo');
        if (c === 2) {
          metricsCycle2 = collectAppMetricsByRole();
          domNodesCycle2 = await mainWin.webContents.executeJavaScript(`document.querySelectorAll('*').length`);
        }
        if (c === 10) {
          metricsCycle10 = collectAppMetricsByRole();
          domNodesCycle10 = await mainWin.webContents.executeJavaScript(`document.querySelectorAll('*').length`);
        }
      }

      // Compare DOM representation in overlay window vs Content Studio preview
      await navigateSpace(mainWin, 'Content Studio', 'content-studio');
      const studioDomLayerCount = await mainWin.webContents.executeJavaScript(`document.querySelectorAll('[data-stdq-layer]').length`);
      const overlayDomLayerCount = await overlayWin.webContents.executeJavaScript(`document.querySelectorAll('[data-stdq-layer]').length`);

      report.cases.uiPerfM3 = {
        executed: true,
        cycles: 10,
        metricsCycle2,
        metricsCycle10,
        domNodesCycle2,
        domNodesCycle10,
        domRepresentationParity: {
          studioDomLayerCount,
          overlayDomLayerCount,
          note: 'Comprueba presencia de nodos DOM en ambas ventanas; la paridad visual en píxeles bajo OBS CEF físico es N/D.',
        },
      };
    }

    // -----------------------------------------------------------------------
    // H03.2 — Real Electron UI tag edit in Biblioteca when station=R2 and library=R1
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H03.2')) {
      const stBefore = (await directEngineFetch('/api/station/state')).json?.state;
      const baseEp = stBefore?.episode;
      if (!baseEp || !Array.isArray(baseEp.rundown) || baseEp.rundown.length < 3) {
        throw new Error('H03.2 UI requires an active episode with at least 3 rundown blocks');
      }
      const r1Ep = JSON.parse(JSON.stringify(baseEp));
      const r1Order = r1Ep.rundown.map((b) => b.id);
      // Seed library.json with stale R1
      const libSeedRes = await directEngineFetch('/api/station/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'episode.save', episode: r1Ep }),
      });
      if (libSeedRes.status !== 200) throw new Error(`H03.2 UI library seed failed: ${libSeedRes.status}`);

      // Advance station.json to R2 (swap blocks 1 & 2) without updating library.json
      const r2Rundown = [...r1Ep.rundown];
      const tmpB = r2Rundown[1];
      r2Rundown[1] = r2Rundown[2];
      r2Rundown[2] = tmpB;
      const r2Ep = { ...r1Ep, rundown: r2Rundown.map((b, idx) => ({ ...b, order: idx + 1 })) };
      const r2Order = r2Ep.rundown.map((b) => b.id);
      const stSeedRes = await directEngineFetch('/api/station/state', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ episode: r2Ep }),
      });
      if (stSeedRes.status !== 200) throw new Error(`H03.2 UI station R2 seed failed: ${stSeedRes.status}`);

      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      const formReady = await waitForCondition(
        mainWin,
        `Array.from(document.querySelectorAll('label')).some(l => /Etiquetas/i.test(l.textContent || '') && l.querySelector('input'))`,
        10_000,
      );
      if (!formReady) throw new Error('H03.2 UI: Biblioteca episode tags input did not render');

      const uiTag = 'UI-Tag-H032';
      const clickTrace = await mainWin.webContents.executeJavaScript(`
        (async () => {
          const reqs = [];
          const origFetch = window.fetch;
          window.fetch = async (inp, init) => {
            const url = typeof inp === 'string' ? inp : (inp && inp.url) || '';
            const method = String((init && init.method) || 'GET').toUpperCase();
            const res = await origFetch(inp, init);
            if (url.includes('/api/station/state') || url.includes('/api/station/library')) {
              reqs.push({ url, method, status: res.status });
            }
            return res;
          };
          try {
            const label = Array.from(document.querySelectorAll('label')).find(l => /Etiquetas\\s*\\(separadas por coma\\)/i.test(l.textContent || ''));
            const input = label && label.querySelector('input');
            if (!input) throw new Error('Etiquetas input not found');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            const prevVal = input.value || '';
            const nextVal = prevVal ? (prevVal + ', ${uiTag}') : '${uiTag}';
            setter.call(input, nextVal);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 80));
            const saveBtn = Array.from(document.querySelectorAll('button')).find(b => /Guardar cambios/i.test((b.textContent || '').trim()));
            if (!saveBtn || saveBtn.disabled) throw new Error('Guardar cambios button missing or disabled');
            saveBtn.click();
            const deadline = Date.now() + 6000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 60));
              if (!saveBtn.disabled && reqs.length > 0) break;
            }
            await new Promise(r => setTimeout(r, 250));
            const toasts = Array.from(document.querySelectorAll('[role="status"], [role="alert"], .toast, [data-toast]'))
              .map(el => (el.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter(Boolean);
            const bodySnippet = (document.body.textContent || '').replace(/\\s+/g, ' ');
            const sawSuccess = /Datos del episodio guardados/i.test(bodySnippet);
            const sawError = /Operación no completada|No se pudo guardar|Conflicto/i.test(bodySnippet);
            return { reqs, toasts, sawSuccess, sawError, inputValueAfter: input.value };
          } finally {
            window.fetch = origFetch;
          }
        })()
      `);

      // Reload app cleanly and verify persisted state in BOTH stores
      await reloadAppClean(mainWin);
      const stAfter = (await directEngineFetch('/api/station/state')).json?.state?.episode;
      const libAfter = (await directEngineFetch('/api/station/library')).json?.library?.episodes?.find((e) => e.id === r2Ep.id);
      const stOrderAfter = (stAfter?.rundown || []).map((b) => b.id);
      const libOrderAfter = (libAfter?.rundown || []).map((b) => b.id);
      const stationPreservedR2 = JSON.stringify(stOrderAfter) === JSON.stringify(r2Order);
      const libraryPreservedR2 = JSON.stringify(libOrderAfter) === JSON.stringify(r2Order);
      const tagPersistedBoth = Boolean(stAfter?.tags?.includes(uiTag) && libAfter?.tags?.includes(uiTag));
      const writeReqs = (clickTrace.reqs || []).filter((r) => r.method === 'PATCH' || r.method === 'POST');

      report.cases.H03_2 = {
        executed: true,
        r1Order: r1Order.slice(0, 4),
        r2Order: r2Order.slice(0, 4),
        stationOrderAfter: stOrderAfter.slice(0, 4),
        libraryOrderAfter: libOrderAfter.slice(0, 4),
        stationPreservedR2,
        libraryPreservedR2,
        tagPersistedBoth,
        writeRequestsOnSingleClick: writeReqs.length,
        requests: clickTrace.reqs,
        sawSuccess: clickTrace.sawSuccess,
        sawError: clickTrace.sawError,
        toasts: clickTrace.toasts,
        passed: stationPreservedR2 && libraryPreservedR2 && tagPersistedBoth,
      };
    }

    // -----------------------------------------------------------------------
    // H03.1 — Real Electron UI save failure (503 via proxy) -> visible alert, no false success, draft preserved, retry recovers
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H03.1')) {
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      const formReady = await waitForCondition(
        mainWin,
        `Array.from(document.querySelectorAll('label')).some(l => /Etiquetas/i.test(l.textContent || '') && l.querySelector('input'))`,
        10_000,
      );
      if (!formReady) throw new Error('H03.1 UI: Biblioteca episode tags input did not render');

      // Arm proxy 503 on next PATCH /api/station/state write (detects legacy false-success + silent divergence!)
      await fetch(`${APP_URL}/__om16a3_fault__`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          active: true,
          count: 1,
          routes: ['/api/station/state'],
          methods: ['PATCH'],
          status: 503,
          body: { code: 'PERMISSION_DENIED', error: 'Fallo 503 simulado en estación' },
          label: 'H031_UI_STATION_503',
        }),
      });

      const retryTag = 'UI-Retry-H031';
      const failStep = await mainWin.webContents.executeJavaScript(`
        (async () => {
          const reqs = [];
          const origFetch = window.fetch;
          window.fetch = async (inp, init) => {
            const url = typeof inp === 'string' ? inp : (inp && inp.url) || '';
            const method = String((init && init.method) || 'GET').toUpperCase();
            const res = await origFetch(inp, init);
            if (url.includes('/api/station/state') || url.includes('/api/station/library')) {
              reqs.push({ url, method, status: res.status });
            }
            return res;
          };
          try {
            const label = Array.from(document.querySelectorAll('label')).find(l => /Etiquetas\\s*\\(separadas por coma\\)/i.test(l.textContent || ''));
            const input = label && label.querySelector('input');
            if (!input) throw new Error('Etiquetas input not found');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            const prevVal = input.value || '';
            const nextVal = prevVal ? (prevVal + ', ${retryTag}') : '${retryTag}';
            setter.call(input, nextVal);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            await new Promise(r => setTimeout(r, 80));
            const saveBtn = Array.from(document.querySelectorAll('button')).find(b => /Guardar cambios/i.test((b.textContent || '').trim()));
            if (!saveBtn || saveBtn.disabled) throw new Error('Guardar cambios button missing or disabled');
            saveBtn.click();
            const deadline = Date.now() + 6000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 60));
              if (!saveBtn.disabled && reqs.length > 0) break;
            }
            await new Promise(r => setTimeout(r, 250));
            const bodyText = (document.body.textContent || '').replace(/\\s+/g, ' ');
            const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
              .map(el => (el.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter(Boolean);
            const sawError = /Fallo 503|Operación no completada|No se pudo guardar|Error al guardar/i.test(bodyText);
            const sawFalseSuccess = /Datos del episodio guardados/i.test(bodyText);
            const draftPreserved = (input.value || '').includes('${retryTag}');
            return { reqs, alerts, sawError, sawFalseSuccess, draftPreserved, inputValue: input.value };
          } finally {
            window.fetch = origFetch;
          }
        })()
      `);

      // Disarm proxy fault and check whether station and library stayed coherent on failure
      await fetch(`${APP_URL}/__om16a3_fault__`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: false }),
      });
      const stAfterFail = (await directEngineFetch('/api/station/state')).json?.state?.episode;
      const libAfterFail = (await directEngineFetch('/api/station/library')).json?.library?.episodes?.find((e) => e.id === stAfterFail?.id);
      const divergedOnFail = Boolean(stAfterFail?.tags?.includes(retryTag)) !== Boolean(libAfterFail?.tags?.includes(retryTag));

      // Retry save via UI button ("Reintentar" or "Guardar cambios")
      const retryStep = await mainWin.webContents.executeJavaScript(`
        (async () => {
          const reqs = [];
          const origFetch = window.fetch;
          window.fetch = async (inp, init) => {
            const url = typeof inp === 'string' ? inp : (inp && inp.url) || '';
            const method = String((init && init.method) || 'GET').toUpperCase();
            const res = await origFetch(inp, init);
            if (url.includes('/api/station/state') || url.includes('/api/station/library')) {
              reqs.push({ url, method, status: res.status });
            }
            return res;
          };
          try {
            const retryBtn = Array.from(document.querySelectorAll('button')).find(b => /Reintentar/i.test((b.textContent || '').trim()) && !b.disabled)
              || Array.from(document.querySelectorAll('button')).find(b => /Guardar cambios/i.test((b.textContent || '').trim()) && !b.disabled);
            if (!retryBtn) return { clicked: false, reqs };
            retryBtn.click();
            const deadline = Date.now() + 6000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 60));
              if (!retryBtn.disabled && reqs.length > 0) break;
            }
            await new Promise(r => setTimeout(r, 250));
            return { clicked: true, label: (retryBtn.textContent || '').trim(), reqs };
          } finally {
            window.fetch = origFetch;
          }
        })()
      `);

      await reloadAppClean(mainWin);
      const stAfterRetry = (await directEngineFetch('/api/station/state')).json?.state?.episode;
      const libAfterRetry = (await directEngineFetch('/api/station/library')).json?.library?.episodes?.find((e) => e.id === stAfterRetry?.id);
      const recoveredBoth = Boolean(stAfterRetry?.tags?.includes(retryTag) && libAfterRetry?.tags?.includes(retryTag));

      report.cases.H03_1 = {
        executed: true,
        failStep,
        divergedOnFail,
        retryStep,
        recoveredBoth,
        passed: failStep.sawError && !failStep.sawFalseSuccess && failStep.draftPreserved && !divergedOnFail && recoveredBoth,
      };
    }

    // -----------------------------------------------------------------------
    // H03.R1 — Real Electron UI: stale-list activation (B1 held while server has B2) & deleted episode protection
    // -----------------------------------------------------------------------
    if (SCENARIOS.includes('H03.R1')) {
      const curStateEp = (await directEngineFetch('/api/station/state')).json?.state?.episode;
      if (!curStateEp?.id) throw new Error('H03.R1 UI: active episode missing');

      const epB1 = {
        ...JSON.parse(JSON.stringify(curStateEp)),
        id: 'ep-ui-r13-b',
        number: 91,
        title: 'Episodio B1 Antiguo',
        subtitle: 'Sub B1',
        tags: ['ui-b1'],
        rundown: (curStateEp.rundown || []).map((b, idx) =>
          idx === 0
            ? { ...b, id: 'blk-ui-b-1', title: 'Bloque B1 Inicial', durationSeconds: 300, notes: 'Nota B1' }
            : { ...b, id: `blk-ui-b-${idx + 1}` },
        ),
      };
      const epB2 = {
        ...JSON.parse(JSON.stringify(epB1)),
        title: 'Episodio B2 Vigente',
        subtitle: 'Sub B2',
        tags: ['ui-b2'],
        rundown: epB1.rundown.map((b, idx) =>
          idx === 0 ? { ...b, title: 'Bloque B2 Actualizado', durationSeconds: 777, notes: 'Nota B2' } : b,
        ),
      };
      const epC = {
        ...JSON.parse(JSON.stringify(curStateEp)),
        id: 'ep-ui-r13-c',
        number: 92,
        title: 'Episodio C Eliminable',
        subtitle: 'Sub C',
        tags: ['ui-c'],
      };

      const seedB1 = await directEngineFetch('/api/station/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'episode.save', episode: epB1 }),
      });
      const seedC = await directEngineFetch('/api/station/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'episode.save', episode: epC }),
      });
      if (seedB1.status !== 200 || seedC.status !== 200) {
        throw new Error(`H03.R1 UI seed failed: B1=${seedB1.status} C=${seedC.status}`);
      }

      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      const listReady = await waitForCondition(
        mainWin,
        `Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').includes('Episodio B1 Antiguo'))`,
        10_000,
      );
      if (!listReady) throw new Error('H03.R1 UI: Episodio B1 Antiguo not rendered in Biblioteca');

      // Advance B1 -> B2 directly in server catalog while Biblioteca holds stale B1!
      const saveB2 = await directEngineFetch('/api/station/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'episode.save', episode: epB2 }),
      });
      if (saveB2.status !== 200) throw new Error(`H03.R1 UI B2 update failed: ${saveB2.status}`);

      // Select stale B1 in Biblioteca and click "Activar episodio" WITHOUT refreshing
      const staleActivate = await mainWin.webContents.executeJavaScript(`
        (async () => {
          const reqs = [];
          const origFetch = window.fetch;
          window.fetch = async (inp, init) => {
            const url = typeof inp === 'string' ? inp : (inp && inp.url) || '';
            const method = String((init && init.method) || 'GET').toUpperCase();
            const res = await origFetch(inp, init);
            if (url.includes('/api/station/state') || url.includes('/api/station/library')) {
              reqs.push({ url, method, status: res.status });
            }
            return res;
          };
          try {
            const bBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes('Episodio B1 Antiguo'));
            if (!bBtn) throw new Error('B1 list item not found');
            bBtn.click();
            await new Promise(r => setTimeout(r, 120));
            const actBtn = Array.from(document.querySelectorAll('button')).find(b => /Activar episodio/i.test((b.textContent || '').trim()) && !b.disabled);
            if (!actBtn) throw new Error('Activar episodio button missing or disabled');
            actBtn.click();
            const deadline = Date.now() + 6000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 60));
              if (reqs.some(r => r.method === 'PATCH' || r.method === 'POST')) break;
            }
            await new Promise(r => setTimeout(r, 300));
            const bodyText = (document.body.textContent || '').replace(/\\s+/g, ' ');
            const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
              .map(el => (el.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter(Boolean);
            return {
              reqs,
              alerts,
              uiShowsB2Title: bodyText.includes('Episodio B2 Vigente'),
              sawConflictOrError: /Conflicto|No se pudo activar|actualiz/i.test(bodyText),
            };
          } finally {
            window.fetch = origFetch;
          }
        })()
      `);

      await reloadAppClean(mainWin);
      const stAfterB = (await directEngineFetch('/api/station/state')).json?.state?.episode;
      const libAfterB = (await directEngineFetch('/api/station/library')).json?.library?.episodes?.find((e) => e.id === epB2.id);
      const b2PreservedInLib = Boolean(
        libAfterB?.title === 'Episodio B2 Vigente'
        && libAfterB?.rundown?.[0]?.title === 'Bloque B2 Actualizado'
        && libAfterB?.rundown?.[0]?.durationSeconds === 777,
      );
      const b2ActivatedCleanly = Boolean(
        stAfterB?.id === epB2.id
        && stAfterB?.title === 'Episodio B2 Vigente'
        && stAfterB?.rundown?.[0]?.title === 'Bloque B2 Actualizado'
        && stAfterB?.rundown?.[0]?.durationSeconds === 777,
      );
      const b2ProtectedByConflict = Boolean(
        stAfterB?.id === curStateEp.id && b2PreservedInLib && staleActivate.sawConflictOrError,
      );
      const staleListSafe = b2PreservedInLib && (b2ActivatedCleanly || b2ProtectedByConflict);

      // Now open Biblioteca while C is listed, delete C directly on server, and click Activar episodio on stale C
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      const cReady = await waitForCondition(
        mainWin,
        `Array.from(document.querySelectorAll('button')).some(b => (b.textContent || '').includes('Episodio C Eliminable'))`,
        10_000,
      );
      if (!cReady) throw new Error('H03.R1 UI: Episodio C Eliminable not rendered in Biblioteca');
      const delC = await directEngineFetch('/api/station/library', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'episode.delete', id: epC.id }),
      });
      if (delC.status !== 200) throw new Error(`H03.R1 UI delete C failed: ${delC.status}`);

      const deletedActivate = await mainWin.webContents.executeJavaScript(`
        (async () => {
          const reqs = [];
          const origFetch = window.fetch;
          window.fetch = async (inp, init) => {
            const url = typeof inp === 'string' ? inp : (inp && inp.url) || '';
            const method = String((init && init.method) || 'GET').toUpperCase();
            const res = await origFetch(inp, init);
            if (url.includes('/api/station/state') || url.includes('/api/station/library')) {
              reqs.push({ url, method, status: res.status });
            }
            return res;
          };
          try {
            const cBtn = Array.from(document.querySelectorAll('button')).find(b => (b.textContent || '').includes('Episodio C Eliminable'));
            if (!cBtn) throw new Error('C list item not found');
            cBtn.click();
            await new Promise(r => setTimeout(r, 120));
            const actBtn = Array.from(document.querySelectorAll('button')).find(b => /Activar episodio/i.test((b.textContent || '').trim()) && !b.disabled);
            if (!actBtn) throw new Error('Activar episodio button missing for C');
            actBtn.click();
            const deadline = Date.now() + 6000;
            while (Date.now() < deadline) {
              await new Promise(r => setTimeout(r, 60));
              if (reqs.some(r => r.method === 'PATCH' || r.method === 'POST')) break;
            }
            await new Promise(r => setTimeout(r, 300));
            const bodyText = (document.body.textContent || '').replace(/\\s+/g, ' ');
            const alerts = Array.from(document.querySelectorAll('[role="alert"]'))
              .map(el => (el.textContent || '').replace(/\\s+/g, ' ').trim())
              .filter(Boolean);
            return {
              reqs,
              alerts,
              sawError: /No se pudo activar|no existe|eliminado|Operación no completada/i.test(bodyText),
              sawFalseActivateSuccess: /Episodio activo:\\s*Episodio C Eliminable/i.test(bodyText),
            };
          } finally {
            window.fetch = origFetch;
          }
        })()
      `);

      const stAfterDelC = (await directEngineFetch('/api/station/state')).json?.state?.episode;
      const libAfterDelC = (await directEngineFetch('/api/station/library')).json?.library?.episodes || [];
      const cNotResurrected = !libAfterDelC.some((e) => e.id === epC.id) && stAfterDelC?.id !== epC.id;
      const deletedTargetSafe = cNotResurrected && deletedActivate.sawError && !deletedActivate.sawFalseActivateSuccess;

      report.cases.H03_R1 = {
        executed: true,
        staleActivate,
        b2PreservedInLib,
        b2ActivatedCleanly,
        b2ProtectedByConflict,
        staleListSafe,
        deletedActivate,
        cNotResurrected,
        deletedTargetSafe,
        passed: staleListSafe && deletedTargetSafe,
      };
    }

    if (SCENARIOS.includes('H03.3')) {
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      const exercise = require('./lib/episodeActions.cjs');
      const run = await mainWin.webContents.executeJavaScript(`(${exercise.toString()})()`);
      if (run.error) throw new Error(run.error);
      report.cases.H03_3 = run;
      await reloadAppClean(mainWin);
      await navigateSpace(mainWin, 'Biblioteca', 'biblioteca');
      run.reload = await waitForCondition(mainWin,
        `Array.from(document.querySelectorAll('.lib-episodes button')).some(b =>
          b.textContent.includes('ACTIVO') && Array.from(b.querySelectorAll('div')).some(d =>
            d.textContent.trim() === ${JSON.stringify(run.final.episode.title)}))`,
        8000);
    }

    // Collect renderer errors recorded during execution
    const collectedPageErrors = await mainWin.webContents.executeJavaScript(`window.__OM16A3_ERRORS__ || []`);
    pageErrors.push(...collectedPageErrors);

    if (navigationFailures.length > 0 || rendererCrashes.length > 0) {
      throw new Error(`Navigation/renderer failure observed: nav=${JSON.stringify(navigationFailures)} crash=${JSON.stringify(rendererCrashes)}`);
    }
    if (securityAudit.blockedConnections.length > 0) {
      throw new Error(`Unexpected foreign/blocked connection attempted by app: ${JSON.stringify(securityAudit.blockedConnections)}`);
    }

    report.ok = true;
    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
  } catch (err) {
    report.ok = false;
    report.fatalError = err instanceof Error ? { message: err.message, stack: err.stack } : String(err);
    try {
      fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
    } catch { /* ignore */ }
    console.error('OM16A3_ELECTRON_DRIVER_FAILED:', report.fatalError);
    if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy();
    if (mainWin && !mainWin.isDestroyed()) mainWin.destroy();
    app.exit(2);
    return;
  }

  if (overlayWin && !overlayWin.isDestroyed()) overlayWin.destroy();
  if (mainWin && !mainWin.isDestroyed()) mainWin.destroy();
  app.exit(0);
}).catch((err) => {
  console.error('OM16A3_ELECTRON_DRIVER_FATAL:', err);
  app.exit(2);
});

function winOr(w) { return w; }
