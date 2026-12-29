"""STDQ · 4.2.0 autónoma. El usuario conserva sus perfiles y grabaciones anteriores."""
from pathlib import Path
import fcntl
import hashlib
import json
import os
import pwd
import re
import select
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request

import station
from station import check, sha, recording_ini as staging_ini

APP = Path(sys.argv[0]).resolve().parent
HOME = Path(pwd.getpwuid(os.getuid()).pw_dir)
SOURCE = HOME / 'OBS-MASTER-RC8'
DEST = HOME / 'OBS-MASTER-STDQ'
DATA = Path('perfil/.stdq-runtime')
CONFIG = station.CONFIG
MARKER = '.stdq-420.json'
BINARY = 'fc96d460c1647efaaf98726eb8e2c28aef58c1bc57055bb83571819bac6c1c11'
HTTP = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def bind():
    # Only the OBS profile parser, health contract and RPC helpers are shared with G.6.
    station.H, station.OLD, station.DEST = HOME, SOURCE, DEST
    station.LAB, station.OBS, station.APP = DEST, DEST / CONFIG, APP
    station.EXPECTED_VERSION = '4.2.0'
    station.ASAR = '14870383e3ce30eb64cb0b0f0046aec2e325eddd7b7449ed77312c414e220286'
    station.local = private_session
    station.recording_ini = recording_ini


def owned(path):
    check(path.resolve() == path and path.stat().st_uid == os.getuid(), 'Ruta no propia o enlazada · '+str(path))


def recording_ini(ini, write):
    """Keep the migration writer strict. On restart OBS may save unrelated fallback paths."""
    if write or DEST not in ini.parents:
        return staging_ini(ini, write)
    owned(ini)
    check(ini.is_file() and ini.stat().st_nlink == 1, 'Perfil 4.2.0 compartido o ausente.')
    raw = ini.read_bytes()
    check(b'\0' not in raw, 'Formato basic.ini incompatible.')
    simple = ('SimpleOutput', 'FilePath')
    standard = ('AdvOut', 'RecFilePath')
    custom = ('AdvOut', 'FFFilePath')
    routes = (simple, standard, custom)
    selectors = [('Output', 'Mode'), ('AdvOut', 'RecType'), ('AdvOut', 'FFOutputToFile')]
    details = [('Video', 'OutputCX'), ('Video', 'OutputCY'), ('Video', 'FPSCommon'),
               ('AdvOut', 'RecEncoder'), ('AdvOut', 'RecFormat2'), ('AdvOut', 'RecRescale')]
    keys = {(g.lower(), k.lower()): (g, k) for g, k in [*routes, *selectors, *details]}
    fields, sections = {}, set()
    group = ''
    for line in raw.decode('utf-8-sig').splitlines():
        text = line.strip()
        if not text or text.startswith((';', '#')):
            continue
        if text.startswith('['):
            section = re.fullmatch(r'\[([^]]+)\](?:\s*[;#].*)?', text)
            check(section is not None, 'Sección de basic.ini no reconocida.')
            group = section[1].strip().lower()
            if group in ('output', 'advout', 'simpleoutput'):
                check(group not in sections, 'Sección de salida duplicada en basic.ini.')
                sections.add(group)
            continue
        name, sep, value = text.partition('=')
        key = keys.get((group, name.strip().lower()))
        if not sep or key is None:
            continue
        check(key not in fields, 'Clave duplicada en basic.ini · '+key[1])
        fields[key] = value.strip()

    # OBS 32.2 defaults: Simple, Standard, FFOutputToFile=true.
    mode = fields.get(selectors[0], 'Simple').lower()
    if mode == 'simple':
        active = simple
    elif mode == 'advanced':
        kind = fields.get(selectors[1], 'Standard').lower()
        check(kind in ('standard', 'ffmpeg'), 'Tipo de grabación avanzada desconocido.')
        if kind == 'ffmpeg':
            check(fields.get(selectors[2], 'true').lower() in ('true', '1'),
                  'Salida FFmpeg sin carpeta local confirmada.')
        active = custom if kind == 'ffmpeg' else standard
    else:
        raise RuntimeError('Modo de salida desconocido en basic.ini.')

    target = str(DEST/'grabaciones')
    for key in routes:
        label = '['+key[0]+'] '+key[1]
        same = fields.get(key, '').rstrip('/') == target
        if key == active:
            check(same, 'Ruta activa incorrecta o ausente · '+label+' · Se espera '+target)
            print('4.2.0 · Ruta activa guardada ·', label, '·', target, flush=True)
        elif key in fields and not same:
            print('Aviso · Ruta inactiva diferente ·', label, '· Se conserva.', flush=True)
    summary = [k+'='+fields[g,k] for g,k in details if (g,k) in fields
               and (g == 'Video' or active == standard)
               and re.fullmatch('[a-zA-Z0-9._-]{1,64}', fields[g,k])]
    if summary:
        print('Ajustes guardados ·', *summary, flush=True)


