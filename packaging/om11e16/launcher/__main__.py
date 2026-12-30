"""OM-11E.16 · RC8 aislada. No instala paquetes ni altera las carpetas originales."""
from pathlib import Path
import re, hashlib, json, os, shutil, stat, subprocess, sys, tempfile, time, urllib.request
H=Path.home()
OLD=H/'OBS-MASTER-OM11E13-R3'
DEST=H/'OBS-MASTER-OM11E16'
APP=Path(sys.argv[0]).resolve().parent
LAB=DEST
SANDBOX=Path('/opt/obs-master/chrome-sandbox')
R3_ASAR='79ac8db197ca02f81f148fa8050283992ee9114b0250087d898ee0b2f8712987'
EXPECTED_VERSION='4.2.0-rc.8'
ASAR='3648e7a38b6c7a33ffd482e613ef488e8e8acf32c527144084c2401eb7868f0b'
SBH='f16e2562837856845cfc8ebf4aa7f78b57fdadc6b69130509b1db87ce5d2f869'
CONFIG=Path('obs-studio-lab/.config/obs-studio')
OBS=DEST/CONFIG
BASE='http://127.0.0.1:39087'
import base64,uuid,fcntl
from websockets.sync.client import connect
def check(b,msg):
    if not b: raise RuntimeError(msg)
def sha(p):
    with p.open('rb') as f:return hashlib.file_digest(f,'sha256').hexdigest()
def idle():
    check(subprocess.run(['pgrep','-x','obs|obs-master'],stdout=subprocess.DEVNULL).returncode==1,'Cierra OBS y usa Detener motor y salir en RC.8 LAB.')
    check(not subprocess.check_output(['ss','-Hltn','( sport = :39087 or sport = :3000 or sport = :4455 or sport = :4456 )'],stderr=subprocess.STDOUT).strip(),'Revisar puertos ocupados')
def recording_ini(ini,write):
    """Edit only folder keys in the private staging copy. Preserve all other lines."""
    check(ini.is_file() and ini.resolve()==ini, 'Perfil LAB enlazado o ausente')
    target=os.fsencode(DEST/'grabaciones')
    raw=ini.read_bytes()
    check(b'\x00' not in raw,'Formato basic.ini incompatible')
    bom=b'\xef\xbb\xbf' if raw.startswith(b'\xef\xbb\xbf') else b''
    lines=raw[len(bom):].splitlines(keepends=True)
    nl=b'\r\n' if b'\r\n' in raw else b'\n'
    def scan():
        sections={}
        values={}
        group=b''
        for idx,line in enumerate(lines):
            txt=line.strip()
            m=re.fullmatch(rb'\[([^]]+)\](?:\s*[;#].*)?',txt)
            if m:
                group=m[1].strip().lower()
                if group in (b'advout',b'simpleoutput'):
                    check(group not in sections,'Sección de salida duplicada en basic.ini')
                    sections[group]=idx
                continue
            if txt.startswith((b'#',b';')) or b'=' not in txt:continue
            key,value=txt.split(b'=',1)
            values.setdefault((group,key.strip().lower()),[]).append((idx,value.strip().strip(b'"').rstrip(b'/')))
        return sections,values
    sections,values=scan()
    if write:
        check(OLD not in ini.parents and DEST not in ini.parents,'Solo se prepara una copia temporal')
        for group,label,keys in [(b'advout',b'AdvOut',(b'RecFilePath',b'FFFilePath')),
                                (b'simpleoutput',b'SimpleOutput',(b'FilePath',))]:
            sections,values=scan()
            if group not in sections:
                if lines and not lines[-1].endswith((b'\n',b'\r')):lines[-1]+=nl
                lines.append(b'['+label+b']'+nl)
                sections[group]=len(lines)-1
            inserts=[]
            for key in keys:
                existing=values.get((group,key.lower()),[])
                if not existing and key==b'FFFilePath':continue
                canonical=key+b'='+target+nl
                if existing:
                    for idx,_ in existing:lines[idx]=canonical
                else:inserts.append(canonical)
            i=sections[group]
            if inserts and not lines[i].endswith((b'\n',b'\r')):lines[i]+=nl
            lines[i+1:i+1]=inserts
        ini.write_bytes(bom+b''.join(lines))
        return recording_ini(ini,False)
    paths=values.get((b'advout',b'recfilepath'),[])
    check(paths and all(v==target for _,v in paths),'En OM11E16 revisa Salida > Grabación. Carpeta esperada '+str(DEST/'grabaciones'))
    for group,key in [(b'simpleoutput',b'filepath'),(b'advout',b'fffilepath')]:
        check(all(v==target for _,v in values.get((group,key),[])),'La ruta alternativa del perfil OM11E16 es diferente')

