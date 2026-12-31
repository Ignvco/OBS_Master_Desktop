# OBS MASTER V10 · OM-16B.1 · Cierre de la protección de Biblioteca

**Fecha:** 31 de diciembre de 2026
**Repositorio:** `Ignvco/OBS_Master_Desktop`
**Rama de trabajo:** `om16/4.2.1` (única rama modificada; `main` Windows `82dc14ff` y `linux` estable `eccf371f` intactas)
**SHA base (OM-16B.1-R2):** `23f53c0fdb32b9c57aeab5518996e5075c787589`
**Versión técnica del producto:** `4.2.0` (sin cambios en editor, interfaz, Design System V10, contratos públicos, configuración, dependencias, lockfiles, versión ni empaquetado)

---

## 1. Resumen ejecutivo y dictamen

| Dimensión | Dictamen | Evidencia |
|---|---|---|
| **Condición de cierre (mismo ID `X`: memoria `A` vs disco `C`)** | **CORREGIDO Y VERIFICADO (`3/3` por vía)** | Ante entrada `X` apuntando a `A` en caché de memoria y a `C` (PNG UUID válido distinto) en `library.json`, tanto `POST /api/station/media-delete` como `POST /api/station/library` (`asset.delete`) responden **`409 MEDIA_DELETE_STATE_UNKNOWN`**, conservando `A`, `C` (`GET 200` + SHA-256), la vista activa (`X -> A`), la estabilidad de la estación y los bytes exactos de `library.json`. Tras reiniciar, el motor lee sin alterar la versión legítima del disco (`X -> C`, `isMissing=false`) con ambos archivos intactos. |
| **Controles positivos (4/4)** | **VERIFICADOS (`3/3`)** | 1) Edición de nombre en disco sin cambiar URL (`200 → 404`); 2) Dos identificadores legítimos compartiendo archivo físico (`200` y archivo conservado `200` + SHA-256); 3) Recurso libre coherente (`200 → 404`); 4) Inicialización en frío sin caché caliente (`200 → 404`). |
| **Pruebas de núcleo (`npm run test:core`)** | **344 / 344 PASS** | `342/342` pruebas previas intactas (`54/54` archivos de runtime y SBOM CycloneDX 1.5 preservados) + `2` nuevas pruebas (unitaria de identidad comparable e integración HTTP de cierre) en `src/tests/mediaSafeDelete.test.ts`. |
| **Veredicto fase OM-16B.1 (`V-H02.1` + `V-H02.2`)** | **APPROVED (`29/29`)** | `28` aserciones previas conservadas + `H02.2-A11-SAME-ID-URL-DIVERGENCE-FAIL-CLOSED`, `3/3` intentos válidos y únicos por caso, `5/5` controles OBS/SSE, `0` errores técnicos, `exit 0`. |
| **Contraste global (`--mode=all --strict-product`)** | **NO APROBADO GLOBALMENTE (`exit 1`)** | `45/59` aserciones globales (`2` casos verificados: `V-H02.1`, `V-H02.2`; `10` defectos conocidos ajenos a B.1 siguen reproducidos: `H01.1–5`, `H02.3`, `H02.4`, `H03.1–3`). Electron `45.8.1` sandboxed ejecutado OK (`H01.1–H01.5`). |

---

## 2. Causa raíz y solución mínima

- **Causa en R2 (`23f53c0f`):** Dentro de `prepareAuthoritativeDelete(assetId)` (`src/server/stationBridge.ts`), cuando un mismo identificador `X` existía tanto en memoria (`memoryAsset`, apuntando a `A`) como en disco (`diskAsset`, apuntando a `C` tras una modificación externa válida de `library.json`), la comprobación solo rechazaba la ausencia de `diskAsset` cuando `memoryAsset` existía, pero no comparaba si los destinos (`url`) de `diskAsset` y `memoryAsset` coincidían. Al priorizar `diskAsset`:
  - `POST /api/station/media-delete` eliminaba físicamente el archivo **`C`** (`200 → 404`) y dejaba **`A`** huérfano sin registro en catálogo (`3/3` intentos).
  - `POST /api/station/library` (`action: 'asset.delete'`) retiraba la entrada `X` del catálogo (`200`, `3/3` intentos).