def installed():
    check(os.getuid() != 0, 'Ejecuta obs-master-stdq desde tu cuenta, sin sudo.')
    check(HOME == Path.home() and HOME.resolve() == HOME, 'Revisa la carpeta de tu usuario.')
    check(APP == Path('/opt/obs-master-stdq'), 'Usa el lanzador instalado en /usr/bin.')
    for name, digest in [('resources/app.asar', station.ASAR), ('obs-master', BINARY),
                         ('chrome-sandbox', station.SBH)]:
        path = APP / name
        st = path.stat()
        check(path.resolve() == path and path.is_file() and st.st_uid == st.st_gid == 0
              and not st.st_mode & 0o022 and sha(path) == digest, 'Archivo inesperado · '+name)
        if name == 'chrome-sandbox':
            check(stat.S_IMODE(st.st_mode) == 0o4755, 'Reinstala 4.2.0 para restaurar el sandbox.')
    print('4.2.0 · STDQ · Aplicación, Electron y sandbox propio verificados.', flush=True)


def idle():
    check(subprocess.run(['pgrep', '-x', 'obs|obs-master'], stdout=subprocess.DEVNULL).returncode == 1,
          'Cierra OBS Studio y usa Detener motor y salir en OBS Master.')
    ports = subprocess.run(['ss', '-Hltn', '( sport = :39087 or sport = :3000 or sport = :4455 or sport = :4456 )'],
                           capture_output=True)
    check(ports.returncode == 0 and not ports.stderr.strip(), 'No se pudo confirmar la disponibilidad de los puertos.')
    check(not ports.stdout.strip(), 'Hay puertos de OBS o del motor ocupados.')


def health(port, directory, linked=None):
    with HTTP.open(f'http://127.0.0.1:{port}/api/station/health', timeout=3) as result:
        payload = json.load(result)
    expected = hashlib.sha256(str(directory.resolve()).encode()).hexdigest()
    if station.engine_ready(payload, linked_instance=linked) and payload.get('dataDirHash') == expected:
        return payload['instanceId']
    return None


def probe(directory, require_state=False):
    # Exercise the packaged engine only in a disposable directory, never on the source.
    asar = APP / 'resources/app.asar'
    env = dict(HOME=str(directory.parent), PATH='/usr/bin:/bin', ELECTRON_RUN_AS_NODE='1',
               STDQ_DATA_DIR=str(directory), STDQ_STATIC_DIR=str(asar/'dist'), OBS_MASTER_ENGINE_PORT='0')
    with subprocess.Popen([APP/'obs-master', asar/'compiled/desktop-app/graphicsEngine.js'],
                          cwd=directory.parent, env=env, stdout=subprocess.PIPE) as child:
        try:
            check(select.select([child.stdout], [], [], 20)[0], 'Tiempo de prueba del motor agotado.')
            event = json.loads(child.stdout.readline())
            port = event['port']
            check(event.get('event') == 'ready' and 0 < port <= 65535, 'Motor sin disponibilidad.')
            if require_state:
                with HTTP.open(f'http://127.0.0.1:{port}/api/station/state', timeout=15) as response:
                    state = json.load(response).get('state')
                check(isinstance(state, dict) and bool(state), 'La estación no contiene datos válidos.')
            check(health(port, directory) == event['instanceId'], 'Motor sin persistencia o recuperación confirmada.')
        finally:
            child.terminate()
            try:
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                child.kill()
                raise
        check(child.returncode == 0 and not (directory/'.writer.lock').exists(), 'Cierre incompleto del motor.')