def profile_locations(cfg, staging=False):
    """Keep OBS 32 location overrides inside this XDG root, never edit a live profile."""
    target = os.fsencode((DEST / CONFIG).parent)
    keys = {b'configuration', b'profiles', b'scenecollections', b'pluginmanagersettings'}
    for name in ('global.ini', 'global.ini.bak'):
        path = cfg / name
        check(path.resolve() == path, 'Archivo de configuración enlazado')
        if not path.exists():
            continue  # No overrides. OBS uses XDG_CONFIG_HOME by default.
        check(path.is_file(), 'Configuración de OBS no válida')
        raw = path.read_bytes()
        check(b'\0' not in raw, 'Configuración de OBS incompatible')
        bom = b'\xef\xbb\xbf' if raw.startswith(b'\xef\xbb\xbf') else b''
        lines = raw[len(bom):].splitlines(keepends=True)
        locations = False
        for i, line in enumerate(lines):
            text = line.strip()
            if text.startswith(b'['):
                locations = text.partition(b']')[0][1:].strip().lower() == b'locations'
                continue
            key, sep, value = text.partition(b'=')
            if not (locations and sep and key.strip().lower() in keys):
                continue
            if staging:
                # Only rewrite the private copy, using its final location after rename.
                lines[i] = key.strip() + b'=' + target + line[len(line.rstrip(b'\r\n')):]
            else:
                check(value.strip().rstrip(b'/') == target,
                      'OBS tiene una ubicación externa en '+name+' [Locations]. Revisa la copia LAB.')
        if staging and bom + b''.join(lines) != raw:
            check(OLD not in path.parents and DEST not in path.parents, 'Solo se prepara una copia temporal')
            path.write_bytes(bom + b''.join(lines))

def normalize(root,write=False,live=False):
    cfg=root/CONFIG
    if root != OLD:
        profile_locations(cfg, staging=write)
    ws=json.loads((cfg/'plugin_config/obs-websocket/config.json').read_text())
    check(ws.get('server_enabled') and ws.get('server_password') and ws.get('auth_required') and ws.get('server_port')==4456,'Revisa WebSocket LAB')
    scenes=list((cfg/'basic/scenes').glob('*.json'))
    check(len(scenes)==1,'Se requiere solo la colección LAB')
    scene=scenes[0]
    raw=scene.read_text()
    doc=json.loads(raw)
    check(doc.get('name')=='STDQ-LAB','Colección inesperada')
    wanted=set('banner lower-third chapter section question quote scripture social social-pill logo-bug ticker editorial waiting break outro'.split())
    urls=[x.get('settings',{}).get('url') for x in doc.get('sources',[]) if x.get('id')=='browser_source' or x.get('versioned_id')=='browser_source']
    allowed={base+k for k in wanted for base in ('http://127.0.0.1:39087/?overlay=','http://localhost:39087/?overlay=')}
    standard=[u.split('=')[1] for u in urls if u in allowed]
    custom=[u.split('=')[1] for u in urls if isinstance(u,str) and re.fullmatch(r'http://(?:127[.]0[.]0[.]1|localhost|\[::1\]):39087/[?]overlayId=gfx-[a-f0-9]{24,32}',u)]
    check(set(standard)==wanted and len(standard)==15 and len(custom)==len(set(custom)) and len(urls)==15+len(custom),'Revisa las URL de las fuentes de navegador LAB')
    profiles=list((cfg/'basic/profiles').glob('*/basic.ini'))
    valid=[]
    for profile in profiles:
        check(profile.resolve()==profile and profile.is_file(), 'Perfil enlazado o ausente')
        names = []
        general = False
        for line in profile.read_text(encoding='utf-8-sig').splitlines():
            if line.strip().startswith('['):
                general = line.strip().lower() == '[general]'
            elif general:
                key, separator, value = line.partition('=')
                if separator and key.strip().lower() == 'name':
                    names.append(value.strip())
        if names == ['STDQ-LAB'] or (not names and profile.parent.name == 'STDQ-LAB'):
            valid.append(profile)
    check(len(valid)==1,'Falta perfil STDQ-LAB o existe más de uno')
    if root!=OLD and not live:
        recording_ini(valid[0],write)
        if write:
            backup=valid[0].with_name('basic.ini.bak')
            if backup.is_file():recording_ini(backup,True)
    return len(urls)
