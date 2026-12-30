# OBS MASTER V10 — Laboratorio de Caracterización y Regresión Estricta (`tests-lab/om16a2/`)

Laboratorio aislado para caracterizar la base **4.2.0** y ejecutar **regresión estricta de propiedades** (OM-16A.2 + consolidación OM-16A.3) antes y después de las correcciones de OM-16B, sin modificar el código productivo, perfiles de usuario ni entrar en los artefactos distribuibles (`.asar`, `.deb`).

---

## Garantías de aislamiento y seguridad

1. **Directorio temporal privado único:** `mkdtempSync` bajo `os.tmpdir()` para `STDQ_DATA_DIR`, `OBS_MASTER_USER_DATA`, `HOME`, `XDG_CONFIG_HOME` y `XDG_CACHE_HOME`.
2. **Puertos efímeros en loopback (`127.0.0.1:0`):** Nunca usa el puerto productivo `3000` ni el puerto por defecto `4455` de OBS Studio.
3. **Verificación de identidad del motor:** Antes de cada ensayo se exige coincidencia exacta en `/api/station/health` (`service === "graphics-engine"`, `protocolVersion === 1`, `dataDirHash === sha256(dataDir)`).
4. **Doble local OBS WebSocket v5 (`lib/mockObsServer.mjs`) + compuerta obligatoria (`suites/obsSimulatorControls.mjs`):** Antes de aceptar evidencia de «0 actividad», el laboratorio valida 5 controles positivos y negativos (handshake WS v5, lecturas `GetStats`/`GetSceneList`, escrituras `SetCurrentProgramScene`/`SetInputSettings`, edición pura sin SSE, publicación intencional con SSE sin fuga de borradores, y cambio de visibilidad en SSE + `SetSceneItemEnabled`).
5. **Controlador Electron sandboxed (`electronDriver.cjs` + `lib/electronRunner.mjs`):**
   - Audita en cada `BrowserWindow` que `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false` y `webSecurity: true`.
   - Firewall en `session.defaultSession.webRequest.onBeforeRequest`: permite únicamente los puertos efímeros del proxy y del simulador OBS del ensayo (más `data:`/`blob:`); cancela y registra cualquier conexión externa o al puerto `4455`/`3000`.
   - Preconfigura `stdq_obs_connection_config` mediante `/__om16a3_bootstrap__` antes de cargar la aplicación.
   - Sin éxito silencioso: cualquier error de navegación (`did-fail-load`), caída de renderer, elemento obligatorio ausente o excepción termina con código de salida no cero (`2`).
6. **Instrumentación directa de disco y `fsync` (`lib/engineMetricsPreload.mjs`):** Precarga `--import` solo en procesos hijos del laboratorio que instrumenta `node:fs` y `node:fs/promises` (vía `syncBuiltinESMExports`) para contar escrituras atómicas (`rename`/`renameSync`), llamadas `fsync` de archivo y directorio y bytes escritos dentro de `STDQ_DATA_DIR`, sin sustituirlos por `publishedRevision`.
7. **Salidas fuera de Git:** `--out` rechaza explícitamente cualquier ruta dentro del árbol versionado del repositorio.

---

## Arquitectura del laboratorio

