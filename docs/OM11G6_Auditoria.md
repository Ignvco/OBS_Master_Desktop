# OM-11G.6 · Auditoría de RC.8 en Linux

**28 de diciembre de 2026 · Aprobada en laboratorio para preparar OM-11G.7.** La instalación en el Lenovo y la sustitución de RC.7 siguen fuera del alcance de esta prueba.

## Base y resultados

Se compararon los 331 archivos del commit `d9cf2f4d0280b01ef51067fab0633b5a9fea98ad` con GitHub por contenido y permisos. La reconstrucción aislada del DEB de G.5 coincidió byte a byte con la referencia. La auditoría se ejecutó en Linux x64 con Node 24.22.3, npm 11.19.1 y Electron 45.8.1. Se reutilizaron las dependencias locales de los dos proyectos. Se verificaron los archivos de bloqueo y se ejecutó `npm ls --all` en ambas copias físicas. Los enlaces a directorios de dependencias externos ocasionaron avisos de paquetes ausentes y sobrantes que desaparecieron al copiar dichos directorios. No se hizo una instalación desde el registro npm ni se ejecutó la matriz remota de CI.

| Suite | Aprobadas | Alcance |
|---|---:|---|
| Núcleo | 323/323 | Perfiles, edición, persistencia, recuperación y protecciones |
| Laboratorio | 76/76 | Reconciliación de OBS, confirmaciones y cambios de escena |
| Lanzador | 15/15 | Copia privada, primer arranque, reinicio, carpetas, motor y salidas |
| Electron con OBS simulado | 8/8 | Inicio, transiciones protegidas, reconfirmación y despeje de emergencia |
| **Total** | **422/422** | Sin sumar ejecuciones repetidas ni controles auxiliares |

En Electron se registraron 291 llamadas al simulador, cero llamadas prohibidas y cero solicitudes externas interceptadas. El perfil directo mostró la cámara virtual opcional e inactiva y pidió confirmar la señal en YouTube. Las comprobaciones auxiliares de G.5 cubrieron también el perfil externo, los datos vencidos, las 15 gráficas estándar, la continuidad de SSE y la edición protegida del Lower Third. G.6 conserva el mismo archivo de aplicación.

## Hallazgos y correcciones

1. **Búfer de repetición.** Con la carpeta correcta y el búfer activo, G.5 informaba que todas las salidas estaban inactivas. G.6 consulta las cuatro salidas incluso en modo de lectura. La reproducción del caso se detuvo en `GetReplayBufferStatus` con cero escrituras. Se comprueban también respuestas incompletas y la activación del búfer entre el cambio de carpeta y su confirmación. Un cambio ya enviado no se repite.
2. **Arranque.** Ahora se comprueban el servicio de escritorio, versión, protocolo, disponibilidad, persistencia, recuperación y cola de escrituras antes de abrir OBS y al esperar su conexión. La segunda comprobación exige el mismo identificador de instancia. Dos arranques aislados del motor extraído dieron READY, OK, CLEAN y cero escrituras pendientes. Cada arranque tuvo su propio identificador. Ambos cerraron sin dejar el bloqueo ni el archivo de control.
3. **Prueba de interfaz.** El controlador histórico buscaba «Transición a Program» y el verificador esperaba RC.7. Ahora usa «Enviar a Program» y el selector específico de transiciones. Contrasta la versión RC.8 con la del motor en ejecución. Conserva las verificaciones sobre las órdenes enviadas, los cambios de fuentes, la recuperación y el despeje.

## Identidad del paquete de prueba

El DEB `obs-master-rc8-lab` versión `4.2.0~rc8+om11e16.4` se reconstruyó dos veces con el mismo resultado binario. Se comprobaron 75 archivos del manifiesto Debian y 51 entradas del lanzador. Frente a G.5 solo cambiaron `lab.pyz`, `DEBIAN/control` y `DEBIAN/md5sums`. No hay scripts de instalación.

| Artefacto | SHA-256 |
|---|---|
| DEB G.5 | `a013851bf9a49097727547b25326b43d5ad3d4c1318af826542861e0c56340a6` |
| DEB G.6 | `1379fb260d1309d611a4e2cc26c97131aae8d855b25a0fdcafa6349e8d281535` |
| app.asar G.5 y G.6 | `3648e7a38b6c7a33ffd482e613ef488e8e8acf32c527144084c2401eb7868f0b` |

## Reproducción en un entorno de pruebas Linux

Desde la raíz del proyecto con dependencias instaladas y sin privilegios de administrador. Estos pasos usan directorios temporales, un servidor de OBS simulado y Electron sin pantalla. No instalan el paquete.

```bash
set -euo pipefail
out=$(mktemp -d)
lab=packaging/om11e16
bash "$lab/validate.sh" "$out/tests"
bash "$lab/build.sh" "$out/deb"
dpkg-deb -R "$out/deb/OM11G6_RC8_LAB_amd64.deb" "$out/extracted"
(cd "$out/extracted" && md5sum --quiet -c DEBIAN/md5sums)
app="$out/extracted/opt/obs-master-rc8-lab"
python3 -I -S "$lab/qa/test_packaged_engine.py" "$app"
bash "$lab/qa/electron.sh" "$app" verify15
bash "$lab/qa/electron.sh" "$app" renders13
STDQ_QA_HEADLESS=1 node tests-lab/10a-r5b/run-10a-r5b.mjs . "$out/ui"
R5B_EVIDENCE_JSON="$out/ui/evidence-10a-r5b.json" node --test tests-lab/10a-r5b/10a-r5b-verify.test.mjs
printf 'Evidencias en %s\n' "$out"
```

## Pendientes para producción

El LAB depende del paquete `obs-master` y enlaza su sandbox a `/opt/obs-master/chrome-sandbox`. El lanzador requiere la cuenta `broadcast` y, para crear el entorno inicial, una copia R3 validada. Una instalación autónoma debe resolver esas dependencias y verificar instalación limpia, migración con conservación de datos y retorno antes de retirar RC.7. La prueba física de audio externo, la emisión real y el ensayo prolongado permanecen pendientes. El resultado de esta auditoría no mide rendimiento de vídeo en el Lenovo.