def copyprofiles(out):
    for rel in [Path('perfil'),CONFIG]:
        src=OLD/rel
        check(src.is_dir() and src.resolve()==src,'Ruta original inesperada')
        def skip(folder,items):
            ignored=[]
            for n in items:
                p=Path(folder)/n
                if p.is_symlink() or not (p.is_dir() or p.is_file()) or n.startswith('Singleton') or n in ['.writer.lock','Cache','GPUCache','Code Cache','Crashpad','obs-browser','logs','profiler_data']:
                    ignored.append(n)
            return ignored
        shutil.copytree(src,out/rel,ignore=skip)
    (out/'grabaciones').mkdir()
    normalize(out,True)
    check((out/'perfil/.stdq-runtime').is_dir(),'No se copió el directorio de datos')
def digest(t): return base64.b64encode(hashlib.sha256(t.encode()).digest()).decode()
def local():
    check(os.getuid()!=0 and LAB==LAB.resolve()==Path('/home/broadcast')/LAB.name and OBS.resolve()==OBS,'Cuenta o ruta LAB incorrecta')
    for port,exe,env in [(4456,Path('/usr/bin/obs'),b'XDG_CONFIG_HOME='+os.fsencode(OBS.parent)),(39087,APP/'obs-master',b'OBS_MASTER_USER_DATA='+os.fsencode(LAB/'perfil'))]:
        lines=subprocess.check_output(['ss','-Hltnp','sport = :'+str(port)],text=True)
        ids=set(re.findall(r'pid=(\d+)',lines))
        check(len(ids)==1,'No se identifica el proceso local en '+str(port))
        proc=Path('/proc')/ids.pop()
        check((proc/'exe').resolve()==exe and env in (proc/'environ').read_bytes().split(b'\0'),'Proceso ajeno al LAB en '+str(port))
    cfg=json.loads((OBS/'plugin_config/obs-websocket/config.json').read_text())
    check(cfg.get('auth_required') and cfg.get('server_port')==4456 and cfg.get('server_password'),'Verifica autenticación de OBS LAB')
    return cfg['server_password']
def receive(ws,op):
    m=json.loads(ws.recv(timeout=6))
    check(m['op']==op,'Respuesta inesperada de WebSocket')
    return m['d']
def session(ws,password):
    auth=receive(ws,0)['authentication']
    ws.send(json.dumps(dict(op=1,d=dict(rpcVersion=1,eventSubscriptions=0,authentication=digest(digest(password+auth['salt'])+auth['challenge'])))))
    receive(ws,2)
    def rpc(name,**data):
        check(name.startswith('Get') or name=='SetRecordDirectory' and data=={'recordDirectory':str(DEST/'grabaciones')},'Petición fuera de alcance')
        rid=uuid.uuid4().hex
        ws.send(json.dumps(dict(op=6,d=dict(requestType=name,requestId=rid,requestData=data))))
        d=receive(ws,7)
        if name=='GetReplayBufferStatus' and d['requestId']==rid and not d['requestStatus']['result'] and d['requestStatus'].get('comment')=='Replay buffer is not available.':
            return {'outputActive':False}
        check(d['requestId']==rid and d['requestStatus']['result'],name+' rechazado por OBS, código '+str(d['requestStatus']['code']))
        return d.get('responseData',{})
    return rpc
