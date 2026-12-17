'use strict';

/**
 * OBS MASTER — Minimal Sandboxed Preload Bridge (Fase 04).
 *
 * Security invariants:
 * - Runs with contextIsolation: true, sandbox: true, nodeIntegration: false.
 * - Exposes ZERO Node.js APIs, ZERO raw ipcRenderer, ZERO generic decrypt/read-password methods.
 * - Exposes ONLY 4 purpose-bound OBS credential operations to the studio UI.
 */

const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  getCredentialStatus: () => ipcRenderer.invoke('obs-credentials:status'),
  setCredentialPassword: (password) => {
    if (typeof password !== 'string') {
      return Promise.reject(new Error('Contraseña inválida'));
    }
    return ipcRenderer.invoke('obs-credentials:set', password);
  },
  clearCredentialPassword: () => ipcRenderer.invoke('obs-credentials:clear'),
  computeObsAuthResponse: (challenge, salt) => {
    if (typeof challenge !== 'string' || typeof salt !== 'string') {
      return Promise.reject(new Error('Parámetros de desafío OBS inválidos'));
    }
    return ipcRenderer.invoke('obs-credentials:compute-auth', { challenge, salt });
  },
  getHostTelemetry: () => ipcRenderer.invoke('host-telemetry:snapshot'),
});

contextBridge.exposeInMainWorld('obsMasterSecurity', api);
