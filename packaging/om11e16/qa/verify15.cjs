const {app,BrowserWindow}=require('electron'),fs=require('fs'),assert=require('assert/strict')
app.setPath('userData',process.env.STDQ_DATA_DIR+'/profile-qa')
const base='http://127.0.0.1:'+Number(process.env.OBS_MASTER_ENGINE_PORT),sleep=ms=>new Promise(r=>setTimeout(r,ms))
async function api(route,body){
 const response=await fetch(base+'/api/station/'+route,body?{method:'PATCH',body:JSON.stringify(body),headers:{'content-type':'application/json'}}:{})
 if(!response.ok)throw Error(await response.text())
 return response.json()
}
const win=()=>new BrowserWindow({width:1920,height:1080,frame:false,transparent:true,show:false,webPreferences:{offscreen:true,sandbox:true,contextIsolation:true,backgroundThrottling:false,nodeIntegration:false}})
app.whenReady().then(async()=>{
 const ctrl=win()
 await ctrl.loadURL(base+'/assets/stdq-logo-oficial.png')
 await ctrl.webContents.executeJavaScript("localStorage.setItem('stdq_obs_connection_config',JSON.stringify({autoConnect:false}))")
 await ctrl.loadURL(base);await sleep(1100)
 let state; for(let i=0;i<80 && !state;i++){state=(await api('state')).state; if(!state) await sleep(150)};assert.ok(state,'Missing initial state')
 const names=Object.keys(state.components)
 assert.equal(names.length,15)
 async function toggle(show){
 const components=(await api('state')).state.components
 for(let k of names)components[k].visibleInOBS=show
 await api('state',{components})
 }
 await toggle(false)
 let wins=[]
 for(let k of names){
 const w=win();w.setContentSize(1920,1080);wins.push(w)
 await w.loadURL(base+'/?overlay='+k)
 await sleep(110)
 }
 async function verify(visible){
 await sleep(1600)
 const h=await api('health')
 console.log('SSE',h.sseClients,'revision',h.publishedRevision,'visible',visible)
 assert.equal(h.sseClients,1)
 for(let w of wins){
 let buf;for(let q=0;q<8;q++){buf=(await w.webContents.capturePage()).toBitmap();if(buf.length===8294400)break;await sleep(100)}
 let pixels=0
 for(let i=3;i<buf.length;i+=4)if(buf[i])pixels++
 const key=w.webContents.getURL().split('=')[1]
 console.log(key,pixels)
 assert.equal(buf.length,1920*1080*4)
 assert.equal(pixels>0,visible,key)
 }
 }
 await verify(false);await toggle(true);await verify(true)
 async function leader(){
 const ids=await Promise.all(wins.map((w,i)=>w.webContents.executeJavaScript(`navigator.locks.request('identify-${i}',async()=>{
 const {held}=await navigator.locks.query()
 return held.find(f=>f.name==='stdq.overlay.station.v1')?.clientId===held.find(f=>f.name==='identify-${i}').clientId
 })`)))
 assert.equal(ids.filter(Boolean).length,1)
 return wins[ids.indexOf(true)]
 }
 const owner=await leader()
 const address=owner.webContents.getURL()
 console.log('Closing confirmed owner',address)
 wins.splice(wins.indexOf(owner),1)
 owner.destroy();await sleep(900)
 await leader()
 const replacement=win()
 replacement.setContentSize(1920,1080)
 wins.push(replacement)
 await replacement.loadURL(address)
 await verify(true)
 await toggle(false);await verify(false);await toggle(true);await verify(true)
 await toggle(false);await verify(false)
 for(let w of wins)w.destroy()
 await sleep(800);assert.equal((await api('health')).sseClients,0)
 console.log('PASS');app.exit(0)
}).catch(e=>{console.error(e);app.exit(1)})