def confirm_private():
    # Check both the XDG environment and the OBS log actually open in that tree.
    local()
    ids=set(re.findall(r'pid=(\d+)',subprocess.check_output(['ss','-Hltnp','sport = :4456'],text=True)))
    check(len(ids)==1,'No se identifica OBS LAB')
    fds=Path('/proc')/ids.pop()/'fd'
    logroot=OBS/'logs'
    check(logroot.resolve()==logroot and (OBS/'basic/profiles').resolve()==OBS/'basic/profiles','Se detectó una ruta enlazada')
    for fd in fds.iterdir():
        try:
            path=Path(os.readlink(fd))
            if path.parent==logroot and path.suffix=='.txt' and path.is_file():return True
        except OSError:continue
    return False

def workspace(live=False):
    check(DEST.resolve()==DEST and OLD.resolve()==OLD,'Ruta LAB enlazada')
    base=DEST if DEST.exists() else OLD
    for d in [base/'perfil/.stdq-runtime',base/CONFIG,base/CONFIG/'basic/profiles',base/CONFIG/'basic/scenes']:
        check(d.is_dir() and d.resolve()==d,'Falta una carpeta LAB privada · '+str(d))
    if base==OLD:
        check(sha(OLD/'app/opt/obs-master/resources/app.asar')==R3_ASAR,'El origen R3 no coincide')
    if base==DEST:
        for d in [DEST/'grabaciones',DEST/'state',DEST/'config',DEST/'cache',DEST/'data',DEST/'obs-studio-lab',DEST/'master.log',DEST/'obs.log']:
            check(d.resolve()==d,'No se admiten enlaces en las rutas de trabajo')
        check((DEST/'grabaciones').is_dir() and os.access(DEST/'grabaciones',os.W_OK|os.X_OK),'Carpeta de grabación no disponible')
    return base,normalize(base,live=live)

def validate(live=False):
    check(os.getuid()!=0 and H==Path('/home/broadcast'),'Usa la cuenta broadcast, sin sudo')
    check(sha(APP/'resources/app.asar')==ASAR,'Aplicación distinta de la compilación verificada de OM-11G.5')
    check(sha(APP/'obs-master')=='fc96d460c1647efaaf98726eb8e2c28aef58c1bc57055bb83571819bac6c1c11','Electron inesperado')
    s=SANDBOX.stat()
    check((APP/'chrome-sandbox').resolve()==SANDBOX and s.st_uid==s.st_gid==0 and stat.S_IMODE(s.st_mode)==0o4755 and sha(SANDBOX)==SBH,'Revisa el sandbox instalado de RC.7')
    check(Path('/usr/bin/obs').is_file(),'Falta OBS Studio')
    base,count=workspace(live)
    print('RC.8 OM-11G.6 · binarios correctos ·',count,'URL de navegador en la colección guardada ·',base,flush=True)
    print('Destino de grabación de OM-11E.16 ·',DEST/'grabaciones',flush=True)

def prepare():
    idle()
    if DEST.exists():return False
    with tempfile.TemporaryDirectory(dir=H,prefix='.stdq-om16-') as t:
        out=Path(t)/'copy'
        out.mkdir(mode=0o700)
        copyprofiles(out)
        idle()
        check(not DEST.exists() and not DEST.is_symlink(),'El destino ya existe')
        out.rename(DEST)
    print('Copia inicial terminada. R3 permanece en',OLD,flush=True)
    return True

