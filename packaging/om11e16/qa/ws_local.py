"""Simula OBS WebSocket en loopback, sin disponer de OBS ni leer su configuración."""
from pathlib import Path
import runpy,sys,json,threading
sys.path.insert(0,sys.argv[1])
from websockets.sync.server import serve
from websockets.sync.client import connect
ns=runpy.run_path(sys.argv[1])['session'].__globals__
ns['DEST']=Path('/fixture')
done=threading.Event()
calls=[]
def serve_one(sock):
    sock.send(json.dumps(dict(op=0,d=dict(authentication=dict(salt='salt',challenge='challenge')))))
    auth=json.loads(sock.recv(timeout=4))
    assert auth['op']==1 and auth['d']['authentication']==ns['digest'](ns['digest']('fixturesalt')+'challenge')
    sock.send(json.dumps(dict(op=2,d={})))
    for method,answer in [('GetProfileList',dict(currentProfileName='STDQ-LAB')),
                          ('GetSceneCollectionList',dict(currentSceneCollectionName='STDQ-LAB')),
                          ('GetStreamStatus',dict(outputActive=False)),
                          ('GetRecordStatus',dict(outputActive=False)),
                          ('GetVirtualCamStatus',dict(outputActive=False)),
                          ('GetReplayBufferStatus',dict(outputActive=False)),
                          ('GetRecordDirectory',dict(recordDirectory='/fixture/grabaciones'))]:
        cmd=json.loads(sock.recv(timeout=4))
        d=cmd['d']
        assert cmd['op']==6 and d['requestType']==method
        calls.append(method)
        sock.send(json.dumps(dict(op=7,d=dict(requestId=d['requestId'],requestStatus=dict(result=True,code=100),responseData=answer))))
    done.set()
with serve(serve_one,'127.0.0.1',0) as server:
    thread=threading.Thread(target=server.serve_forever,daemon=True)
    thread.start()
    port=server.socket.getsockname()[1]
    with connect(f'ws://127.0.0.1:{port}',proxy=None,open_timeout=4) as ws:
        rpc=ns['session'](ws,'fixture')
        ns['route'](rpc)
        for name in ('StartStream','StartRecord','SetCurrentProgramScene','SetRecordDirectory'):
            try:rpc(name)
            except RuntimeError:pass
            else:raise AssertionError(name)
        assert done.wait(3) and len(calls)==7
    server.shutdown()
    thread.join(3)
print('PASS · WebSocket simulado, 7 lecturas y 4 peticiones fuera de alcance bloqueadas')
