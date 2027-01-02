function sonarMix(pool,likes,history,random=Math.random){
  const key=t=>(t.artist+' '+t.title).toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'')
  const recent=new Set(history.slice(0,40).map(key))
  const genres=new Set([...likes,...history.slice(0,12)].map(t=>t.genre).filter(Boolean))
  const loved=new Set(likes.map(t=>t.id))
  const unique=new Map()
  for(const t of pool){
    const k=key(t)
    if(!recent.has(k)&&!unique.has(k))unique.set(k,{t,score:random()*4+Number(genres.has(t.genre))+Number(loved.has(t.id))})
  }
  const ranked=[...unique.values()].sort((a,b)=>b.score-a.score)
  const result=[],counts=new Map()
  while(ranked.length){
    const i=ranked.findIndex(({t})=>result.at(-1)?.artist!==t.artist&&(counts.get(t.artist)||0)<3)
    const {t}=ranked.splice(i<0?0:i,1)[0]
    result.push(t)
    counts.set(t.artist,(counts.get(t.artist)||0)+1)
  }
  return result
}
if(typeof module!=='undefined')module.exports=sonarMix