def verify_session(r):
    check(r('GetProfileList')['currentProfileName']=='STDQ-LAB' and r('GetSceneCollectionList')['currentSceneCollectionName']=='STDQ-LAB','Perfil o colección incorrectos')
    for name in ('GetStreamStatus','GetRecordStatus','GetVirtualCamStatus','GetReplayBufferStatus'):
        reply = r(name)
        active = reply.get('outputActive') if isinstance(reply, dict) else None
        check(type(active) is bool, 'Estado de salida sin verificar · '+name)
        check(not active, 'Salida activa · '+name)

def inherited_route(value):
    # Never infer consent from a common suffix such as "/grabaciones".
    previous = H / 'OBS-MASTER-OM11E6-R2'
    allowed = {OLD/'grabaciones', previous/'grabaciones', previous/'obs-studio-lab'}
    return isinstance(value, str) and value.rstrip('/') in {str(path) for path in allowed}

def verify_write_target(expected):
    check(expected.resolve()==expected and expected.is_dir() and os.access(expected, os.W_OK|os.X_OK),
          'El destino de grabación dejó de ser una carpeta privada disponible')
    check(confirm_private(), 'No se confirmó el registro privado de OBS OM11E16')
    profile_locations(DEST / CONFIG)
    profiles = DEST / CONFIG / 'basic/profiles'
    files = list(profiles.glob('*/basic.ini'))
    check(files, 'Perfil privado de OBS ausente')
    for ini in files:
        check(ini.resolve()==ini and ini.is_file() and ini.stat().st_nlink==1,
              'Archivo de perfil compartido o enlazado')

def route(r,allow=False,*,first_launch=False):
    expected = DEST/'grabaciones'
    def read():
        return r('GetRecordDirectory').get('recordDirectory')
    def match(value):
        return (isinstance(value, str) and Path(value).is_absolute()
                and Path(value).resolve()==expected)

    verify_session(r)
    current = read()
    if not match(current):
        check(allow or (first_launch and inherited_route(current)),
              'Ruta efectiva distinta. No grabes. Revisa el destino y usa --ajustar-ruta solo si quieres cambiarlo.')
        api = r('GetVersion').get('availableRequests', [])
        check('SetRecordDirectory' in api, 'OBS no ofrece el ajuste de carpeta')
        check('GetReplayBufferStatus' in api, 'No se puede verificar el búfer de repetición')
        verify_write_target(expected)
        verify_session(r)
        check(read()==current, 'Cambió la carpeta durante la comprobación')
        r('SetRecordDirectory',recordDirectory=str(expected))
        verify_session(r)
        check(match(read()), 'OBS informa otra carpeta. No grabes.')
        print('Carpeta heredada corregida en el primer arranque.' if first_launch
              else 'Ajuste manual de carpeta confirmado.', flush=True)
    print('OBS confirmó perfil, colección, salidas inactivas y carpeta de grabación',expected,flush=True)

def running(allow=False,*,first_launch=False):
    pwd=local()
    with connect('ws://127.0.0.1:4456',proxy=None,open_timeout=5,close_timeout=2) as ws:
        route(session(ws,pwd),allow,first_launch=first_launch)

def engine_ready(h, *, linked_instance=None):
    # Both startup gates must refer to the same healthy desktop engine.
    if not isinstance(h, dict):
        return False
    instance = h.get('instanceId')
    return (
        h.get('service') == 'graphics-engine' and h.get('mode') == 'desktop'
        and h.get('version') == EXPECTED_VERSION
        and type(h.get('protocolVersion')) is int and h['protocolVersion'] == 1
        and isinstance(instance, str) and bool(instance.strip())
        and h.get('status') == 'READY'
        and all(h.get(k) is True for k in ('ok', 'liveness', 'readiness'))
        and h.get('persistenceStatus') == 'OK'
        and h.get('recoveryStatus') in ('CLEAN', 'RECOVERED')
        and h.get('recoveryBlocked', False) is False
        and type(h.get('pendingWrites')) is int and h['pendingWrites'] == 0
        and (linked_instance is None or
             (instance == linked_instance and h.get('obsControlConnected') is True))
    )