- **Corrección aplicada (sin añadir nuevos archivos al runtime de `54` módulos):**
  1. En `src/server/mediaStore.ts` se exporta `resolveComparableAssetTargetKey(url)`:
     - Reutiliza `resolveLocalMediaReference()` para rutas `/api/station/media/...`, normalizando variantes legítimas con parámetros/fragmentos a su ruta canónica `/api/station/media/<uuid>.<ext>` y marcando cualquier ruta local malformada, con recorrido o sin UUID como no verificable (`null`).
     - Conserva la comparación exacta mediante `canonicalMediaRefKey()` para recursos de sistema y URLs no locales sin ampliar el alcance de borrado físico.
  2. En `src/server/stationBridge.ts`, dentro de la comprobación común `prepareAuthoritativeDelete(assetId)` ejecutada bajo `writeQueue` antes de cualquier efecto destructivo para ambas vías (`media-delete` y `library asset.delete`):
     - Cuando existen simultáneamente `diskAsset` y `memoryAsset` para el mismo `assetId`, compara `resolveComparableAssetTargetKey(diskAsset.url)` frente a `resolveComparableAssetTargetKey(memoryAsset.url)`.
     - Si cualquiera de las dos identidades no es verificable (`null`) o difieren, lanza `PersistenceError('MEDIA_DELETE_STATE_UNKNOWN', ..., 409)` sin tocar los archivos físicos, sin sobrescribir `library.json`, sin mutar la caché activa ni recargar silenciosamente la estación.

---

## 3. Evidencia antes (`23f53c0f`) vs después (mismo laboratorio actualizado, `3/3` intentos por vía)

### 3.1 Contraste de la condición de cierre (`H02.2-A11-SAME-ID-URL-DIVERGENCE-FAIL-CLOSED`)

| Escenario / comprobación | Base R2 (`23f53c0f`, `3/3` intentos) | **OM-16B.1 Cierre (`3/3` intentos)** |
|---|---|---|
| **Precondiciones:** `isLibrary(diskLib)`, `GET /library` muestra `X -> A`, `GET A` (`200` + SHA-256), `GET C` (`200` + SHA-256, distinto a `A`) | `3/3` válidas | **`3/3` válidas** |
| **`POST /api/station/media-delete` (`id = X`)** | **`200`** (borró `C` → `GET C 404`; dejó `A` sin registro; alteró `library.json`; tras reinicio `X` ausente) | **`409 MEDIA_DELETE_STATE_UNKNOWN`**; vista activa sigue en `X -> A`; bytes de `library.json` intactos; `GET A 200` y `GET C 200` con SHA-256 exacto; `/api/station/health 200` |
| **`POST /api/station/media-delete` tras reinicio** | `X` ausente, `GET C 404`, `GET A 200` huérfano | **Motor lee versión legítima del disco (`X -> C`, `isMissing=false`); `GET A 200` y `GET C 200` con SHA-256 exacto** |
| **`POST /api/station/library` (`action: 'asset.delete'`, `id = X`)** | **`200`** (retiró `X` del catálogo y sobrescribió `library.json`; tras reinicio `X` ausente) | **`409 MEDIA_DELETE_STATE_UNKNOWN`**; vista activa sigue en `X -> A`; bytes de `library.json` intactos; `GET A 200` y `GET C 200` con SHA-256 exacto |
| **`POST /api/station/library` (`asset.delete`) tras reinicio** | `X` ausente en catálogo | **Motor lee versión legítima del disco (`X -> C`, `isMissing=false`); `GET A 200` y `GET C 200` con SHA-256 exacto** |
| **Control 1:** Renombre de `X` en disco sin cambiar URL | `200 → 404` (`3/3`) | **`200 → 404` (`3/3`)** |
| **Control 2:** Dos IDs legítimos (`X` y `Y`) compartiendo archivo físico | `200` y archivo `200` + SHA intacto (`3/3`) | **`200` y archivo `200` + SHA intacto (`3/3`)** |
| **Control 3:** Recurso libre coherente | `200 → 404` (`3/3`) | **`200 → 404` (`3/3`)** |
| **Control 4:** Inicialización en frío sin caché caliente (`memoryLibrary = null`) | `200 → 404` (`3/3`) | **`200 → 404` (`3/3`)** |

---

## 4. Verificaciones oficiales, corrida dirigida y contraste global

### 4.1 Tareas oficiales del repositorio (Node `v24.22.3` / npm `11.19.1` en copia aislada recompilada)

