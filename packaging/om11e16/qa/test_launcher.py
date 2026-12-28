from pathlib import Path
import tempfile,runpy,json,sys,zipfile,hashlib
pkg=sys.argv[1]
sys.path.insert(0,pkg)
ns=runpy.run_path(pkg)['copyprofiles'].__globals__
with zipfile.ZipFile(pkg) as archive:
 assert archive.testzip() is None
with tempfile.TemporaryDirectory() as t:
 old=Path(t)/'old';new=Path(t)/'new'
 ns.update(OLD=old,DEST=Path(t)/'final')
 cfg=old/ns['CONFIG']
 for d in [old/'perfil/.stdq-runtime',cfg/'basic/scenes',cfg/'basic/profiles/STDQ-LAB',cfg/'plugin_config/obs-websocket']: d.mkdir(parents=True)
 (cfg/'plugin_config/obs-websocket/config.json').write_text('{"server_port":4456,"server_enabled":true,"auth_required":true,"server_password":"fixture"}')
 ini=cfg/'basic/profiles/STDQ-LAB/basic.ini'
 ini.write_text(f'[General]\nName=STDQ-LAB\n[AdvOut]\nRecFilePath={old}/grabaciones\n')
 keys='banner lower-third chapter section question quote scripture social social-pill logo-bug ticker editorial waiting break outro'.split()
 doc={'name':'STDQ-LAB','sources':[{'id':'browser_source','settings':{'url':'http://127.0.0.1:39087/?overlay='+k}} for k in keys]}
 doc['sources'] += [{'id':'browser_source','settings':{'url':'http://localhost:39087/?overlayId=gfx-'+x*32}} for x in 'ab']
 p=cfg/'basic/scenes/STDQ-LAB.json'
 p.write_text(json.dumps(doc))
 ns['copyprofiles'](new)
 assert ns['normalize'](new)==17
 assert str(old) in ini.read_text() and str(ns['DEST']) in (new/ini.relative_to(old)).read_text()
 assert p.read_bytes()==(new/p.relative_to(old)).read_bytes()
 print('PASS · 17 URL, copia intacta de escenas, ruta de grabación separada, original intacto')
 for i in range(3):
  if i==0:doc['name']='PROD'
  if i==1:doc['name']='STDQ-LAB'; doc['sources'][-1]=doc['sources'][-2]
  if i==2:doc['sources'][-1]={'id':'browser_source','settings':{'url':'http://example.invalid'}}
  p.write_text(json.dumps(doc))
  try: ns['copyprofiles'](new.parent/('refuse'+str(i)))
  except RuntimeError as e: print('PASS · rechazo',e)
  else:raise RuntimeError()
 doc['sources']=doc['sources'][:15]
 p.write_text(json.dumps(doc))
 original=b'\xef\xbb\xbf[General]\r\nName=STDQ-LAB\r\n[AdvOut]\r\nRecEncoder=ffmpeg_vaapi_tex\r\n[SimpleOutput]\r\nFilePath=/previous'
 ini.write_bytes(original)
 ini.with_suffix('.ini.bak').write_bytes(original)
 stage=old.parent/'temp'
 ns['copyprofiles'](stage)
 stage.rename(ns['DEST'])
 assert ns['workspace']()==(ns['DEST'],15)
 for f in [ini,ini.with_suffix('.ini.bak')]:
  data=(ns['DEST']/f.relative_to(old)).read_bytes()
  assert f.read_bytes()==original and data.count(bytes(ns['DEST']/'grabaciones'))==2 and b'RecEncoder=ffmpeg_vaapi_tex\r\n' in data
 print('PASS · 15 fuentes, perfil con BOM y CRLF, clave ausente y respaldo, se conserva el codificador')
 def test(expected,allow=False,private=True,active=None,profile='STDQ-LAB',match=False,race=False):
  folder=str(ns['DEST']/'grabaciones')
  current=[folder if match else '/previous']
  writes=[]
  reads=[]
  ns['confirm_private']=lambda:private
  def rpc(name,**params):
   if name=='GetProfileList':return {'currentProfileName':profile}
   if name=='GetSceneCollectionList':return {'currentSceneCollectionName':'STDQ-LAB'}
   if name.endswith('Status'):return {'outputActive':name==active}
   if name=='GetRecordDirectory':
    reads.append(1)
    return {'recordDirectory':'/changed' if race and len(reads)>1 else current[0]}
   if name=='GetVersion':return {'availableRequests':['SetRecordDirectory','GetReplayBufferStatus']}
   assert name=='SetRecordDirectory' and params==dict(recordDirectory=folder)
   writes.append(1)
   current[0]=folder
   return {}
  try: ns['route'](rpc,allow)
  except RuntimeError as e:
   assert expected=='reject' and not writes
   print('PASS · sin escritura ·',e)
  else:
   assert expected!='reject' and current[0]==folder and len(writes)==int(expected=='repair')
   print('PASS ·',expected,len(writes),'escrituras')
 test('reject')
 test('read',match=True)
 test('reject',True,private=False)
 test('reject',True,profile='PROD')
 for name in ('GetStreamStatus','GetRecordStatus','GetVirtualCamStatus','GetReplayBufferStatus'):test('reject',True,active=name)
 test('reject',True,race=True)
 test('repair',True)