def start():
    check(os.environ.get('DISPLAY'),'Usa la sesión gráfica del Lenovo')
    first_launch = prepare()
    workspace()
    env={k:v for k,v in os.environ.items() if not k.startswith(('STDQ_','OBS_MASTER_','ELECTRON_','CHROME_DEVEL_SANDBOX','NODE_OPTIONS'))}
    env['XAUTHORITY']=env.get('XAUTHORITY') or str(H/'.Xauthority')
    env.update(OBS_MASTER_USER_DATA=str(DEST/'perfil'),OBS_MASTER_ENGINE_PORT='39087',XDG_CONFIG_HOME=str(DEST/'config'),XDG_CACHE_HOME=str(DEST/'cache'),XDG_DATA_HOME=str(DEST/'data'),XDG_STATE_HOME=str(DEST/'state'))
    idle()
    with (DEST/'master.log').open('a') as log:
        master=subprocess.Popen([APP/'obs-master'],cwd=DEST,env=env,stdout=log,stderr=log)
    print('Para cerrar, primero OBS y luego Detener motor y salir en RC.8.',flush=True)
    http=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def state():
        with http.open(BASE+'/api/station/health',timeout=2) as f:return json.load(f)
    for i in range(80):
        check(master.poll() is None,'RC.8 cerrada. Revisa master.log')
        try:h=state()
        except (OSError,ValueError):h={}
        if engine_ready(h):break
        time.sleep(.5)
    else:raise RuntimeError('Motor sin disponibilidad. OBS no se abrió.')
    engine_id = h['instanceId']
    print('Motor READY · persistencia OK · recuperación',h.get('recoveryStatus'),flush=True)
    obs=DEST/'obs-studio-lab'
    env.update(HOME=str(obs),XDG_CONFIG_HOME=str(obs/'.config'),XDG_CACHE_HOME=str(obs/'.cache'),XDG_DATA_HOME=str(obs/'.local/share'),XDG_STATE_HOME=str(obs/'.local/state'))
    with (DEST/'obs.log').open('a') as log:
        proc=subprocess.Popen(['/usr/bin/obs','--profile','STDQ-LAB','--collection','STDQ-LAB'],cwd=obs,env=env,stdout=log,stderr=log)
    print('Espera la comprobación de ruta. No inicies salidas.',flush=True)
    for i in range(60):
        check(proc.poll() is None,'OBS cerrado. Revisa obs.log')
        try:
            h=state()
            if engine_ready(h, linked_instance=engine_id):break
        except (OSError,ValueError):pass
        time.sleep(1)
    else:raise RuntimeError('No se confirmó el enlace con el mismo motor disponible. Revisa OBS LAB y el motor antes de continuar.')
    running(first_launch=first_launch)
    print('Comprueba Protegido y Program. Deja esta terminal abierta.',flush=True)
    proc.wait()
    master.wait()

def main():
    os.umask(0o077)
    option=sys.argv[1:] or ['--verificar']
    check(len(option)==1 and option[0] in ('--iniciar','--verificar','--estado','--ajustar-ruta'),'Usa --verificar, --iniciar, --estado o --ajustar-ruta')
    validate(option[0] in ("--estado","--ajustar-ruta"))
    if option[0]=='--verificar':
        print('Verificación local sin iniciar aplicaciones. La ruta efectiva se confirma con el LAB abierto.')
    elif option[0]=='--iniciar':
        with (H/'.stdq-om11e16.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
            start()
    else:
        check(DEST.is_dir(),'Inicia primero el LAB OM11E16')
        running(option[0]=='--ajustar-ruta')
if __name__=='__main__':
    try:main()
    except (Exception,KeyboardInterrupt) as e:
        sys.exit('DETENIDO · '+(str(e) if isinstance(e,(RuntimeError,OSError)) else type(e).__name__)+' · No inicies salidas.')
