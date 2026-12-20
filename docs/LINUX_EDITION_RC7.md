# OBS MASTER V5.0 — Broadcast Production Edition (Linux AMD64 · RC.7)

**Estudio:** STDQ BROADCAST STUDIO
**Producto:** OBS MASTER V5.0 — Broadcast Production Edition
**Línea de producto:** Linux AMD64 (rama `linux`, independiente de `main` Windows V4.2)
**Versión técnica:** `4.2.0-rc.7`
**Paquete Debian:** `obs-master_4.2.0~rc7_amd64.deb` (`4.2.0~rc7`)
**Estado operacional:** `PRODUCTION BASELINE APPROVED` para `BROADCAST-01` (Feature Freeze activo)

---

## 1. Arquitectura General

OBS MASTER V5.0 separa de forma estricta la interfaz de realización del servicio que entrega las gráficas a OBS Studio:

- **Aplicación Desktop (`desktop-app/main.cjs`, Electron `45.8.1`):** Ventana principal con `sandbox: true`, `contextIsolation: true`, `webSecurity: true`, `nodeIntegration: false` y almacenamiento de credenciales vía `safeStorage` / GNOME Keyring (`libsecret`).
- **Graphics Engine Independiente (`desktop-app/graphicsEngine.ts`):** Servidor HTTP + SSE local en `127.0.0.1:3000` desacoplado del ciclo de vida del renderer y del proceso principal Electron. Sobrevive a caídas de la interfaz sin interrumpir las Browser Sources activas en OBS Studio.
- **Motor de Persistencia y Recuperación (`src/server/`):** Escritura atómica asíncrona con `fsync`, esquema v2 (`schemaVersion: 2`), bloqueo exclusivo por directorio de datos (`SingleWriterLock`), respaldo antes de restaurar y protección contra journals corruptos.
- **Separación Editorial (`Content Studio` vs. `En Vivo`):** Distingue explícitamente borradores editables, contenido publicado y estado operativo confirmado en OBS Studio; nunca promueve automáticamente visibilidad histórica como confirmada al aire.
- **Broadcast Guardian y Política B (`src/services/guardian/broadcastGuardian.ts`):** Motor centralizado de seguridad operacional con:
  - Perfiles operacionales de sesión (`DIRECT_OBS_YOUTUBE` y flujo externo) sin modificar perfiles internos de OBS Studio.
  - **Política B** para transiciones protegidas en Modo Estudio: confirmación explícita auditable de un solo uso con TTL monotónico de `15 s`, revalidación viva con `GetSceneList` al final, detección de eventos ajenos (`InputSettingsChanged`, `Preview` ida y vuelta, `SceneTransitionStarted`, UUIDs), `PARTIAL` sin `Trigger` ni reversión automática tras `SetCurrentSceneTransition` y `OUTCOME_UNKNOWN` sin reintentos ante pérdida de confirmación.
  - **Despeje de Emergencia (`Emergency Clear`):** Ocultación verificada por propiedad de URL únicamente de las Browser Sources gestionadas por OBS MASTER, preservando cámaras, audio, fondos y fuentes ajenas.
- **Comunicación OBS WebSocket v5 (`src/services/obsWebSocket.ts`):** Máquina de estados con aislamiento de generaciones, circuit breaker, reconexión automática sin reenvío de comandos mutadores, reconciliación de solo lectura y verificación acotada de frescura.
- **Mission Control (`src/components/spaces/MissionControlSpace.tsx`):** Supervisión estrictamente observacional de salud del sistema, motor gráfico, fotogramas, bitrate derivado y audio (el audio se configura exclusivamente en OBS Studio; OBS MASTER nunca ejecuta mutaciones de audio).

---

## 2. Requisitos del Sistema (Entorno Certificado)

- **Sistema operativo:** Xubuntu / Ubuntu 24.04.5 LTS (`amd64`, XFCE / X11)
- **OBS Studio:** `32.2.0` con `obs-websocket` v5 (`5.7.4`) en `127.0.0.1:4455`
- **Audio:** PipeWire / WirePlumber (y SonoBus como transporte configurado externamente; OBS MASTER solo observa)
- **Seguridad:** GNOME Keyring / Secret Service (`libsecret-1-0`), Chromium Sandbox activo (`chrome-sandbox` `root:root` `4755`), AppArmor y UFW restrictivo en loopback
- **Dependencias de compilación (desarrollo):** Node.js `24.22.3`, npm `11.19.1`, Electron `45.8.1`, `@electron/packager` `20.3.1`, Vite `8.3.7`, Rolldown `1.2.19`, TypeScript `7.0.2`

