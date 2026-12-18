// OBS MASTER — production desktop entrypoint (Fase 03 + Fase 08: XFCE tray fallback & powerMonitor safety).
const { app, BrowserWindow, Menu, Tray, dialog, shell, nativeImage, session, screen, ipcMain, safeStorage, powerMonitor } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { ensureGraphicsEngine, requestEngineShutdown } = require('./engineClient.cjs');
const { createCredentialVault } = require('./credentialStore.cjs');
const { createHostTelemetryCollector } = require('./hostTelemetry.cjs');
const {
  reapOrphanedFrontendHelpers,
  writeFrontendSession,
  clearFrontendSession,
} = require('./frontendProcessGuard.cjs');

const DATA_DIR_NAME = 'STDQ OBS Master';
const APP_ID = 'cl.sitedijeraque.obsmaster';
const PORT = Number(process.env.OBS_MASTER_ENGINE_PORT || 3000);
let mainWindow;
let tray;
let trayAvailable = false;
let runtimeDir = '';
let credentialVault = null;
let explicitQuit = false;
let resizeTimer;
let rendererRecoveries = 0;

const WINDOW_STATE = () => path.join(app.getPath('userData'), 'window-state.json');

function storedWindowBounds() {
  try {
    const bounds = JSON.parse(fs.readFileSync(WINDOW_STATE(), 'utf8'));
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return {};
    if (bounds.width < 1024 || bounds.height < 680 || bounds.width > 8000 || bounds.height > 5000) return {};
    const visible = screen.getAllDisplays().some(d => {
      const r = d.workArea;
      return bounds.x < r.x + r.width - 160 && bounds.x + bounds.width > r.x + 160
        && bounds.y < r.y + r.height - 100 && bounds.y + bounds.height > r.y + 100;
    });
    return visible ? bounds : {};
  } catch { return {}; }
}

function saveBounds() {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized() || mainWindow.isMaximized()) return;
  try {
    fs.writeFileSync(WINDOW_STATE(), JSON.stringify(mainWindow.getBounds()), { mode: 0o600 });
  } catch { /* Non-critical preference. */ }
}