def paths(root):
    for d in (root, root/'perfil', root/DATA):
        owned(d)
        check(d.is_dir(), 'Directorio ausente · '+str(d))
    for path in (root/DATA/'station.json', root/MARKER, root/'grabaciones', root/'master.log',
                 root/'obs.log', root/'config', root/'cache', root/'data', root/'state', root/CONFIG):
        check(path.resolve() == path, 'Ruta enlazada · '+str(path))
        if path.is_file():
            check(path.stat().st_nlink == 1, 'Archivo compartido · '+str(path))


def profile():
    paths(DEST)
    owned(DEST/MARKER)
    marker = json.loads((DEST/MARKER).read_text())
    check(marker.get('schema') == 1 and marker.get('mode') in ('limpio', 'migrado'), 'Perfil 4.2.0 desconocido.')
    check((DEST/'grabaciones').is_dir() and os.access(DEST/'grabaciones', os.W_OK | os.X_OK),
          'Revisa la carpeta de grabaciones 4.2.0.')
    return marker


def source_check():
    paths(SOURCE)
    previous = SOURCE/'.om11g7.json'
    owned(previous)
    meta = json.loads(previous.read_text())
    check(meta.get('schema') == 1 and meta.get('mode') == 'migrado',
          'Se requiere el perfil RC.8 migrado y validado con OBS Studio.')
    check((SOURCE/DATA/'station.json').is_file(), 'Falta station.json de RC.8.')
    for name in ('.restore-journal.json', '.writer.lock'):
        check(not (SOURCE/DATA/name).exists(), 'Cierra o recupera RC.8 primero · '+name)
    owned(SOURCE/CONFIG)
    websocket_config(SOURCE)
    return station.normalize(SOURCE)


def copy_profile(out):
    # Skip only disposable process files and caches. Never follow links or copy recordings.
    skip = {'Cache', 'GPUCache', 'Code Cache', 'Crashpad', 'obs-browser', 'logs', 'profiler_data',
            '.engine-control.token', '.writer.lock', 'frontend-session.json', 'DevToolsActivePort'}
    manifest = {}
    for rel in (Path('perfil'), CONFIG):
        for folder, dirs, names in os.walk(SOURCE/rel, onerror=raise_error):
            base = Path(folder)
            relative = base.relative_to(SOURCE)
            (out/relative).mkdir(parents=True, exist_ok=True)
            for name in dirs[:] + names:
                item = base/name
                runtime = relative == DATA or DATA in relative.parents
                if ((not runtime and (name in skip or name.startswith('Singleton'))) or
                        (relative == DATA and name in {'.engine-control.token', '.writer.lock'})):
                    if name in dirs:
                        dirs.remove(name)
                    continue
                check(not item.is_symlink(), 'Enlace inesperado en el perfil · '+name)
                if name in dirs:
                    continue
                check(item.is_file(), 'Tipo de archivo inesperado · '+name)
                dest = out/relative/name
                digest = sha(item)
                shutil.copyfile(item, dest)
                check(sha(dest) == digest, 'Archivo modificado durante la copia · '+name)
                manifest[item] = digest
    return manifest


def raise_error(err):
    raise err


def output_settings(ini):
    # Preserve duplicate keys, active and fallback sections, and profile-specific values.
    paths = {('advout', 'recfilepath'), ('advout', 'fffilepath'), ('simpleoutput', 'filepath')}
    section = ''
    result = []
    for line in ini.read_text(encoding='utf-8-sig').splitlines():
        text = line.strip()
        if text.startswith('['):
            section = text[1:].partition(']')[0].strip().lower()
        elif text and not text.startswith((';', '#')):
            key, sep, value = text.partition('=')
            key = key.strip().lower()
            if sep and (section, key) not in paths:
                result.append((section, key, value))
    return result


def compare_profiles(out, files):
    root = CONFIG/'basic'
    for source, digest in files.items():
        rel = source.relative_to(SOURCE)
        if root not in rel.parents:
            continue
        if rel.name in ('basic.ini', 'basic.ini.bak') and rel.parent.parent == root/'profiles':
            check(output_settings(source) == output_settings(out/rel),
                  'Cambió la configuración de OBS durante la copia. Se cancela la migración.')
        else:
            check(sha(out/rel) == digest, 'Cambió un archivo del perfil o colección de OBS.')


