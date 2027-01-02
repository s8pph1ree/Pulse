const {app,ipcMain,shell}=require('electron')
const path=require('node:path')
const sources=require('./sources')
const remote=process.env.SONAR_SERVER_URL
let db,session
async function account(body){
  if(!remote){
    db??=require('./accounts').open(path.join(app.getPath('userData'),'sonar.sqlite'))
    return db.call(body)
  }
  const u=new URL(remote)
  if(u.protocol!=='https:'&&u.origin!=='http://127.0.0.1:3478')throw Error('Нужен HTTPS')
  const res=await fetch(u,{method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)})
  const result=await res.json()
  if(!res.ok)throw Error(result.error||'Ошибка сервера')
  return result
}
module.exports=(view,reset)=>{
  ipcMain.on('identity',e=>{
    if(e.sender===view())e.returnValue={name:session?.name||'',server:remote?new URL(remote).host:'На этом ПК'}
    else e.returnValue=null
  })
  ipcMain.handle('catalog',async(e,op,arg)=>{
    if(e.sender!==view()||e.senderFrame!==view().mainFrame)return {error:'Недоступно'}
    try{
      if(op==='search')return await sources.search(arg.source,arg.q)
      if(op==='resolve')return await sources.resolve(arg)
      if(op==='link'){
        const u=new URL(arg)
        if(u.protocol==='https:'&&['audius.co','redirect.audius.co','www.jamendo.com','creativecommons.org'].includes(u.host)&&!u.username&&!u.password)await shell.openExternal(u.href)
        return true
      }
      if(op==='logout'){
        const old=session;session=null;reset()
        if(old)await account({op,token:old.token}).catch(()=>{})
        return true
      }
      if(['login','register','refresh','save','invite','accept','remove'].includes(op)){
        const result=await account({...arg,op,token:session?.token})
        if(op==='login'||op==='register'){session={name:result.name,token:result.token};reset()}
        delete result.token
        return result
      }
    }catch(error){return {error:error.message}}
  })
}