---

## 3. Instalación en Linux AMD64

Descarga el instalador oficial y su manifiesto de huellas desde el Release `v4.2.0-rc.7-linux`:

```bash
sha256sum -c SHA256SUMS.txt
sudo apt install ./obs-master_4.2.0~rc7_amd64.deb
```

El paquete instala la aplicación en `/opt/obs-master` sin scripts privilegiados de mantenedor, con `chrome-sandbox` `04755`, `app.asar` `0644` y acceso de escritorio bajo `Categories=AudioVideo;Video;`.

---

## 4. Compilación y Empaquetado desde Código Fuente

```bash
npm ci --include=optional
(cd desktop-app && npm ci --include=optional)
npm run check:runtime
npm run lint
VITE_OBS_LAB_SIMULATIONS=false OBS_MASTER_CERT_BUILD=1 NODE_ENV=production npm run build
npm run desktop:server
node scripts/check-tailwind.mjs
node scripts/smoke-server.mjs
node scripts/generate-sbom.mjs /tmp/obs-master-sbom
node scripts/package-desktop.mjs --platform=linux --arch=x64 --out=/tmp/obs-master-linux
bash scripts/build-linux-deb.sh "/tmp/obs-master-linux/STDQ OBS MASTER-linux-x64" /tmp/obs-master-deb
```

> **Nota sobre Feature Freeze:** No reconstruyas ni sustituyas el instalador oficial certificado `obs-master_4.2.0~rc7_amd64.deb` (`SHA-256: eebb92a1c248cb710d4aa7ba0dd2a11922110b6c35aa5a58355d62975f34494f`).

---

## 5. Alcance de Certificación, Seguridad y Limitaciones

- **Alcance certificado:** `11/11` checkpoints operacionales y prueba de resistencia (*Endurance*) de `1800 s` (`361/361` muestras válidas, `0` desconexiones, `0` escrituras pendientes, `22/22 PASS`) en la estación `BROADCAST-01` (ver [`docs/RC7_CERTIFICATION_REPORT.md`](./RC7_CERTIFICATION_REPORT.md)).
- **Batería automatizada de pre-certificación (Fase 10B):** `418/418 PASS` (`280` base, `54` laboratorio, `8` TTL `15 s`, `16` Guardian, `60` en 6 sesiones de Electron 45.8.1 sandboxed, `0` órdenes prohibidas, `0` salidas externas) + doble verificación de migración `RC.6 → RC.7`.
- **Limitaciones conocidas:**
  - Certificado específicamente para el entorno Linux AMD64 definido (`Xubuntu 24.04.5 LTS`, XFCE/X11, OBS Studio `32.2.0`).
  - No acredita compatibilidad universal con todas las distribuciones Linux ni reproducibilidad binaria exacta del `.deb`.
  - OBS WebSocket v5 no ofrece atomicidad *compare-and-swap* frente a mutaciones externas directas en OBS Studio ocurridas después del envío local de `TriggerStudioModeTransition`.
  - Observaciones no bloqueantes (`P2`) documentadas en Feature Freeze (sin justificar RC.8): `OPT-RC7-01` (escrituras redundantes en ejecuciones repetidas de Emergency Clear), `UX-RC7-01` (precisión de mensajes con OBS desconectado) y `UX-RC7-02` (diferenciación visual entre informes históricos y estado actual).

---

## 6. Historial de Versiones (Línea Linux)

- **`4.2.0-rc.1` – `4.2.0-rc.6`:** Migración a `@electron/packager`, motor de persistencia transaccional, Graphics Engine independiente, reconciliación OBS WebSocket v5, telemetría y Mission Control, Broadcast Guardian, optimización gráfica y contratos estrictos de salud/revalidación.
- **`4.2.0-rc.7` (`v4.2.0-rc.7-linux`):** Despeje de emergencia verificado por propiedad de URL, perfil operacional de sesión, Política B para transiciones protegidas en Modo Estudio, cierre de ventana TOCTOU (10A-R5/R5B) y certificación operacional completa en `BROADCAST-01`.
