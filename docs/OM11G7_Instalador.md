# OM-11G.7 · Instalador autónomo de OBS Master RC.8

**29 de diciembre de 2026 · Ubuntu 24.04 amd64 · Candidato para el Lenovo.** El paquete `obs-master-rc8` versión `4.2.0~rc8+om11g7.2` se instala en paralelo. Incluye su propio Electron y su propio `chrome-sandbox` en `/opt/obs-master-rc8`. La aplicación conserva el mismo `app.asar` de [G.6](OM11G6_Auditoria.md). Para instalar y arrancar en limpio se puede prescindir de RC.7, R3 y LAB.

## OM-11G.7F.3B · Corrección 7.2 para estaciones ya migradas

**Incidente reproducido.** Tras elegir salida avanzada y grabación estándar, OBS 32.2 guardó `RecFilePath` en la carpeta de grabaciones y `FFFilePath` en otra carpeta. La versión 7.1 comprobaba ambas y también la del modo sencillo. Eso impedía abrir la estación incluso cuando el destino seleccionado era correcto. El mensaje heredado nombraba OM11E16 durante la validación del perfil RC.8.

La versión 7.2 lee el modo y selecciona la clave correspondiente. Una diferencia en una ruta inactiva se informa y se conserva. La carpeta activa debe coincidir con `~/OBS-MASTER-RC8/grabaciones`. Si se cambia de modo, se comprueba la nueva carpeta al reiniciar. El lanzador sigue comprobando con OBS la carpeta efectiva, el perfil, la colección y las cuatro salidas inactivas. La preparación inicial conserva la normalización de la copia temporal.

| Salida elegida | Carpeta que se comprueba |
|---|---|
| Sencilla | `[SimpleOutput] FilePath` |
| Avanzada estándar, incluido el codificador VAAPI H.264 | `[AdvOut] RecFilePath` |
| Avanzada FFmpeg personalizada a archivo local | `[AdvOut] FFFilePath` |

