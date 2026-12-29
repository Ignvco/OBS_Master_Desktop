"""OM-11G.4. No access to the user's OBS instance. Exercise the packaged launcher."""
import json
import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

package = sys.argv.pop(1)
sys.path.insert(0, package)
module = runpy.run_path(package)['prepare'].__globals__


class FirstLaunch(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        old = home / 'OBS-MASTER-OM11E13-R3'
        dest = home / 'OBS-MASTER-OM11E16'
        self.dest = dest
        self.old = old
        self.target = dest / 'grabaciones'
        self.cfg = dest / module['CONFIG']
        self.saved = old / module['CONFIG']
        overrides = patch.dict(module, H=home, OLD=old, DEST=dest, LAB=dest, OBS=self.cfg,
                               idle=lambda: None, confirm_private=lambda: True)
        overrides.start()
        self.addCleanup(overrides.stop)
        for path in [old/'perfil/.stdq-runtime', self.saved/'basic/scenes',
                     self.saved/'basic/profiles/STDQ-LAB', self.saved/'plugin_config/obs-websocket']:
            path.mkdir(parents=True)
        (self.saved/'plugin_config/obs-websocket/config.json').write_text(json.dumps(dict(
            auth_required=True, server_password='fixture', server_enabled=True, server_port=4456)))
        overlays = ('banner lower-third chapter section question quote scripture social '
                    'social-pill logo-bug ticker editorial waiting break outro').split()
        sources = [dict(id='browser_source', settings=dict(url='http://127.0.0.1:39087/?overlay='+name))
                   for name in overlays]
        (self.saved/'basic/scenes/ST.json').write_text(json.dumps(dict(name='STDQ-LAB', sources=sources)))
        self.profile = Path('basic/profiles/STDQ-LAB/basic.ini')
        self.current = str(old/'grabaciones')
        (self.saved/self.profile).write_text(
            '[General]\nName=STDQ-LAB\n[AdvOut]\nRecFilePath='+self.current+'\n[Other]\nName=Other\n')
        self.active = None
        self.writes = []
        self.methods = ['SetRecordDirectory', 'GetReplayBufferStatus']
        self.accept = True
        self.collection = 'STDQ-LAB'

    def rpc(self, method, **data):
        if method == 'GetProfileList':
            return dict(currentProfileName='STDQ-LAB')
        if method == 'GetSceneCollectionList':
            return dict(currentSceneCollectionName=self.collection)
        if method.endswith('Status'):
            return dict(outputActive=self.active==method)
        if method == 'GetRecordDirectory':
            return dict(recordDirectory=self.current)
        if method == 'GetVersion':
            return dict(availableRequests=self.methods)
        self.assertEqual(method, 'SetRecordDirectory')
        self.assertEqual(data, dict(recordDirectory=str(self.target)))
        self.writes.append(data)
        if self.accept:
            self.current = data['recordDirectory']
        return {}

    def test_clone_rebases_all_explicit_obs_roots_without_touching_source(self):
        keys = ['Profiles', 'SceneCollections', 'Configuration', 'PluginManagerSettings']
        text = '[Locations]\r\n'+''.join(key+'='+str(self.saved.parent)+'\r\n' for key in keys)
        raw = (text+'[Other]\r\nProfiles=/keep').encode('utf-8-sig')
        for name in ('global.ini', 'global.ini.bak'):
            (self.saved/name).write_bytes(raw)
        self.assertTrue(module['prepare']())
        for name in ('global.ini', 'global.ini.bak'):
            self.assertEqual((self.saved/name).read_bytes(), raw)
            self.assertEqual((self.cfg/name).read_bytes(),
                             raw.replace(bytes(self.saved.parent), bytes(self.cfg.parent)))
        self.assertIn(self.current, (self.saved/self.profile).read_text())
        self.assertEqual((self.cfg/self.profile).read_text().count(str(self.target)), 2)
        module['workspace']()

    def test_correct_first_launch_and_restart_do_not_write(self):
        self.current = str(self.target)
        for first in (True, False):
            created = module['prepare']()
            self.assertIs(created, first)
            module['route'](self.rpc, first_launch=created)
        self.assertFalse(self.writes)

    def test_first_launch_fixes_only_once_and_rechecks_on_restart(self):
        for first in (True, False):
            created = module['prepare']()
            self.assertIs(created, first)
            module['route'](self.rpc, first_launch=created)
            self.assertEqual(len(self.writes), 1)
            self.assertEqual(self.current, str(self.target))

    def test_previous_r2_lab_folder(self):
        self.current = str(self.old.parent/'OBS-MASTER-OM11E6-R2/obs-studio-lab')+'/'
        module['route'](self.rpc, first_launch=module['prepare']())
        self.assertEqual(len(self.writes), 1)

    def test_unknown_path_and_existing_installation_stay_untouched(self):
        module['prepare']()
        for path, first in [(self.current, False), ('/other/grabaciones', True),
                            (None, True), ('', True), ('grabaciones', True)]:
            self.current = path
            with self.assertRaises(RuntimeError):
                module['route'](self.rpc, first_launch=first)
        self.assertFalse(self.writes)

    def test_refuses_live_external_root_and_misnamed_profile(self):
        p = self.saved/self.profile
        initial = p.read_text()
        p.write_text(initial.replace('Name=STDQ-LAB', 'Name=PROD'))
        with self.assertRaises(RuntimeError):
            module['prepare']()
        self.assertFalse(self.dest.exists())
        p.write_text(initial)
        module['prepare']()
        (self.cfg/'global.ini').write_text('[Locations]\nProfiles=/external')
        with self.assertRaises(RuntimeError):
            module['workspace'](live=True)
        with self.assertRaises(RuntimeError):
            module['route'](self.rpc, first_launch=True)
        self.assertFalse(self.writes)

    def test_reject_active_outputs_and_unknown_replay_status(self):
        module['prepare']()
        for name in ('GetStreamStatus','GetRecordStatus','GetVirtualCamStatus','GetReplayBufferStatus'):
            self.active = name
            with self.assertRaises(RuntimeError):
                module['route'](self.rpc, first_launch=True)
        self.active = None
        for self.methods in (['GetReplayBufferStatus'], ['SetRecordDirectory']):
            with self.assertRaises(RuntimeError):
                module['route'](self.rpc, first_launch=True)
        self.assertFalse(self.writes)

    def test_matching_route_still_checks_every_output_without_writing(self):
        module['prepare']()
        self.current = str(self.target)
        for name in ('GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus', 'GetReplayBufferStatus'):
            self.active = name
            with self.subTest(output=name), self.assertRaisesRegex(RuntimeError, name):
                module['route'](self.rpc)
        self.assertFalse(self.writes)

    def test_replay_unknown_is_not_an_inactive_output(self):
        module['prepare']()
        for path in (self.current, str(self.target)):
            self.current = path
            for bad in (None, {}, {'outputActive': None}, {'outputActive': 0}, {'outputActive': 'false'}):
                def rpc(method, **data):
                    return bad if method == 'GetReplayBufferStatus' else self.rpc(method, **data)
                with self.subTest(path=path, reply=bad), self.assertRaisesRegex(RuntimeError, 'sin verificar'):
                    module['route'](rpc, first_launch=True)
        self.assertFalse(self.writes)

    def test_replay_starts_after_folder_change_no_second_write(self):
        def rpc(method, **data):
            if self.writes:
                self.active = 'GetReplayBufferStatus'
            return self.rpc(method, **data)
        with self.assertRaisesRegex(RuntimeError, 'GetReplayBufferStatus'):
            module['route'](rpc, first_launch=module['prepare']())
        self.assertEqual(len(self.writes), 1)

    def test_both_startup_gates_require_healthy_desktop_engine(self):
        sample = dict(service='graphics-engine', mode='desktop', version='4.2.0-rc.8',
                      protocolVersion=1, instanceId='lab-1', status='READY', readiness=True,
                      liveness=True, ok=True, persistenceStatus='OK', recoveryStatus='CLEAN',
                      pendingWrites=0, obsControlConnected=True)
        for instance in (None, 'lab-1'):
            ready = lambda h: module['engine_ready'](h, linked_instance=instance)
            self.assertTrue(ready(sample))
            self.assertTrue(ready(dict(sample, recoveryStatus='RECOVERED')))
            self.assertFalse(ready(None))
            for key in sample.keys() - {'obsControlConnected'}:
                h = sample.copy()
                del h[key]
                with self.subTest(missing=key):
                    self.assertFalse(ready(h))
            for change in [dict(mode='web'), dict(service='other'), dict(protocolVersion=True),
                           dict(instanceId=''), dict(recoveryBlocked=True), dict(pendingWrites=False),
                           dict(pendingWrites=1), dict(recoveryStatus='UNKNOWN'), dict(status='DEGRADED'),
                           dict(persistenceStatus='CORRUPT'), dict(liveness=False), dict(readiness=False)]:
                with self.subTest(change=change):
                    self.assertFalse(ready(dict(sample, **change)))
        self.assertFalse(module['engine_ready'](sample, linked_instance='lab-2'))
        disconnected = dict(sample, obsControlConnected=False)
        self.assertTrue(module['engine_ready'](disconnected))
        self.assertFalse(module['engine_ready'](disconnected, linked_instance='lab-1'))

    def test_reject_collection_change_or_redirected_target(self):
        module['prepare']()
        self.collection = 'PROD'
        with self.assertRaises(RuntimeError):
            module['route'](self.rpc, first_launch=True)
        self.collection = 'STDQ-LAB'
        self.target.rmdir()
        self.target.symlink_to(self.old)
        with self.assertRaises(RuntimeError):
            module['route'](self.rpc, first_launch=True)
        self.assertFalse(self.writes)

    def test_refuse_unconfirmed_write_without_retry(self):
        self.accept = False
        with self.assertRaisesRegex(RuntimeError, 'otra carpeta'):
            module['route'](self.rpc, first_launch=module['prepare']())
        self.assertEqual(len(self.writes), 1)

    def test_authenticated_first_launch_then_reconnect(self):
        """Run a real client twice against a loopback-only OBS WebSocket test server."""
        import threading
        from websockets.sync.client import connect
        from websockets.sync.server import serve

        errors = []
        persisted = self.old.parent / 'fake-obs-path'
        persisted.write_text(self.current)

        def handler(sock):
            try:
                sock.send(json.dumps(dict(op=0, d=dict(authentication=dict(
                    salt='fixture-salt', challenge='test-challenge')))))
                auth = json.loads(sock.recv(timeout=4))
                secret = module['digest']('fixture'+'fixture-salt')
                self.assertEqual(auth['op'], 1)
                self.assertEqual(auth['d']['authentication'], module['digest'](secret+'test-challenge'))
                sock.send(json.dumps(dict(op=2, d=dict(rpcVersion=1))))
                for raw in sock:
                    request = json.loads(raw)
                    self.assertEqual(request['op'], 6)
                    d = request['d']
                    self.current = persisted.read_text()
                    answer = self.rpc(d['requestType'], **d['requestData'])
                    if d['requestType'] == 'SetRecordDirectory':
                        persisted.write_text(self.current)
                    sock.send(json.dumps(dict(op=7, d=dict(
                        requestId=d['requestId'], requestStatus=dict(result=True, code=100),
                        responseData=answer))))
            except Exception as exc:
                errors.append(exc)
                raise

        def simulated_connect(url, **kwargs):
            self.assertEqual(url, 'ws://127.0.0.1:4456')
            return connect(endpoint, **kwargs)

        with serve(handler, '127.0.0.1', 0) as server:
            endpoint = 'ws://127.0.0.1:'+str(server.socket.getsockname()[1])
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with patch.dict(module, local=lambda: 'fixture', connect=simulated_connect):
                    for first in (True, False):
                        created = module['prepare']()
                        self.assertIs(created, first)
                        module['workspace']()
                        module['running'](first_launch=created)
                        self.assertEqual(persisted.read_text(), str(self.target))
                        self.assertEqual(len(self.writes), 1)
            finally:
                server.shutdown()
                thread.join(3)
        self.assertEqual(errors, [])

    def test_operator_change_on_disk_is_preserved(self):
        module['prepare']()
        ini = self.cfg/self.profile
        changed = ini.read_text().replace(str(self.target), '/operator')
        ini.write_text(changed)
        self.assertFalse(module['prepare']())
        with self.assertRaises(RuntimeError):
            module['workspace']()
        self.assertEqual(ini.read_text(), changed)


if __name__ == '__main__':
    unittest.main(verbosity=2)
