# Laboratorio OM-16A.2 — Caracterización de OBS MASTER 4.2.0

Laboratorio aislado y reproducible para contrastar **H01–H03** y levantar la línea base **M1–M4** sobre la base congelada `4.2.0`, sin modificar el código operativo ni conectar con OBS Studio real.

## Comandos

> Todos los resultados JSON se escriben **fuera del árbol versionado** (`/tmp/obs-master-om16a2-*` por defecto, o `--out=/ruta/externa`). El runner rechaza cualquier `--out` dentro del repositorio.

### 1. Comprobación rápida (`quick`)
```bash
node --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs --mode=quick
```

### 2. Caracterización de integridad H01–H03 (`integrity`, 3 intentos por caso)
```bash
node --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs --mode=integrity --attempts=3
```

### 3. Línea base completa M1–M4 (`perf`, 2 calentamientos descartados + 5 corridas independientes, 60 s/fase en M1)
```bash
node --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs --mode=perf --warmups=2 --runs=5 --m1-seconds=60
```

### 4. Suite completa (`all`) con `--expose-gc`
```bash
node --expose-gc --experimental-strip-types tests-lab/om16a2/run-om16a2.mjs --mode=all --attempts=3 --warmups=2 --runs=5 --m1-seconds=60
```

## Códigos de salida

- `0`: El arnés del laboratorio se ejecutó limpiamente (los hallazgos del producto reproducidos y casos pendientes se registran en el JSON y el resumen).
- `1`: Error del arnés/laboratorio.
- `2`: Solo con `--strict-product`, si se reprodujo al menos un defecto del producto.

## Garantías de aislamiento

- Cada corrida crea un directorio temporal privado único (`mkdtempSync`), con `STDQ_DATA_DIR`, `STDQ_STATIC_DIR` y `OBS_MASTER_USER_DATA` dedicados.
- El Graphics Engine se levanta en `127.0.0.1:0` (puerto efímero) y se verifica su identidad (`/api/station/health`: `service === 'graphics-engine'`, `protocolVersion === 1`, `dataDirHash === sha256(STDQ_DATA_DIR)`).
- Todo proceso hijo y directorio temporal se limpia en `finally` (con respaldo `SIGKILL` ante bloqueo).
- `tests-lab/` queda excluido del artefacto distribuible (`scripts/package-desktop.mjs`, `packaging/stable/asar.mjs`, `tsconfig.desktop.json`).
- Cuando el entorno cuenta con Node `24.22.3`, `dist/`, `desktop-app/compiled/` y `desktop-app/node_modules/.bin/electron`, `electronDriver.cjs` permite ejecutar además el recorrido sandboxed de Electron UI + BrowserWindow de overlay.