def prepare(migrate=False, preview=False):
    idle()
    check(not DEST.exists() and not DEST.is_symlink(), '4.2.0 ya tiene una carpeta. No se sobrescribirá.')
    marker = {'schema': 1, 'mode': 'migrado' if migrate else 'limpio'}
    with tempfile.TemporaryDirectory(dir=HOME, prefix='.stdq420-') as tmp:
        out = Path(tmp)/'perfil-nuevo'
        out.mkdir(mode=0o700)
        (out/'grabaciones').mkdir()
        if migrate:
            count = source_check()
            files = copy_profile(out)
            marker['original'] = files[SOURCE/DATA/'station.json']
            check(station.normalize(out, write=True) == count, 'Cambió el inventario de gráficas.')
            compare_profiles(out, files)
            # Parsing with the real engine may upgrade legacy data. Discard all probe writes.
            trial = Path(tmp)/'ensayo'
            shutil.copytree(out/DATA, trial)
            probe(trial, True)
            check(all(sha(p) == digest for p, digest in files.items()), 'RC.8 cambió durante la copia.')
            print('Copia validada ·', count, 'fuentes de navegador ·', len(files), 'archivos verificados.')
        else:
            (out/DATA).mkdir(parents=True)
            probe(Path(tmp)/'ensayo')
        (out/MARKER).write_text(json.dumps(marker))
        idle()
        if preview:
            print('Ensayo terminado. No se creó el perfil definitivo.')
            return
        check(not DEST.exists() and not DEST.is_symlink(), 'El destino ha cambiado.')
        out.rename(DEST)
    print('Perfil', marker['mode'], '·', DEST, flush=True)


def private_session():
    # Match both local listeners to the installed binaries and this specific user profile.
    for port, exe, env in [(4456, Path('/usr/bin/obs'), 'XDG_CONFIG_HOME='+str((DEST/CONFIG).parent)),
                           (39087, APP/'obs-master', 'OBS_MASTER_USER_DATA='+str(DEST/'perfil'))]:
        table = subprocess.check_output(['ss', '-Hltnp', 'sport = :'+str(port)], text=True)
        ids = set(re.findall(r'pid=(\d+)', table))
        check(len(ids) == 1, 'No se identifica el proceso del puerto '+str(port))
        proc = Path('/proc')/ids.pop()
        check(proc.stat().st_uid == os.getuid() and (proc/'exe').resolve() == exe
              and os.fsencode(env) in (proc/'environ').read_bytes().split(b'\0'), 'Proceso ajeno a 4.2.0.')
    return websocket_config(DEST)


def websocket_config(root):
    config = root/CONFIG/'plugin_config/obs-websocket/config.json'
    owned(config)
    ws = json.loads(config.read_text())
    check(ws.get('server_enabled') is True and ws.get('auth_required') is True
          and ws.get('server_port') == 4456 and isinstance(ws.get('server_password'), str)
          and ws['server_password'], 'Revisa WebSocket privado.')
    return ws['server_password']


def wait_ready(child, linked=None):
    for _ in range(90):
        check(child.poll() is None, 'Aplicación cerrada. Revisa los registros privados en '+str(DEST))
        try:
            instance = health(39087, DEST/DATA, linked)
            if instance:
                return instance
        except (OSError, ValueError):
            pass
        time.sleep(.7)
    raise RuntimeError('No se confirmó el motor y su enlace. Revisa Ajustes OBS y ejecuta --estado.')


