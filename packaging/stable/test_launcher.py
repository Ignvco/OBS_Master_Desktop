"""Tests use an extracted candidate, two disposable homes and a synthetic OBS profile."""
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

app = Path(sys.argv.pop(1)).resolve()
sys.path.insert(0, str(app/'station.pyz'))
m = runpy.run_path(sys.path[0])['prepare'].__globals__
station = m['station']
os.umask(0o077)


class Candidate(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.old = self.home/'OBS-MASTER-RC8'
        self.new = self.home/'OBS-MASTER-STDQ'
        m.update(HOME=self.home, APP=app, SOURCE=self.old, DEST=self.new)
        m['bind']()
        quiet = patch.dict(m, idle=lambda: None)
        quiet.start()
        self.addCleanup(quiet.stop)

    def fixture(self):
        self.cfg = self.old/station.CONFIG
        self.data = self.old/m['DATA']
        for d in (self.data, self.cfg/'basic/scenes', self.cfg/'basic/profiles/STDQ-LAB',
                  self.cfg/'plugin_config/obs-websocket', self.old/'grabaciones'):
            d.mkdir(parents=True)
        (self.old/'.om11g7.json').write_text(json.dumps(dict(schema=1,mode='migrado')))
        (self.old/'grabaciones/demo.mkv').write_bytes(b'original')
        (self.data/'station.json').write_text(json.dumps({'episode': {'title': 'TEST', 'rundown': []}}))
        (self.data/'library.json').write_text('[]')
        (self.cfg/'plugin_config/obs-websocket/config.json').write_text(json.dumps(dict(
            auth_required=True, server_password='fixture', server_enabled=True, server_port=4456)))
        names = ('banner lower-third chapter section question quote scripture social '
                 'social-pill logo-bug ticker editorial waiting break outro').split()
        sources = [dict(id='browser_source', settings=dict(url='http://127.0.0.1:39087/?overlay='+k))
                   for k in names]
        self.scenes = self.cfg/'basic/scenes/lab.json'
        self.scenes.write_text(json.dumps(dict(name='STDQ-LAB', sources=sources)))
        self.ini = self.cfg/'basic/profiles/STDQ-LAB/basic.ini'
        self.ini.write_text(f'[General]\nName=STDQ-LAB\n[AdvOut]\nRecFilePath={self.old}/grabaciones\nRecEncoder=ffmpeg_vaapi_tex\n')
        (self.cfg/'global.ini').write_text(f'[Locations]\nProfiles={self.cfg.parent}\n')

    def test_rc8_source_required(self):
        self.fixture()
        (self.old/'.om11g7.json').write_text('{}')
        with self.assertRaisesRegex(RuntimeError, 'RC.8'):
            m['prepare'](True)
        self.assertFalse(self.new.exists())

    def test_recording_drift_stops_before_commit(self):
        self.fixture()
        with self.ini.open('a') as f:
            f.write('[Output]\nMode=Advanced\n[Video]\nOutputCY=1080\n')
        original = station.normalize
        def drift(root, **kwargs):
            count = original(root, **kwargs)
            if kwargs.get('write'):
                file = root/self.ini.relative_to(self.old)
                file.write_text(file.read_text().replace('1080','720'))
            return count
        with patch.object(station, 'normalize', drift):
            with self.assertRaisesRegex(RuntimeError, 'configuración'):
                m['prepare'](True)
        self.assertFalse(self.new.exists())
        self.assertIn('1080', self.ini.read_text())

    def test_advanced_migration(self):
        self.fixture()
        with self.ini.open('a') as f:
            f.write(f'RecType=Standard\nFFFilePath={self.old}/obs-studio-lab\nRecFormat2=mkv\n'
                    '[SimpleOutput]\nRecEncoder=x264\nRecFormat2=hybrid_mp4\n'
                    '[Output]\nMode=Advanced\n[Video]\nOutputCX=1920\nOutputCY=1080\nFPSCommon=30\n')
        encoder = self.ini.with_name('recordEncoder.json')
        encoder.write_text('{"bitrate":8000}')
        m['prepare'](True)
        dest = self.new/self.ini.relative_to(self.old)
        self.assertEqual(m['output_settings'](self.ini), m['output_settings'](dest))
        self.assertEqual(encoder.read_bytes(), dest.with_name(encoder.name).read_bytes())
        self.assertEqual(dest.read_text().count(str(self.new/'grabaciones')), 3)
        self.assertEqual(station.normalize(self.new), 15)

    def test_no_lab_or_rc7_needed(self):
        self.assertEqual(station.sha(app/'chrome-sandbox'),station.SBH)
        self.assertFalse((app/'chrome-sandbox').is_symlink())
        self.assertEqual(station.sha(app/'resources/app.asar'),station.ASAR)
        m['prepare']()
        self.assertFalse(self.old.exists())
        self.assertEqual(m['profile']()['mode'],'limpio')
        self.assertFalse((self.new/station.CONFIG).exists())
        self.assertEqual(self.new.stat().st_mode & 0o777,0o700)
        m['returning']()

    def test_preview_import_and_return(self):
        self.fixture()
        def snapshot():
            return {p:station.sha(p) for p in self.old.rglob('*') if p.is_file()}
        original = snapshot()
        m['prepare'](True,True)
        self.assertFalse(self.new.exists())
        self.assertEqual(snapshot(),original)
        m['prepare'](True)
        self.assertEqual(m['profile']()['mode'],'migrado')
        self.assertEqual(station.normalize(self.new),15)
        text=(self.new/self.ini.relative_to(self.old)).read_text()
        self.assertEqual(text.count(str(self.new/'grabaciones')),2)
        self.assertIn('RecEncoder=ffmpeg_vaapi_tex',text)
        self.assertEqual(self.scenes.read_bytes(),(self.new/self.scenes.relative_to(self.old)).read_bytes())
        self.assertFalse(any((self.new/'grabaciones').iterdir()))
        self.assertEqual((self.new/m['DATA']/'library.json').read_bytes(),b'[]')
        self.assertFalse(os.path.samefile(self.data/'station.json',self.new/m['DATA']/'station.json'))
        (self.new/m['DATA']/'station.json').write_text('independent')
        m['returning']()
        self.assertEqual(snapshot(),original)
        (self.data/'station.json').write_text('changed')
        with self.assertRaises(RuntimeError):
            m['returning']()

    def test_migrated_profile_survives_source_removal(self):
        self.fixture()
        m['prepare'](True)
        self.old.rename(self.home/'offline')
        self.assertEqual(station.normalize(self.new),15)
        self.assertEqual(m['profile']()['mode'],'migrado')
        m['probe'](self.new/m['DATA'],True)

    def test_disposable_cache_does_not_exclude_media(self):
        self.fixture()
        (self.data/'media').mkdir()
        (self.data/'media/logs').write_bytes(b'asset')
        (self.data/'.engine-control.token').write_bytes(b'stale')
        m['prepare'](True)
        self.assertEqual((self.new/m['DATA']/'media/logs').read_bytes(),b'asset')
        self.assertFalse((self.new/m['DATA']/'.engine-control.token').exists())

    def test_invalid_websocket_setting(self):
        self.fixture()
        path = self.cfg/'plugin_config/obs-websocket/config.json'
        cfg = json.loads(path.read_text())
        path.write_text(json.dumps(dict(cfg, auth_required='false')))
        with self.assertRaisesRegex(RuntimeError,'WebSocket'):
            m['prepare'](True)
        self.assertFalse(self.new.exists())

    def test_active_replay_still_rejected_on_exact_path(self):
        self.fixture()
        m['prepare'](True)
        def rpc(method):
            if method == 'GetProfileList':
                return dict(currentProfileName='STDQ-LAB')
            if method == 'GetSceneCollectionList':
                return dict(currentSceneCollectionName='STDQ-LAB')
            if method == 'GetRecordDirectory':
                return dict(recordDirectory=str(self.new/'grabaciones'))
            self.assertTrue(method.startswith('Get'))
            return dict(outputActive=method=='GetReplayBufferStatus')
        with self.assertRaisesRegex(RuntimeError,'GetReplayBufferStatus'):
            station.route(rpc)

    def test_source_missing(self):
        with self.assertRaises((RuntimeError,OSError)):
            m['prepare'](True)
        self.assertFalse(self.new.exists())

    def test_invalid_state_no_destination(self):
        self.fixture()
        (self.data/'station.json').write_text('{"broken":')
        with self.assertRaises((OSError,RuntimeError)):
            m['prepare'](True)
        self.assertFalse(self.new.exists())
        self.assertFalse(list(self.home.glob('.stdq420-*')))

    def test_locked_or_recovering(self):
        self.fixture()
        for filename in ['.writer.lock','.restore-journal.json']:
            path=self.data/filename
            path.touch()
            with self.assertRaises(RuntimeError):
                m['prepare'](True)
            self.assertFalse(self.new.exists())
            path.unlink()

    def test_link_blocked(self):
        self.fixture()
        (self.data/'external').symlink_to(self.home)
        with self.assertRaises(RuntimeError):
            m['prepare'](True)
        self.assertFalse(self.new.exists())

    def test_refuse_existing_profile(self):
        self.fixture()
        self.new.mkdir()
        for mode in (False,True):
            with self.assertRaises(RuntimeError):
                m['prepare'](mode)
        self.assertFalse(any(self.new.iterdir()))

    def test_no_launch_with_pending_migration(self):
        self.fixture()
        with patch.dict(os.environ,DISPLAY=':0'), patch('subprocess.Popen') as launch:
            with self.assertRaisesRegex(RuntimeError,'ensayar'):
                m['start']()
            launch.assert_not_called()
        self.assertFalse(self.new.exists())

    def test_wrong_collection(self):
        self.fixture()
        self.scenes.write_text(self.scenes.read_text().replace('STDQ-LAB','PROD'))
        with self.assertRaises(RuntimeError):
            m['prepare'](True)
        self.assertFalse(self.new.exists())

    def test_busy_before_commit(self):
        self.fixture()
        with patch.dict(m, idle=unittest.mock.Mock(side_effect=[None,RuntimeError('busy')])):
            with self.assertRaisesRegex(RuntimeError,'busy'):
                m['prepare'](True)
        self.assertFalse(self.new.exists())


    def recorded_profile(self):
        self.fixture()
        m['prepare'](True)
        self.ini8 = self.new/self.ini.relative_to(self.old)
        # Values reported after switching the Lenovo to Advanced / Standard.
        self.sample = ('[General]\nName=STDQ-LAB\n[AdvOut]\n'
                       f'RecFilePath={self.new}/grabaciones\nRecType=Standard\n'
                       'RecFormat2=mkv\nRecEncoder=ffmpeg_vaapi_tex\n'
                       f'FFFilePath={self.new}/obs-studio-lab\n[SimpleOutput]\n'
                       f'FilePath={self.new}/grabaciones\nRecFormat2=hybrid_mp4\n'
                       'RecEncoder=x264\n[Output]\nMode=Advanced\n'
                       '[Video]\nOutputCX=1920\nOutputCY=1080\nFPSCommon=30\n')
        self.ini8.write_text(self.sample)

    def test_lenovo_restart_preserves_profile(self):
        self.recorded_profile()
        before = {p:station.sha(p) for p in self.home.rglob('*') if p.is_file()}
        for _ in range(2):
            self.assertEqual(station.normalize(self.new),15)
        self.assertEqual(before,{p:station.sha(p) for p in self.home.rglob('*') if p.is_file()})

    def test_inactive_simple_and_custom(self):
        self.recorded_profile()
        text = self.sample.replace('\nFilePath=', '\nFilePath=/other')
        self.ini8.write_bytes(b'\xef\xbb\xbf'+text.replace('\n','\r\n').encode())
        self.assertEqual(station.normalize(self.new),15)
        self.ini8.write_text(text.replace('Mode=Advanced','Mode=Simple'))
        with self.assertRaisesRegex(RuntimeError,'SimpleOutput'):
            station.normalize(self.new)

    def test_standard_is_required_in_advanced_mode(self):
        self.recorded_profile()
        for bad in ('/wrong', '', str(self.old/'grabaciones')):
            self.ini8.write_text(self.sample.replace('RecFilePath='+str(self.new/'grabaciones'),
                                                     'RecFilePath='+bad))
            with self.assertRaisesRegex(RuntimeError,'RecFilePath'):
                station.normalize(self.new)

    def test_on_switch_to_custom_ffmpeg_revalidate(self):
        self.recorded_profile()
        custom=self.sample.replace('RecType=Standard','RecType=FFmpeg')
        self.ini8.write_text(custom)
        with self.assertRaisesRegex(RuntimeError,'FFFilePath'):
            station.normalize(self.new)
        local=custom.replace('/obs-studio-lab\n','/grabaciones\n')
        self.ini8.write_text(local)
        self.assertEqual(station.normalize(self.new),15)
        self.ini8.write_text(local.replace('RecType=FFmpeg','RecType=FFmpeg\nFFOutputToFile=false'))
        with self.assertRaisesRegex(RuntimeError,'FFmpeg'):
            station.normalize(self.new)

    def test_output_defaults(self):
        self.recorded_profile()
        self.ini8.write_text(self.sample.replace('RecType=Standard\n',''))
        self.assertEqual(station.normalize(self.new),15)
        self.ini8.write_text(self.sample.replace('Mode=Advanced\n','').replace('\nFilePath=','\nFilePath=/other'))
        with self.assertRaisesRegex(RuntimeError,'SimpleOutput'):
            station.normalize(self.new)

    def test_reject_ambiguous_or_unknown_mode(self):
        self.recorded_profile()
        for old, bad in [('Mode=Advanced','Mode=Other'),('Mode=Advanced','Mode=Advanced\nmode=Simple'),
                         ('RecType=Standard','RecType=unknown'),('RecType=Standard','RecType=Standard\nRecFilePath=/other'),
                         ('[AdvOut]','[AdvOut]\n[AdvOut]')]:
            self.ini8.write_text(self.sample.replace(old,bad))
            with self.assertRaises(RuntimeError):
                station.normalize(self.new)

    def test_real_route_mismatch_still_blocks_without_writes(self):
        self.recorded_profile()
        self.assertEqual(station.normalize(self.new),15)
        def rpc(method):
            self.assertTrue(method.startswith('Get'))
            return dict(currentProfileName='STDQ-LAB',currentSceneCollectionName='STDQ-LAB',
                        outputActive=False,recordDirectory=str(self.old/'grabaciones'))
        with self.assertRaisesRegex(RuntimeError,'Ruta efectiva distinta'):
            station.route(rpc)


unittest.main(verbosity=2)