| Comando | Código de salida | Resultado |
|---|---:|---|
| `npm run check:runtime` | `0` | `linux x64 v24.22.3 npm/11.19.1`, `package-lock.json` (`333`) + `desktop-app/package-lock.json` (`52`) intactos |
| `npm run lint` (`tsc --noEmit`) | `0` | Cero errores de tipos |
| `npm run build` | `0` | Bundle web compilado sin errores |
| `npm run desktop:server` | `0` | Exactamente `54` archivos de runtime preservados |
| `node scripts/smoke-server.mjs` | `0` | Arranque, salud y API loopback verificados |
| `npm run test:core` | `0` | **`344 / 344` PASS (`0` fallos, `0` omitidas)** — incluye `342` previas + `2` nuevas pruebas de cierre y SBOM CycloneDX 1.5 (`54/54`) |

### 4.2 Laboratorio dirigido OM-16B.1 (`V-H02.1`, `V-H02.2`, `attempts=3`)
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=strict --suites=H02 --cases=V-H02.1,V-H02.2 \
  --attempts=3 --electron=off --out="$(mktemp -d)"
```
- **Sobre R2 (`23f53c0f`, sin corrección):** `exit 1`, `OM16B1=PRODUCT_VIOLATION` (`28/29`; falló exclusivamente `H02.2-A11-SAME-ID-URL-DIVERGENCE-FAIL-CLOSED` en `3/3` intentos por ambas vías).
- **Sobre corrección recompilada:** **`exit 0`**, **`OM16B1=APPROVED`**, **`29/29`** aserciones obligatorias (`18` en `V-H02.1` + `11` en `V-H02.2`), `5/5` controles OBS/SSE, `0` errores técnicos.

### 4.3 Contraste global separado (`--mode=all --strict-product --scenarios=M4 --warmups=2 --runs=5 --attempts=3`)
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs \
  --mode=all --strict-product --scenarios=M4 --warmups=2 --runs=5 \
  --attempts=3 --out="$(mktemp -d)"
```
- **Código de salida global:** **`1`** (`STRICT_PRODUCT_VIOLATION`, esperado por los `10` defectos ajenos a B.1).
- **Controles OBS/SSE:** `5/5 VALIDADOS`.
- **Cobertura Electron UI:** Ejecutado OK con **Electron `45.8.1`** (`sandbox=true`, `blockedForeign=0`) sobre `H01.1–H01.5`.
- **Veredicto fase OM-16B.1 (separado):** **`APPROVED` (`29/29`, `V-H02.1` y `V-H02.2` verificados `0/3` defectos)**.
- **Resumen global:** `45/59` aserciones obligatorias aprobadas, `2` casos verificados (`V-H02.1`, `V-H02.2`), `10` casos fuera de alcance reproducidos, `0` pendientes, `0` inconclusos, `0` errores de laboratorio.
- **M4 (referencia sin optimización — 2 calentamientos descartados, 5 corridas por tamaño, semilla `160421`, `0` errores concurrentes):**

| Recursos | Mediana apertura fría proceso (ms) | Mediana apertura caliente (ms) | Mediana `PATCH` concurrente (ms) | Mediana demora p95 bucle (ms) | Mediana demora máx. bucle (ms) | Errores concurrentes |
|---:|---:|---:|---:|---:|---:|---:|
| `100` | `6,545` | `3,670` | `106,930` | `37,847` | `42,435` | `0` |
| `1.000` | `28,352` | `17,030` | `176,533` | `35,062` | `100,270` | `0` |
| `2.000` | `58,325` | `31,279` | `213,052` | `47,940` | `156,107` | `0` |

---

## 5. Alcance, pendientes ajenos a B.1 y detención obligatoria

- **Commits de esta entrega en `om16/4.2.1`:**
  1. `d630ea0e` — `test(OM-16B.1): añadir comprobación de divergencia de URL para mismo ID`
  2. `4f53672d` — `fix(OM-16B.1): bloquear baja ante divergencia de URL entre memoria y disco`
  3. Commit final con `docs/reviews/OM16B1-Cierre.md`
- **Pendientes fuera de alcance de OM-16B.1 (sin intervenir):**
  - `V-H01.1`–`V-H01.5` (Content Studio: carrera `< 350 ms`, cierre con pendiente, arrastre, historial Ctrl+Z, reconciliación 409).
  - `V-H02.3` (limpieza genérica de `.partial-*` y `.logo-tmp-*` → OM-16B.2).
  - `V-H02.4` / `M4` (optimización de latencia de catálogo).
  - `V-H03.1`–`V-H03.3` (coherencia dual y escrituras duplicadas de episodios/escaleta).
- **Estado:** Cierre técnico de OM-16B.1 completado y detenido a la espera de revisión independiente. No se abre OM-16B.2 ni se preparan paquetes, firmas ni despliegues.
