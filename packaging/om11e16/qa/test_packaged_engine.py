"""OM-11G.6. Check the extracted LAB payload and restart it on isolated loopback ports."""
import json
import os
from pathlib import Path
import runpy
import select
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

app = Path(sys.argv[1]).resolve()
source = Path(__file__).resolve().parents[1] / 'launcher'
package = app / 'lab.pyz'
files = {p.relative_to(source).as_posix(): p for p in source.rglob('*')
         if p.is_file() and p.suffix != '.pyc' and '__pycache__' not in p.parts}
with zipfile.ZipFile(package) as archive:
    assert archive.testzip() is None and sorted(archive.namelist()) == sorted(files)
    for name, path in files.items():
        assert archive.read(name) == path.read_bytes(), name
sys.path.insert(0, str(package))
launcher = runpy.run_path(str(package))
asar = app / 'resources/app.asar'
assert launcher['sha'](asar) == launcher['ASAR']
print('PASS · Lanzador y aplicación verificados ·', len(files), 'archivos del lanzador')

client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
instances = set()
with tempfile.TemporaryDirectory() as temp:
    data = Path(temp) / 'data'
    env = dict(HOME=temp, PATH=os.environ['PATH'], STDQ_DATA_DIR=str(data),
               STDQ_STATIC_DIR=str(asar / 'dist'), ELECTRON_RUN_AS_NODE='1', OBS_MASTER_ENGINE_PORT='0')
    for attempt in (1, 2):
        command = [app / 'obs-master', asar / 'compiled/desktop-app/graphicsEngine.js']
        with subprocess.Popen(command, cwd=temp, env=env, stdout=subprocess.PIPE) as engine:
            try:
                assert select.select([engine.stdout], [], [], 12)[0], 'Tiempo de arranque agotado'
                event = json.loads(engine.stdout.readline())
                assert event['event'] == 'ready' and 0 < event['port'] <= 65535
                addr = f"http://127.0.0.1:{event['port']}/api/station/health"
                with client.open(addr, timeout=3) as response:
                    health = json.load(response)
                assert launcher['engine_ready'](health)
                instance = health['instanceId']
                assert instance == event['instanceId'] and instance not in instances
                instances.add(instance)
                assert health['obsControlConnected'] is False
                assert not launcher['engine_ready'](health, linked_instance=instance)
                print('Arranque', attempt, health['version'], health['status'],
                      health['persistenceStatus'], health['recoveryStatus'], health['pendingWrites'])
            finally:
                engine.terminate()
                try:
                    engine.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    engine.kill()
                    raise
            assert engine.returncode == 0
            for name in ('.engine-control.token', '.writer.lock'):
                assert not (data / name).exists(), name
print('PASS · Reinicio con nueva instancia y cierre limpio sin conectar OBS')