/** Exits ONLY the Electron Control UI; the independent Graphics Engine stays online for OBS. */
function requestUiExit() {
  if (explicitQuit) return;
  const choice = dialog.showMessageBoxSync({
    type: 'question',
    title: 'Cerrar interfaz de OBS MASTER',
    message: 'Se cerrará la ventana de control. El motor gráfico permanecerá activo.',
    detail: 'Las fuentes de navegador de OBS continuarán recibiendo las gráficas publicadas. Para detener también el motor gráfico utiliza "Detener motor gráfico" desde la bandeja.',
    buttons: ['Cancelar', 'Cerrar solo interfaz'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (choice === 1) {
    explicitQuit = true;
    app.quit();
  }
}

/** Separate explicit operator action to shut down the independent Graphics Engine. */
async function requestEngineStopAndExit() {
  if (explicitQuit) return;
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    title: 'Detener motor gráfico de OBS MASTER',
    message: 'Detener el motor gráfico interrumpirá el servidor local de gráficas para OBS.',
    detail: 'Utiliza esta opción únicamente cuando no estés transmitiendo al aire. Las Browser Sources ya cargadas conservarán su último estado en caché pero no recibirán nuevas actualizaciones.',
    buttons: ['Cancelar', 'Detener motor y salir'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (choice === 1) {
    try {
      await requestEngineShutdown({ port: PORT, dataDir: runtimeDir });
    } catch { /* Engine may already be stopped */ }
    explicitQuit = true;
    app.quit();
  }
}

function showWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'SI TE DIJERA QUE? — OBS MASTER V5.0',
    width: 1540, height: 940, minWidth: 1024, minHeight: 680,
    ...storedWindowBounds(),
    backgroundColor: '#090A0D', show: false, autoHideMenuBar: true,
    icon: path.join(__dirname, 'assets', 'icon.png'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      devTools: false,
      preload: path.join(__dirname, 'preload.cjs'),
      // Minimal sandboxed preload exposes ONLY purpose-bound OBS credential IPC (no Node APIs, no plaintext decrypt).
    },
  });
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(saveBounds, 600); });
  mainWindow.on('move', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(saveBounds, 600); });
  mainWindow.webContents.on('render-process-gone', (_event, _details) => {
    if (explicitQuit) return;
    // The independent Graphics Engine stays online regardless of renderer crashes.
    if (rendererRecoveries++ < 2) {
      setTimeout(() => { if (!mainWindow.isDestroyed()) mainWindow.reload(); }, 1000);
    } else {
      dialog.showErrorBox('Interfaz interrumpida', 'La interfaz dejó de responder. El motor gráfico independiente continúa activo. Puedes reabrir OBS MASTER cuando no estés al aire.');
    }
  });
  mainWindow.on('close', e => {
    if (!explicitQuit) {
      e.preventDefault();
      // 08.6 XFCE fallback: if no system tray is available, never trap the operator with an unreachable hidden window.
      if (trayAvailable) {
        mainWindow.hide();
      } else {
        requestUiExit();
      }
    }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) {
      const result = dialog.showMessageBoxSync(mainWindow, {
        type: 'question', title: 'Abrir sitio externo',
        message: '¿Abrir este enlace fuera de OBS MASTER?', detail: url.slice(0, 250),
        buttons: ['Cancelar', 'Abrir enlace'], defaultId: 0, cancelId: 0,
      });
      if (result === 1) shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${PORT}/`)) e.preventDefault();
  });
  mainWindow.loadURL(`http://127.0.0.1:${PORT}/`);
}

function installApplicationMenuFallback() {
  // 08.6 XFCE accessibility: Alt menu bar provides window restore & safe exit even without a system tray.
  const menu = Menu.buildFromTemplate([
    {
      label: 'OBS MASTER',
      submenu: [
        { label: 'Mostrar ventana principal', click: showWindow },
        { label: 'Abrir carpeta de datos', click: () => shell.openPath(path.join(app.getPath('userData'), '.stdq-runtime')) },
        { type: 'separator' },
        { label: 'Cerrar solo interfaz (mantiene gráficas activas)', accelerator: 'CmdOrCtrl+Q', click: requestUiExit },
        { label: 'Detener motor gráfico (detiene overlays OBS)', click: () => { void requestEngineStopAndExit(); } },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);
}

function registerPassivePowerSessionHooks() {
  // 08.19 Power & Session Safety: strictly observational; NEVER auto-start streams or replay critical commands on resume.
  if (!powerMonitor || typeof powerMonitor.on !== 'function') return;
  powerMonitor.on('resume', () => {
    // No automatic OBS mutations; Broadcast Guardian requires explicit fresh reconciliation.
  });
  powerMonitor.on('unlock-screen', () => {
    // Independent Graphics Engine continues uninterrupted across screen locks.
  });
}

function createTray() {
  if (process.env.OBS_MASTER_NO_TRAY === '1') {
    trayAvailable = false;
    return;
  }
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.png');
    tray = new Tray(nativeImage.createFromPath(iconPath));
    tray.setToolTip('OBS MASTER · Motor gráfico independiente activo');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Abrir OBS MASTER', click: showWindow },
      { label: 'Abrir carpeta de datos', click: () => shell.openPath(path.join(app.getPath('userData'), '.stdq-runtime')) },
      { type: 'separator' },
      { label: 'Cerrar interfaz (mantiene gráficas activas)', click: requestUiExit },
      { label: 'Detener motor gráfico (detiene overlays OBS)', click: () => { void requestEngineStopAndExit(); } },
    ]));
    tray.on('double-click', showWindow);
    trayAvailable = true;
  } catch {
    trayAvailable = false;
  }
}

// Use a stable data location before the Chromium profile/session initializes.
const appDataFolder = process.env.OBS_MASTER_USER_DATA
  ? path.resolve(process.env.OBS_MASTER_USER_DATA)
  : path.join(app.getPath('appData'), DATA_DIR_NAME);
