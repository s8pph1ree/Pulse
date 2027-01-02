const A='https://api.audius.co/v1/tracks/', O='https://api.openverse.org/v1/audio/'
async function get(url){
  const res=await fetch(url,{signal:AbortSignal.timeout(9000),credentials:'omit'})
  if(!res.ok)throw Error('Источник недоступен')
  return res.json()
}
const secure=u=>typeof u==='string'&&u.startsWith('https://')?u:''
function audius(t){
  if(!t?.access?.stream||!t.is_streamable||t.is_stream_gated||t.stream_conditions||t.is_delete||t.is_unlisted||!t.user||!t.permalink)return
  return {id:'a:'+t.id,title:t.title,artist:t.user.name,genre:t.genre||'',art:secure(t.artwork?.['480x480']||t.artwork?.['150x150']),href:'https://audius.co/'+t.permalink.replace(/^\/+/,''),license:'Audius',terms:''}
}
function openverse(t,genre){
  if(!['by','cc0'].includes(t?.license)||!t.creator||!t.title||!/^https:\/\/creativecommons\.org\//.test(t.license_url)||!/^https:\/\/www\.jamendo\.com\/track\//.test(t.foreign_landing_url)||!/^https:\/\/[\w.-]+\.jamendo\.com\//.test(t.url))return
  return {id:'o:'+t.id,title:t.title,artist:t.creator,genre,art:secure(t.thumbnail),href:t.foreign_landing_url,license:(t.license==='by'?'CC BY ':'CC0 ')+(t.license_version||''),terms:t.license_url}
}
async function search(source,query){
  const q=encodeURIComponent(query.trim().slice(0,100))
  if(!q)return []
  if(source==='a')return (await get(A+'search?query='+q+'&limit=24&app_name=SonarPlayer')).data.map(audius).filter(Boolean)
  if(source==='o')return (await get(O+'?q='+q+'&license=by,cc0&category=music&source=jamendo&page_size=20')).results.map(t=>openverse(t,query)).filter(Boolean)
  return []
}
async function resolve(id){
  if(/^a:[\w-]{1,60}$/.test(id)){
    const {data:t}=await get(A+id.slice(2)+'?app_name=SonarPlayer')
    if(audius(t)?.id===id)return {...audius(t),url:secure(t.stream?.url||t.stream)||A+t.id+'/stream?app_name=SonarPlayer'}
  }
  if(/^o:[a-f0-9-]{36}$/.test(id)){
    const t=await get(O+id.slice(2)+'/')
    if(openverse(t,'')?.id===id)return {...openverse(t,''),url:t.url}
  }
  throw Error('Запись недоступна')
}
module.exports={search,resolve,openverse,audius}
