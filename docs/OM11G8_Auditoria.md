# STDQ Broadcast Studio · OBS Master 4.2.0 para Linux amd64

29 de diciembre de 2026 · OM-11G.8 y OM-11G.9 · Candidata de uso interno pendiente de firma y validación en el Lenovo.

## Referencia preservada

La revisión `930c862553c56d033267eb7512ca3126a481fc0d` conserva RC.8 OM-11G.7.2. Se cotejaron los 337 archivos y sus modos con el árbol Git y se reconstruyó el mismo instalador byte a byte. La grabación del Lenovo, con 5.426 fotogramas decodificados y cero omisiones de codificación, corresponde a esa referencia. El operador confirmó el retorno LAB → RC.8. No se conservó la salida de consola del LAB.

| Artefacto | SHA-256 |
|---|---|
| RC.8 OM-11G.7.2 Debian | `2c6bbe09e30fddc21cc975373a1df272d07bc1ea745c9f2d7c8bfe822b250503` |
| RC.8 app.asar | `3648e7a38b6c7a33ffd482e613ef488e8e8acf32c527144084c2401eb7868f0b` |
| 4.2.0 app.asar | `14870383e3ce30eb64cb0b0f0046aec2e325eddd7b7449ed77312c414e220286` |
| obs-master-stdq_4.2.0-1_amd64.deb | `6f5919b119d38f2f5dcbb9f0bc1b2cafeb0c811204fd52fcc1a26ab7917ebc92` |

## Qué cambia

La identidad técnica del motor y del escritorio pasa a 4.2.0. Se conserva la marca visual OBS MASTER V5.0. El paquete independiente `obs-master-stdq` usa `/opt/obs-master-stdq`, un sandbox propio y el comando `obs-master-stdq`. La instalación no ejecuta scripts de mantenimiento. El constructor anterior de RC.7 queda bloqueado en esta revisión para evitar sustituir el respaldo.

El lanzador prepara una copia privada desde `~/OBS-MASTER-RC8` hacia `~/OBS-MASTER-STDQ`. Exige el marcador de migración RC.8 y comprueba la colección y el perfil STDQ-LAB. Solo cambia las ubicaciones privadas de OBS y las carpetas de salida de la copia. Conserva las grabaciones en el origen. Los cambios de ambas estaciones son independientes. Abrir una sola versión por vez.

El ensayo compara las claves de configuración de cada basic.ini, salvo las tres rutas que debe adaptar, y verifica los archivos de codificación y escenas por su contenido. Una prueba induce un cambio de 1080 a 720 y exige que se cancele la copia. El control cubre el perfil en disco durante la migración. El primer arranque y reinicio de OBS aún deben confirmar qué valores usó realmente el Lenovo.

## Pruebas en entorno aislado

| Grupo | RC.8 | 4.2.0 |
|---|---:|---:|
| Núcleo | 323 | 324 |
| LAB | 76 | 76 |
| Integración del escritorio con entorno simulado | 8 | 8 |
| Lanzador con perfiles temporales | 21 | 24 |
| Total aprobado en los pases finales | 428 | 432 |

Las pruebas del lanzador se repitieron en Python 3.12 y 3.13 y se cuentan una vez. En el primer pase paralelo de 4.2.0, F08-42 registró un p99 de 39,12 ms frente al límite de 25 ms. Pasó tres repeticiones aisladas, el núcleo completo y la repetición conjunta de núcleo y LAB con el mismo límite. La causa del pico queda indeterminada.

También pasaron TypeScript, compilación, servidor, empaquetado, comprobación del CSS, inventarios de dependencias, 15 plantillas y edición protegida en Electron sin pantalla. Se compararon los 54 archivos del ASAR y se validaron los 76 archivos de la lista del paquete. Dos construcciones del Debian dieron el mismo resultado. APT simuló la instalación del fichero original sobre dependencias de prueba. Para probar instalación y retirada con dpkg sin privilegios se usó una copia sin compresión en una raíz temporal con archivos testigo de las tres versiones anteriores.

Se reutilizaron dependencias disponibles localmente. No se ejecutaron instalación desde cero vía npm, auditoría remota de vulnerabilidades ni prueba de escritorio con GPU física. Quedan pendientes firma, instalación y reproducción en el Lenovo. La cadena de audio del estudio y la recepción por YouTube se evalúan aparte.

## Reproducción del paquete

Con las dependencias fijadas en ambos proyectos, Node 24.22.3, npm 11.19.1 y Electron 45.8.1, ejecutar desde la raíz en Linux amd64. Elegir un directorio de salida nuevo.

```bash
set -euo pipefail
out=$(mktemp -d)
bash packaging/om11e16/validate.sh "$out"
node scripts/check-tailwind.mjs
node scripts/generate-sbom.mjs "$out/sbom"
bash packaging/stable/build.sh "$out/deb"
dpkg-deb -R "$out"/deb/*.deb "$out/root"
app="$out/root/opt/obs-master-stdq"
python3 -I -S packaging/stable/test_launcher.py "$app"
bash packaging/om11e16/qa/electron.sh "$app" verify15
bash packaging/om11e16/qa/electron.sh "$app" renders13
STDQ_QA_HEADLESS=1 node tests-lab/10a-r5b/run-10a-r5b.mjs . "$out/ui"
R5B_EVIDENCE_JSON="$out/ui/evidence-10a-r5b.json" node --test tests-lab/10a-r5b/10a-r5b-verify.test.mjs
```

## Siguiente paso en la estación

1. **G.10A**. Verificar el ZIP contra la huella recibida por separado. Extraer en una carpeta nueva y ejecutar `python3 -I -S OM11G10.py` desde esa carpeta, sin sudo. El programa comprueba el instalador, simula APT y consulta la disponibilidad de firma sin mostrar nombres ni identificadores de claves.
2. **G.10B**. El titular elige la clave de firma en su equipo. Las opciones `--firmar HUELLA` y `--comprobar-firma HUELLA` reciben la huella completa previamente reconocida por el titular. La firma separada .deb.asc cubre el Debian exacto. Verificarla antes de instalar. La clave privada y la contraseña permanecen en el equipo. Aquí se comprobó el tratamiento de respuestas GPG simuladas y el rechazo real de una firma vacía. El agente GPG no pudo iniciar en el entorno aislado.
3. **G.11**. Con las aplicaciones cerradas, respaldar perfiles, recursos, grabaciones y medios de reinstalación. Verificar la recuperación antes de instalar junto a RC.8. Ensayar con `obs-master-stdq --ensayar` antes de `--migrar`. Conservar la configuración existente si el ensayo falla.
4. **G.12**. Validar arranque y reinicio, carpeta `~/OBS-MASTER-STDQ/grabaciones`, protección, gráfica, ticker, cámara y una toma local MKV H.264 VAAPI 1080p30 a 8.000 kbps. Revisar la toma y confirmar el retorno con ambas aplicaciones cerradas. La firma por sí sola no acredita funcionamiento.
5. **G.13 y G.14**. Con copia recuperable y aprobación de la nueva instalación, simular la retirada. El LAB depende de RC.7, por lo que se debe retirar primero el LAB o ambos juntos. Conservar RC.8 autónoma hasta cerrar la transición. La eliminación de perfiles y grabaciones queda fuera de esta operación.