def start():
    check(os.getenv('DISPLAY') or os.getenv('WAYLAND_DISPLAY'), 'Usa una sesión gráfica.')
    if not DEST.exists():
        check(not SOURCE.exists(), 'Hay un perfil RC.8. Usa --ensayar y --migrar o elige --limpio.')
        prepare()
    migrated = profile()['mode'] == 'migrado'
    if migrated:
        check(Path('/usr/bin/obs').is_file(), 'Falta OBS Studio para el perfil migrado.')
        websocket_config(DEST)
        station.normalize(DEST)
    idle()
    env = {k: v for k, v in os.environ.items() if not k.startswith(
        ('OBS_MASTER_', 'STDQ_', 'ELECTRON_', 'CHROME_DEVEL_SANDBOX', 'NODE_OPTIONS'))}
    env.update(OBS_MASTER_USER_DATA=str(DEST/'perfil'), OBS_MASTER_ENGINE_PORT='39087',
               XDG_CONFIG_HOME=str(DEST/'config'), XDG_CACHE_HOME=str(DEST/'cache'),
               XDG_DATA_HOME=str(DEST/'data'), XDG_STATE_HOME=str(DEST/'state'))
    with (DEST/'master.log').open('a') as log:
        master = subprocess.Popen([APP/'obs-master'], cwd=DEST, env=env, stdout=log, stderr=log)
    instance = wait_ready(master)
    print('Motor READY · Perfil', DEST, '· Para cerrar usa Detener motor y salir.', flush=True)
    if migrated:
        obs = DEST/'obs-studio-lab'
        env['XAUTHORITY'] = env.get('XAUTHORITY') or str(HOME/'.Xauthority')
        env.update(HOME=str(obs), XDG_CONFIG_HOME=str(obs/'.config'), XDG_CACHE_HOME=str(obs/'.cache'),
                   XDG_DATA_HOME=str(obs/'.local/share'), XDG_STATE_HOME=str(obs/'.local/state'))
        with (DEST/'obs.log').open('a') as log:
            process = subprocess.Popen(['/usr/bin/obs', '--profile', 'STDQ-LAB', '--collection', 'STDQ-LAB'],
                                       cwd=obs, env=env, stdout=log, stderr=log)
        print('Espera la comprobación. Para cerrar, primero OBS y después 4.2.0.', flush=True)
        wait_ready(process, instance)
        station.running()
        print('Comprueba Protegido y la escena Program. Mantén abierta la terminal.', flush=True)
        process.wait()
    else:
        print('Perfil limpio. Configura la conexión a OBS Studio en Ajustes OBS.', flush=True)
    master.wait()


def returning():
    idle()
    marker = profile()
    if marker['mode'] == 'migrado':
        source_check()
        check(sha(SOURCE/DATA/'station.json') == marker['original'],
              'La estación de RC.8 cambió desde la copia. Revisa sus datos antes de volver.')
        print('Estación anterior verificada. Para volver a RC.8 ejecuta obs-master-rc8 --iniciar')
    else:
        print('Perfil limpio cerrado. Puedes volver a abrir tu aplicación anterior si está instalada.')
    print('4.2.0 y sus grabaciones se conservan. Los cambios posteriores no se sincronizan.')


def main():
    os.umask(0o077)
    bind()
    options = ('--verificar', '--ensayar', '--migrar', '--limpio', '--iniciar', '--estado',
               '--ajustar-ruta', '--retorno')
    args = sys.argv[1:] or ['--verificar']
    check(len(args) == 1 and args[0] in options, 'Opciones · '+' '.join(options))
    action = args[0]
    installed()
    if action == '--verificar':
        if DEST.exists():
            marker = profile()
            if marker['mode'] == 'migrado':
                station.normalize(DEST)
            print('Perfil', marker['mode'], '·', DEST)
        else:
            print('Sin perfil 4.2.0. RC.8 disponible para ensayo.' if SOURCE.is_dir()
                  else 'Sin perfil previo. --iniciar creará un perfil limpio.')
        return
    if action in ('--estado', '--ajustar-ruta'):
        migrated = profile()['mode'] == 'migrado'
        check(migrated or action == '--estado', 'El ajuste solo corresponde al perfil migrado.')
        check(health(39087, DEST/DATA), 'Motor 4.2.0 no disponible.')
        if migrated:
            station.normalize(DEST, live=True)
            station.running(allow=action == '--ajustar-ruta')
        else:
            print('Motor 4.2.0 READY. Perfil limpio. La conexión y las salidas se revisan en OBS.')
        return
    fd = os.open(HOME/'.obs-master-rc8.lock', os.O_CREAT | os.O_NOFOLLOW | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'wb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == '--iniciar':
            start()
        elif action == '--retorno':
            returning()
        else:
            prepare(action != '--limpio', action == '--ensayar')


if __name__ == '__main__':
    try:
        main()
    except (Exception, KeyboardInterrupt) as exc:
        reason = str(exc) if isinstance(exc, (RuntimeError, OSError)) else type(exc).__name__
        sys.exit('DETENIDO · '+reason+' · No inicies salidas.')