fs.mkdirSync(appDataFolder, { recursive: true });
app.setPath('userData', appDataFolder);
app.setAppUserModelId(APP_ID);

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) app.quit();
else {
  app.on('second-instance', showWindow);
  app.whenReady().then(async () => {
    try {
      runtimeDir = path.join(app.getPath('userData'), '.stdq-runtime');
      fs.mkdirSync(runtimeDir, { recursive: true });
      process.env.STDQ_DATA_DIR = runtimeDir;
      process.env.STDQ_STATIC_DIR = path.join(__dirname, 'dist');

      // Initialize secure OS-backed OBS credential vault with strict origin-checked IPC (Fase 04).
      credentialVault = createCredentialVault({
        userDataDir: app.getPath('userData'),
        safeStorage,
        platform: process.platform,
      });
      const assertTrustedSender = (event) => {
        const senderUrl = event?.senderFrame?.url || '';
        const allowedPrefix = `http://127.0.0.1:${PORT}/`;
        if (!senderUrl.startsWith(allowedPrefix)) {
          throw new Error('Origen IPC no autorizado.');
        }
      };
      ipcMain.handle('obs-credentials:status', async (event) => {
        assertTrustedSender(event);
        return await credentialVault.getStatus();
      });
      ipcMain.handle('obs-credentials:set', async (event, password) => {
        assertTrustedSender(event);
        return await credentialVault.setPassword(password);
      });
      ipcMain.handle('obs-credentials:clear', async (event) => {
        assertTrustedSender(event);
        return await credentialVault.clearPassword();
      });
      ipcMain.handle('obs-credentials:compute-auth', async (event, payload) => {
        assertTrustedSender(event);
        if (!payload || typeof payload !== 'object') {
          return { ok: false, code: 'INVALID_CHALLENGE' };
        }
        return await credentialVault.computeAuthResponse(payload.challenge, payload.salt);
      });

      // Read-only, unprivileged host telemetry collector (Fase 05 — zero root, zero shell, rate-limited cache).
      const hostTelemetry = createHostTelemetryCollector({
        diskTargetDir: runtimeDir,
        minCacheMs: 500,
      });
      ipcMain.handle('host-telemetry:snapshot', (event) => {
        assertTrustedSender(event);
        return hostTelemetry.collectSnapshot();
      });
      session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
        // Preserve Copy URL and media export interactions in the studio.
        callback(permission === 'clipboard-sanitized-write');
      });

      // B01-ENG-004 (09D.3): Safely reap any orphaned Electron GPU/Utility/Renderer helpers
      // left by a crashed previous frontend generation before spawning new helpers.
      // Never touches the independent Graphics Engine or other user profiles.
      await reapOrphanedFrontendHelpers({
        userDataDir: app.getPath('userData'),
        execPath: process.execPath,
      }).catch(() => undefined);
      writeFrontendSession({
        userDataDir: app.getPath('userData'),
        execPath: process.execPath,
      });

      // Connect to existing verified Graphics Engine or launch it as a detached independent service.
      const engineScript = path.join(__dirname, 'compiled', 'desktop-app', 'graphicsEngine.js');
      await ensureGraphicsEngine({
        port: PORT,
        dataDir: runtimeDir,
        staticDir: path.join(__dirname, 'dist'),
        engineScript,
        execPath: process.execPath,
        useElectronAsNode: true,
      });

      installApplicationMenuFallback();
      registerPassivePowerSessionHooks();
      createWindow();
      createTray();
    } catch (error) {
      const isDataDirConflict = error && error.code === 'DATA_DIR_CONFLICT';
      dialog.showErrorBox(
        isDataDirConflict
          ? 'Conflicto de directorio de datos en el puerto del motor gráfico'
          : 'No se pudo conectar con el motor gráfico de OBS MASTER',
        isDataDirConflict
          ? `${String(error.message || error)}\n\nPerfil actual: ${app.getPath('userData')}`
          : `No fue posible iniciar o verificar el motor gráfico en el puerto ${PORT}.\n\n` +
            'Comprueba que otro servicio ajeno no esté ocupando el puerto.\n\n' +
            'Detalle: ' + String(error.message || error),
      );
      clearFrontendSession(app.getPath('userData'));
      explicitQuit = true;
      app.quit();
    }
  });
  app.on('before-quit', () => {
    clearTimeout(resizeTimer);
    saveBounds();
    clearFrontendSession(app.getPath('userData'));
    explicitQuit = true;
  });
  app.on('window-all-closed', () => { /* Minimize to tray; keep OBS Browser Sources online. */ });
  // NOTE: On Electron 'quit', we intentionally DO NOT terminate the independent Graphics Engine!
}
