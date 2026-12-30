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
 const ctrl=win();ctrl.setContentSize(1920,1080);ctrl.webContents.setFrameRate(30)
 await ctrl.loadURL(base+'/assets/stdq-logo-oficial.png')
 await ctrl.webContents.executeJavaScript("localStorage.setItem('stdq_obs_connection_config',JSON.stringify({autoConnect:false}))")
 await ctrl.loadURL(base);await sleep(1100)
 let state; for(let i=0;i<80 && !state;i++){state=(await api('state')).state; if(!state) await sleep(150)};assert.ok(state,'Missing initial state')
 const j=s=>ctrl.webContents.executeJavaScript(s)
 let paints=0,area=0
 ctrl.webContents.on('paint',(_,r)=>{paints++;area+=r.width*r.height})
 const {components}=state
 for (let [k,c] of Object.entries(components)) c.visibleInOBS=['lower-third','logo-bug','ticker'].includes(k)
 await api('state',{components,draftComponents:components})
 const debuggerApi=ctrl.webContents.debugger
 debuggerApi.attach('1.3')
 await debuggerApi.sendCommand('Page.enable')
 await debuggerApi.sendCommand('Page.addScriptToEvaluateOnNewDocument',{source:`
 window.commits=0
 window.__REACT_DEVTOOLS_GLOBAL_HOOK__={supportsFiber:true,inject(){return 1},onCommitFiberRoot(){window.commits++},onCommitFiberUnmount(){},onPostCommitFiberRoot(){}}
 `})
 await ctrl.loadURL(base);await sleep(1250)
 const click=async label=>{await j("[...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==="+JSON.stringify(label)+").click()")}
 await click('Content Studio')
 await sleep(1300);console.log("size",await j("[innerWidth,innerHeight]"))
 console.log('START',await j("document.body.innerText.slice(0,300)"))
 console.log('INPUTS',await j("[...document.querySelectorAll('.om8c input,.om8c textarea')].map(e=>[e.type,e.value.slice(0,29)]).slice(0,10)"))
 await j("[...document.querySelectorAll('.studio-inspector-tab')].find(b=>b.innerText.toLowerCase().includes('contenido')).click()")
 await sleep(600)
 console.log('EDIT',await j("JSON.stringify([...document.querySelectorAll('.om8c input,.om8c textarea')].map(e=>[e.type,e.value.slice(0,29)]).slice(0,10))"))
 console.log('STATE',JSON.stringify(components['lower-third'].content).slice(0,300))
 const key='lower-third',initial=components[key].content.name
 const change=async name=>j("(()=>{const e=document.getElementById('content-name');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,"+JSON.stringify(name)+");e.dispatchEvent(new Event('input',{bubbles:true}));})()")
 async function checkDraft(name){
   await sleep(1600)
   const stored=(await api('state')).state
   assert.equal(stored.draftComponents[key].content.name,name)
   assert.equal(stored.components[key].content.name,initial)
   assert.equal(await j("document.querySelector('.studio-publish-cta').disabled"),true)
 }
 async function measure(label){
   await j('window.commits=0');paints=0;await sleep(1700);console.log('PAINT',label,paints,'REACT',await j('window.commits'))
 }
 await measure('initial')
 await j('window.commits=0');paints=0;let value=initial
 for(let c of ' Laboratorio'){value+=c;await change(value);await sleep(80)}
 await checkDraft(value);console.log('TYPING',paints,'REACT',await j('window.commits')); await measure('after typing')
 for(let i=0;i<5;i++){value=value.slice(0,-1);await change(value);await sleep(80)}
 await checkDraft(value);await measure('after deleting')
 console.log('PASS draft, original content and live protection')
 app.exit(0)
}).catch(e=>{console.error(e);app.exit(1)})