| Archivo | Responsabilidad |
|---|---|
| `run-om16a2.mjs` | Punto de entrada unificado (caracterización, regresión estricta, M1–M4 y Electron UI) |
| `electronDriver.cjs` | Controlador Electron 45.8.1 sandboxed para `V-H01.1–5` y métricas UI `M1–M3` |
| `lib/electronRunner.mjs` | Supervisor de Electron (lanza motor compilado, Mock OBS, proxy bootstrap y `xvfb-run` si procede) |
| `lib/statusModel.mjs` | Modelo de estados (7 dimensiones), aserciones estrictas y códigos de salida `0`/`1`/`2`/`3` |
| `lib/engineHarness.mjs` | Supervisor de Graphics Engine, snapshots `SIGUSR2` de I/O, SSE watcher y proxy de fallos |
| `lib/engineMetricsPreload.mjs` | Instrumentación de solo lectura (`monitorEventLoopDelay`, CPU/RSS/heap, `fs`/`fsync`) |
| `lib/mockObsServer.mjs` | Doble local OBS WebSocket v5 (`127.0.0.1:0`) con separación lectura/escritura y eventos |
| `lib/syntheticFixtures.mjs` | Generador determinista (semilla `160421`) validado contra los contratos del producto |
| `lib/stats.mjs` | PRNG `mulberry32(160421)` y estadística honesta (`p95` si `n>=20`, `p99` si `n>=100`) |
| `lib/tsBundlerResolveHook.mjs` | Hook ESM de solo lectura para ejecutar servicios TS sin alterar código productivo |
| `suites/obsSimulatorControls.mjs` | Compuerta obligatoria de controles positivos y negativos OBS/SSE |
| `suites/integrityH01.mjs` | Contratos `V-H01.1–5` (servidor + integración + Electron UI real) |
| `suites/integrityH02.mjs` | Contratos `V-H02.1–4` (matriz de 8 categorías con SHA-256, fallos, concurrencia, `SIGKILL`) |
| `suites/integrityH03.mjs` | Contratos `V-H03.1–3` (persistencia dual, validación simétrica, conservación de escaleta) |
| `suites/perfBenchmarks.mjs` | Línea base `M1–M4` con separación de procesos, políticas y paridad |

---

## Comandos reproducibles

> **Nota sobre compilación en copia desechable:** Si el repositorio principal se mantiene limpio sin `node_modules/` ni `dist/`, pasa `--build-root=/ruta/copia-compilada` para ejecutar contra el motor compilado y el binario Electron `45.8.1` de la copia desechable.

### 1. Comprobación rápida (`quick`)
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=quick \
  --build-root=/ruta/copia-compilada \
  --out="$(mktemp -d)"
```

### 2. Caracterización completa `H01–H03` + `Electron UI` (3 intentos)
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=integrity \
  --build-root=/ruta/copia-compilada \
  --electron=on \
  --attempts=3 \
  --out="$(mktemp -d)"
```

### 3. Regresión estricta de propiedades (`strict`)
Falla con código `1` ante cualquier violación de una propiedad obligatoria y con código `3` si falta evidencia obligatoria (`INCONCLUSIVE`/`PENDING`/`INFRA_BLOCKED`):
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=strict \
  --build-root=/ruta/copia-compilada \
  --electron=on \
  --attempts=3 \
  --out="$(mktemp -d)"
```

### 4. Línea base completa `M1–M4` (semilla `160421`, 2 calentamientos + 5 corridas)
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=perf \
  --build-root=/ruta/copia-compilada \
  --electron=on \
  --scenarios=M1,M2,M3,M4 \
  --warmups=2 \
  --runs=5 \
  --m1-seconds=60 \
  --out="$(mktemp -d)"
```

### 5. Todo en una corrida (`all`)
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=all \
  --build-root=/ruta/copia-compilada \
  --electron=on \
  --attempts=3 \
  --warmups=2 \
  --runs=5 \
  --out="$(mktemp -d)"
```

---

## Códigos de salida diferenciados

| Código | Constante | Significado |
|---:|---|---|
| **`0`** | `OK` | En caracterización: ejecutor sano sin errores técnicos. En `--mode=strict`: **todas** las propiedades obligatorias verificadas (`PROPERTY_VERIFIED`), 0 violaciones, 0 inconclusos y 0 pendientes. |
| **`1`** | `STRICT_PRODUCT_VIOLATION` | En modo estricto (`--mode=strict` o `--strict-product`): al menos una propiedad obligatoria del producto fue violada (`DEFECT_REPRODUCED`). Esperable sobre base 4.2.0 sin corregir. |
| **`2`** | `HARNESS_OR_INFRA_ERROR` | Error técnico interno del laboratorio, fallo de la compuerta de controles OBS/SSE o fallo fatal del controlador Electron. |
| **`3`** | `STRICT_INCOMPLETE_EVIDENCE` | En modo estricto: sin violaciones confirmadas pero falta evidencia obligatoria (`INCONCLUSIVE`, `PENDING` o `INFRA_BLOCKED`). Una prueba inconclusa nunca devuelve `0`. |

Prioridad de salida: `2` > `1` > `3` > `0`.