Referencias en OBS Studio 32.2.0 · [Selección de carpeta en salida avanzada](https://github.com/obsproject/obs-studio/blob/32.2.0/frontend/utility/AdvancedOutput.cpp#L821) y [valores predeterminados de los perfiles](https://github.com/obsproject/obs-studio/blob/32.2.0/frontend/widgets/OBSBasic.cpp).

### Actualizar desde om11g7.1

Cierra OBS y OBS Master. Con la descarga en la carpeta Descargas, usa el siguiente bloque. Antes de confirmar, comprueba que APT solo proponga actualizar `obs-master-rc8`. El paquete conserva el perfil existente. Omite A, B y C si ya migraste la estación.

```bash
(
  set -e
  cd "$HOME/Descargas"
  echo '2c6bbe09e30fddc21cc975373a1df272d07bc1ea745c9f2d7c8bfe822b250503  OM11G7_2_RC8_amd64.deb' | sha256sum -c -
  sudo apt-get --only-upgrade --no-remove install ./OM11G7_2_RC8_amd64.deb
  dpkg-query -W obs-master-rc8
  obs-master-rc8 --verificar
  obs-master-rc8 --iniciar
)
```

En la segunda terminal usa `obs-master-rc8 --estado`. Si la salida indica una ruta activa inválida o una sesión sin verificar, mantén las salidas detenidas y conserva el mensaje. El resumen con valores de video procede del perfil guardado. La grabación real y el registro de OBS deben confirmar resolución, frecuencia, codificador y tasa de bits.

### Pruebas específicas de 7.2

El perfil de prueba con las rutas de 7F.3A reproduce el error en 7.1 y pasa dos verificaciones consecutivas en 7.2 sin cambios de contenido. Pasaron 21 pruebas del lanzador en Python 3.12 y 3.13. Se verificaron cambios de modo, ruta activa incorrecta, claves duplicadas, configuraciones desconocidas y discrepancia de la carpeta comunicada por OBS. El DEB se reconstruyó dos veces con el mismo SHA-256. Frente a 7.1 cambian el lanzador, la versión del paquete y las sumas Debian. La simulación de actualización usó una base de prueba y el ensayo de dpkg usó una raíz temporal con propietarios de prueba. El arranque en el Lenovo queda pendiente.

**Seguimiento del perfil audiovisual.** Antes de cerrar la migración, contrastar resolución, FPS, formato, codificador y bitrate entre perfil de origen, copia y salida real. El incidente de la carpeta alternativa por sí solo no explica el cambio anterior a 720p y x264.

## A · Verificar sin instalar

Guarda el archivo en Descargas. En el Lenovo que conserva RC.7 y RC.8 LAB, ejecuta este bloque sin privilegios.

```bash
(
  set -e
  cd "$HOME/Descargas"
  echo '2c6bbe09e30fddc21cc975373a1df272d07bc1ea745c9f2d7c8bfe822b250503  OM11G7_2_RC8_amd64.deb' | sha256sum -c -
  dpkg-query -W obs-master obs-master-rc8-lab
  apt-get -s --no-remove install ./OM11G7_2_RC8_amd64.deb
)
```

En una máquina nueva omite la consulta de versiones anteriores. Con las dependencias presentes se espera solo un paquete nuevo, cero actualizaciones y cero eliminaciones. Detente si falla la suma o si la simulación propone cambios imprevistos. Mantén las instalaciones anteriores y sus datos durante toda la validación.

## B · Instalar y verificar

Una vez revisada la simulación, cierra OBS Studio y después usa **Detener motor y salir** en OBS Master. Solo la instalación necesita permisos de administrador.

```bash
(
  set -e
  cd "$HOME/Descargas"
  echo '2c6bbe09e30fddc21cc975373a1df272d07bc1ea745c9f2d7c8bfe822b250503  OM11G7_2_RC8_amd64.deb' | sha256sum -c -
  sudo apt-get --no-remove install ./OM11G7_2_RC8_amd64.deb
  obs-master-rc8 --verificar
)
```

El DEB carece de scripts de instalación. El lanzador comprueba la identidad de la aplicación, Electron y el sandbox, incluidos su propietario y sus permisos. Si falla el control, conserva el error y evita desactivar el sandbox.

## C · Elegir un perfil una sola vez

**Para el Lenovo con OM-11E.16**, usa la misma cuenta de escritorio. Cierra todas las instancias de OBS y OBS Master. Los puertos 3000, 39087, 4455 y 4456 deben estar libres. Ejecuta primero el ensayo.

```bash
obs-master-rc8 --ensayar
```

El ensayo copia en un directorio temporal el perfil y la configuración de OBS desde `~/OBS-MASTER-OM11E16`. Revisa las 15 fuentes de navegador estándar, las personalizadas admitidas y la configuración de WebSocket. El motor incluido abre una segunda copia temporal de la estación. Al terminar se eliminan las copias. Puede quedar el archivo de bloqueo inactivo en la carpeta personal.

Si termina correctamente, crea la copia definitiva.

```bash
obs-master-rc8 --migrar
```

La migración repite las validaciones, adapta las rutas de la copia y crea `~/OBS-MASTER-RC8` mediante un cambio de nombre. Rechaza un destino existente. Conserva los vídeos antiguos en su ubicación. El perfil copiado puede contener credenciales y configuración privada de OBS. Mantenlo local. Los recursos externos referenciados por escenas deben seguir disponibles en sus rutas.

**Para una instalación limpia**, si no existe un perfil de OM-11E.16, pasa directamente a D. Si existe el LAB y quieres empezar desde cero, elige `obs-master-rc8 --limpio` en lugar de migrar. Al elegir esta opción se ocupa el destino definitivo. La importación posterior sobre ese destino queda bloqueada.

## D · Primer arranque y reinicio

```bash
obs-master-rc8 --iniciar
```

Mantén la terminal abierta. Con perfil limpio se abre únicamente OBS Master y debes configurar la conexión a OBS Studio. Con perfil migrado se requiere OBS Studio en `/usr/bin/obs`. El lanzador espera al motor privado en 39087 y abre OBS con la colección y el perfil **STDQ-LAB** en la nueva carpeta. Comprueba el WebSocket autenticado en 4456, el motor y las cuatro salidas inactivas. En otra terminal ejecuta lo siguiente.

```bash
obs-master-rc8 --estado
```

Para el perfil migrado confirma **Protegido**, escena **02 · ESTUDIO**, cámara visible y destino `~/OBS-MASTER-RC8/grabaciones`. Si únicamente difiere la carpeta efectiva, deja abiertas las aplicaciones con todas las salidas inactivas. Tras revisar el destino, usa `obs-master-rc8 --ajustar-ruta && obs-master-rc8 --estado`. Ante cualquier otro fallo conserva el mensaje. Si quedaron aplicaciones abiertas, ciérralas manualmente.

Cierra primero OBS y después RC.8 desde **Detener motor y salir**. Repite arranque y estado. Tras confirmar la persistencia, valida con una grabación local breve de la EMEET, logo, ticker y Lower Third. Comprueba la edición, publicación y retirada, los contadores de OBS y la reproducción del MKV. Mantén la transmisión apagada.

## E · Volver al LAB

Con ambas aplicaciones cerradas ejecuta `obs-master-rc8 --retorno`. Para el perfil migrado verifica la estructura del origen y compara la huella de su `station.json` con el momento de la copia. Si la comprobación pasa y conservas el LAB instalado, vuelve a abrirlo con `obs-master-rc8-lab --iniciar`. El retorno es manual. Cada perfil conserva sus propios cambios y grabaciones, sin sincronización. La retirada opcional del paquete mediante `sudo apt-get remove obs-master-rc8` conserva la carpeta personal.

## Evidencia de laboratorio de la versión 7.1

| Comprobación | Resultado |
|---|---|
| Núcleo y laboratorio | 323/323 y 76/76 |
| Interfaz Electron con OBS simulado | 8/8, 309 llamadas y cero órdenes prohibidas |
| Instalador y perfiles temporales | 14/14 tanto con Python 3.12 como con 3.13 |
| Reconstrucción del DEB | Dos archivos idénticos byte a byte |
| Paquete final | Manifiesto comprobado y sandbox propio de root con modo 4755 |
| APT en base de prueba con dependencias satisfechas | Una instalación, cero actualizaciones y cero eliminaciones |

Se usó el motor real incluido para validar las copias. Se simularon los controles de procesos y puertos en los ensayos de migración. La prueba de instalación y retirada con dpkg en una raíz temporal usó una copia reempaquetada con propietario de prueba por falta de privilegios. El sistema de pruebas bloqueó el socket local que usa Electron para evitar instancias simultáneas. Quedan pendientes la instalación del DEB original como administrador, el arranque de escritorio, la migración real, el reinicio y la grabación en el Lenovo.
