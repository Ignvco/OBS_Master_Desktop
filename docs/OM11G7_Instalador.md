# OM-11G.7 · Instalador autónomo de OBS Master RC.8

**29 de diciembre de 2026 · Ubuntu 24.04 amd64 · Candidato para el Lenovo.** El paquete `obs-master-rc8` versión `4.2.0~rc8+om11g7.1` se instala en paralelo. Incluye su propio Electron y su propio `chrome-sandbox` en `/opt/obs-master-rc8`. La aplicación conserva el mismo `app.asar` de [G.6](OM11G6_Auditoria.md). Para instalar y arrancar en limpio se puede prescindir de RC.7, R3 y LAB.

## A · Verificar sin instalar

Guarda el archivo en Descargas. En el Lenovo que conserva RC.7 y RC.8 LAB, ejecuta este bloque sin privilegios.

```bash
(
  set -e
  cd "$HOME/Descargas"
  echo '3c2f4bcce0a473ab89fc2c853d6640d5da00648561d8bf855109197104e10c4f  OM11G7_RC8_amd64.deb' | sha256sum -c -
  dpkg-query -W obs-master obs-master-rc8-lab
  apt-get -s --no-remove install ./OM11G7_RC8_amd64.deb
)
```

En una máquina nueva omite la consulta de versiones anteriores. Con las dependencias presentes se espera solo un paquete nuevo, cero actualizaciones y cero eliminaciones. Detente si falla la suma o si la simulación propone cambios imprevistos. Mantén las instalaciones anteriores y sus datos durante toda la validación.

## B · Instalar y verificar

Una vez revisada la simulación, cierra OBS Studio y después usa **Detener motor y salir** en OBS Master. Solo la instalación necesita permisos de administrador.

```bash
(
  set -e
  cd "$HOME/Descargas"
  echo '3c2f4bcce0a473ab89fc2c853d6640d5da00648561d8bf855109197104e10c4f  OM11G7_RC8_amd64.deb' | sha256sum -c -
  sudo apt-get --no-remove install ./OM11G7_RC8_amd64.deb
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

## Evidencia de laboratorio

| Comprobación | Resultado |
|---|---|
| Núcleo y laboratorio | 323/323 y 76/76 |
| Interfaz Electron con OBS simulado | 8/8, 309 llamadas y cero órdenes prohibidas |
| Instalador y perfiles temporales | 14/14 tanto con Python 3.12 como con 3.13 |
| Reconstrucción del DEB | Dos archivos idénticos byte a byte |
| Paquete final | Manifiesto comprobado y sandbox propio de root con modo 4755 |
| APT en base de prueba con dependencias satisfechas | Una instalación, cero actualizaciones y cero eliminaciones |

Se usó el motor real incluido para validar las copias. Se simularon los controles de procesos y puertos en los ensayos de migración. La prueba de instalación y retirada con dpkg en una raíz temporal usó una copia reempaquetada con propietario de prueba por falta de privilegios. El sistema de pruebas bloqueó el socket local que usa Electron para evitar instancias simultáneas. Quedan pendientes la instalación del DEB original como administrador, el arranque de escritorio, la migración real, el reinicio y la grabación en el Lenovo.
