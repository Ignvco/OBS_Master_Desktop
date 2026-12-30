/**
 * OBS MASTER V10 — OM-16A.2 Sandboxed Electron 45.8.1 UI + Overlay Characterization Driver.
 *
 * Ready to execute automatically whenever Node 24.22.3 + `npm ci` + `npm run build` +
 * `npm run desktop:server` have produced `dist/`, `desktop-app/compiled/`, and
 * `desktop-app/node_modules/.bin/electron`.
 *
 * Security & isolation invariants:
 * - Preserves `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, `webSecurity: true`.
 * - Dedicated `OBS_MASTER_USER_DATA` and ephemeral `OBS_MASTER_ENGINE_PORT` via env vars.
 * - Blocks all non-loopback requests in `session.defaultSession.webRequest.onBeforeRequest`.
 * - Never touches real OBS Studio, real credentials, or user AppData.
 */
'use strict';

const { app, BrowserWindow, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const APP_URL = process.env.OM16A2_APP_URL;
const OBS_PORT = Number(process.env.OM16A2_OBS_PORT || 0);
const USER_DATA_DIR = process.env.OBS_MASTER_USER_DATA;
const OUT_FILE = process.env.OM16A2_UI_OUT_FILE;

if (!APP_URL || !USER_DATA_DIR || !OUT_FILE) {
  console.error('Missing required OM16A2_APP_URL, OBS_MASTER_USER_DATA, or OM16A2_UI_OUT_FILE');
  process.exit(2);
}

app.setPath('userData', USER_DATA_DIR);
app.on('window-all-closed', (e) => e.preventDefault());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  const blockedExternal = [];
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    try {
      const u = new URL(details.url);
      if (['data:', 'blob:', 'devtools:'].includes(u.protocol)) return callback({});
      if (['127.0.0.1', 'localhost', '::1'].includes(u.hostname)) return callback({});
      blockedExternal.push(details.url);
      return callback({ cancel: true });
    } catch {
      return callback({ cancel: true });
    }
  });

  const mainWin = new BrowserWindow({
    show: false,
    width: 1540,
    height: 940,
    backgroundColor: '#090A0D',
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

  const clickButton = async (pattern) => mainWin.webContents.executeJavaScript(`
    (() => {
      const re = new RegExp(${JSON.stringify(pattern)}, 'i');
      const btn = Array.from(document.querySelectorAll('button')).find((b) =>
        re.test((b.textContent || '').replace(/\\s+/g, ' ').trim())
        || re.test((b.getAttribute('aria-label') || '').trim())
      );
      if (!btn || btn.disabled) return { clicked: false, found: Boolean(btn), disabled: Boolean(btn?.disabled) };
      btn.click();
      return { clicked: true, found: true, disabled: false };
    })()
  `);

  const report = {
    executedAtUtc: new Date().toISOString(),
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    blockedExternal,
    cases: {},
  };

  try {
    await mainWin.loadURL(APP_URL);
    await overlayWin.loadURL(`${APP_URL}/?overlay=lower-third`);
    if (OBS_PORT > 0) {
      await mainWin.webContents.executeJavaScript(`
        localStorage.setItem('stdq_obs_connection_config', JSON.stringify({
          host: '127.0.0.1', port: ${OBS_PORT}, autoConnect: true, useSsl: false, password: ''
        }));
      `);
      await mainWin.loadURL(APP_URL);
    }
    await sleep(800);

    // UI probe: navigate to Content Studio and measure input -> next rAF approximation
    const navStudio = await clickButton('^Content Studio$');
    await sleep(600);
    await clickButton('^Contenido$');
    await sleep(300);

    const rafProbe = await mainWin.webContents.executeJavaScript(`
      (async () => {
        const input = document.getElementById('content-name');
        if (!input) return { ok: false, reason: 'input #content-name not found' };
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        const deltas = [];
        for (let i = 1; i <= 10; i += 1) {
          const t0 = performance.now();
          setter.call(input, 'UI Probe ' + i);
          input.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => requestAnimationFrame(() => r()));
          deltas.push(Number((performance.now() - t0).toFixed(3)));
        }
        return { ok: true, inputToNextRafSamplesMs: deltas };
      })()
    `);

    report.cases.uiBootAndStudioProbe = {
      navStudio,
      rafProbe,
      processMetrics: app.getAppMetrics().map((m) => ({
        type: m.type,
        cpuPercent: m.cpu?.percentCPUUsage ?? null,
        workingSetKb: m.memory?.workingSetSize ?? null,
      })),
    };

    fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8');
  } finally {
    overlayWin.destroy();
    mainWin.destroy();
    app.exit(0);
  }
}).catch((err) => {
  console.error('OM16A2_ELECTRON_DRIVER_FATAL:', err);
  app.exit(1);
});
