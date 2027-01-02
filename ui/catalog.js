// Adapter between the original player events and the independent catalogs.
const sonar=(()=>{
  const id=bridge.identity(),prefix='sonar/'+id.server+'/'+(id.name||'@guest')+'/'
  const scoped={getItem:k=>localStorage.getItem(prefix+k),setItem:(k,v)=>localStorage.setItem(prefix+k,v),removeItem:k=>localStorage.removeItem(prefix+k)}
  const listeners={},known=new Map(),files=new Map()
  const emit=(key,v)=>listeners[key]?.forEach(fn=>fn(v))
  const blank=()=>({likes:[],lists:[],history:[]})
  let data=JSON.parse(scoped.getItem('library')||'null')||blank(),friends=[],rev=0,tail=Promise.resolve(),filter='',last=''
  const online=t=>/^[ao]:/.test(t.id)
  const remember=t=>{
    if(!t)return
    t.cover=t.art||t.cover||'';t.duration=t.duration||''
    known.set(t.id,t);return t
  }
  const unique=a=>[...new Map(a.map(t=>[t.id,t])).values()]
  const playable=t=>online(t)||files.has(t.id)
  const library=()=>unique([...data.likes,...files.values()]).filter(playable)
  const source=t=>t?.id?.startsWith('a:')?'Audius':t?.id?.startsWith('o:')?'Openverse · '+t.license:'На ПК'
  async function api(op,arg){
    const r=await bridge.catalog(op,arg)
    if(r?.error)throw Error(r.error)
    return r
  }
  function report(e){toast(e.message||'Нет ответа от сервера')}
  function select(test){
    return {likes:data.likes.filter(test),history:data.history.filter(test),lists:data.lists.map(l=>({name:l.name,tracks:l.tracks.filter(test)}))}
  }
  function save(){
    const snapshot=select(online)
    scoped.setItem('library',JSON.stringify(data,(k,v)=>k==='url'?undefined:v))
    if(id.name)tail=tail.then(async()=>{rev=(await api('save',{data:snapshot,rev})).rev}).catch(report)
  }
  function publish(){
    const tracks=library()
    tracks.forEach(remember)
    bridge.localIndex(tracks.map(({title,artist})=>({title,artist})))
    emit('List',{view:'my',tracks,api:true});emit('MyCount',{count:tracks.length})
    emit('Profile',{name:id.name||'Гость',avatar:''})
    window.dispatchEvent(new Event('sonar-change'))
  }
  async function refresh(){
    if(id.name){
      await tail
      const r=await api('refresh')
      if(rev!==r.rev||!rev){
        const local=select(t=>!online(t))
        data=r.data;rev=r.rev
        data.history.push(...local.history);data.likes.push(...local.likes)
        for(const l of data.lists)l.tracks.push(...(local.lists.find(x=>x.name===l.name)?.tracks||[]))
      }
      friends=r.friends
    }
    ;[...data.likes,...data.history,...data.lists.flatMap(l=>l.tracks)].forEach(remember)
    publish()
  }
  window.addEventListener('DOMContentLoaded',()=>refresh().catch(report))
  async function search(q,only=''){
    const providers=['a','o'].filter(k=>!only||only===k)
    const result=await Promise.allSettled(providers.map(source=>api('search',{source,q})))
    const [a=[],b=[]]=result.map(r=>r.value||[])
    const local=only&&only!=='l'?[]:[...files.values()].filter(t=>(t.title+' '+t.artist).toLowerCase().includes(q.toLowerCase()))
    if(!local.length&&result.length&&result.every(r=>r.status==='rejected'))throw Error('Каталоги недоступны')
    return unique([...local,...Array.from({length:Math.max(a.length,b.length)},(_,i)=>[a[i],b[i]]).flat().filter(Boolean)]).map(remember)
  }
  const genres=['House','Hip-Hop','Electronic','Pop','Jazz','Ambient','Любовь','Рок']
  const pick=a=>a[Math.floor(Math.random()*a.length)]
  async function mix(n=24){
    const tastes=[...data.likes,...data.history.slice(0,12)].map(t=>t.genre).filter(Boolean)
    const q=pick(tastes.length&&Math.random()<.75?tastes:genres)
    const pool=unique([...await search(q).catch(()=>[]),...library(),...data.lists.flatMap(l=>l.tracks).filter(playable)])
    return sonarMix(pool,data.likes,data.history).slice(0,n)
  }
  async function command(type,v){
    switch(type){
      case 'view':case 'refreshMy':case 'fullMy':case 'profile':return publish()
      case 'friends':return emit('Friends',[])
      case 'artistHint':return
      case 'artist':{
        const results=await search(v.name).catch(()=>[])
        const tracks=unique([...results,...known.values()].filter(t=>t.artist.toLowerCase()===v.name.toLowerCase()))
        return emit('Artist',{...v,tracks,albums:[],photo:tracks[0]?.cover,error:!tracks.length})
      }
      case 'add':case 'remove':{
        const t=known.get(v.id)
        if(t){
          if(type==='add')data.likes=unique([t,...data.likes])
          else {data.likes=data.likes.filter(x=>x.id!==t.id);files.delete(t.id)}
          save()
        }
        emit('Added',{id:v.current?'__current':v.id,status:!t?'error':type==='add'?'added':'removed'})
        return publish()
      }
      case 'search':{
        const key=last={};let error
        const tracks=await search(v,filter).catch(()=>{error='search';return []})
        if(last!==key)return
        const t=tracks.find(t=>t.artist.toLowerCase()===v.toLowerCase())
        emit('ArtistHint',{q:v,id:t?.artist,name:t?.artist,photo:t?.art})
        return emit('List',{view:'search',query:v,tracks,api:true,error})
      }
      case 'discover':{
        const chart=await search(pick(genres)).catch(()=>null)
        return emit('Discover',{daily:[{title:'Для вас',playlist:'mix'},{title:'Открытия',playlist:pick(genres)}],chart})
      }
      default:return bridge.cmd(type,v)
    }
  }
  async function change(op,arg){
    await tail;await api(op,arg);NP.stop();bridge.reload()
  }
  const player=window.player={...bridge,cmd:(...args)=>command(...args).catch(report),
    storeBackup:()=>Object.fromEntries(Object.entries(bridge.storeBackup()||{}).filter(([k])=>k.startsWith(prefix)).map(([k,v])=>[k.slice(prefix.length),v])),
    nativeSearch:search,nativeMix:mix,nativePlaylist:q=>q==='mix'?mix():search(q),
    nativeResolve:async ts=>(await Promise.all(ts.map(async({id})=>{
      if(files.has(id))return files.get(id)
      if(!online({id}))return null
      const resolved=await api('resolve',id).catch(()=>null)
      if(!resolved?.url)return null
      const {url,...meta}=resolved
      const t=remember({...known.get(id),...meta,genre:known.get(id)?.genre||meta.genre})
      return {...t,url}
    }))).filter(Boolean),
    nativeState:s=>{
      bridge.nativeState(s)
      const t=known.get(s.id)
      if(t&&!s.paused&&s.position>0&&data.history[0]?.id!==s.id){
        data.history=unique([t,...data.history]).slice(0,100);save()
      }
    },
    logout:()=>change('logout').catch(report)}
  for(const key of ['List','MyCount','Profile','Added','Friends','Artist','Discover','ArtistHint'])player['on'+key]=fn=>(listeners[key]??=[]).push(fn)
  return {id,scoped,api,change,refresh,save,publish,known,files,source,report,remember,playable,
    get data(){return data},get friends(){return friends},set filter(v){filter=v}}
})()

window.sonarStorage=sonar.scoped
