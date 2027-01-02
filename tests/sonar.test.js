const test=require('node:test')
const assert=require('node:assert/strict')
const {open}=require('../accounts'),mix=require('../ui/mix'),{audius,openverse}=require('../sources')
const track={id:'a:abc',title:'A',artist:'B',genre:'House',art:'',href:'',terms:'',license:'Audius'}
test('accounts, mutual friendship, isolation and persistence',async t=>{
  const db=open(':memory:'),call=db.call
  t.after(db.close)
  const password='sample-only'
  const a=await call({op:'register',name:'Аня',password})
  const b=await call({op:'register',name:'Ben',password})
  await assert.rejects(call({op:'login',name:'АНЯ',password:'incorrect'}))
  await assert.rejects(call({op:'register',name:'АНЯ',password}))
  await call({op:'invite',token:a.token,target:'Ben'})
  await assert.rejects(call({op:'accept',token:a.token,target:'ben'}))
  await call({op:'accept',token:b.token,target:'аня'})
  assert.equal((await call({op:'refresh',token:a.token})).friends[0].accepted,1)
  await call({op:'remove',token:a.token,target:'ben'})
  assert.equal((await call({op:'refresh',token:b.token})).friends.length,0)
  const data={likes:[track],lists:[{name:'Music',tracks:[track]}],history:[track]}
  const save={op:'save',data,rev:0,token:a.token}
  await call(save)
  await assert.rejects(call(save))
  await assert.rejects(call({...save,rev:1,data:{...data,likes:[{...track,id:'l:secret'}]}}))
  assert.equal((await call({op:'refresh',token:b.token})).data.likes.length,0)
  await call({op:'logout',token:a.token})
  await assert.rejects(call({op:'refresh',token:a.token}))
  assert.deepEqual((await call({op:'login',name:'аня',password})).data,data)
})
test('mix avoids duplicate recordings and recently played music',()=>{
  const alt={...track,id:'o:2',title:'A!'}
  const x={...track,title:'X',artist:'C',id:'a:x',genre:'Rock'}
  assert.deepEqual(mix([track,alt,x],[track],[],()=>0),[track,x])
  assert.deepEqual(mix([track,alt,x],[],[track]),[x])
})
test('exclude gated tracks and non-approved licenses',()=>{
  const a={access:{stream:true},is_streamable:true,user:{name:'A'},permalink:'/A/song',title:'A',id:'xyz'}
  assert.ok(audius(a))
  assert.equal(audius({...a,is_stream_gated:true}),undefined)
  assert.equal(audius({...a,access:{stream:false}}),undefined)
  const o={license:'by',license_url:'https://creativecommons.org/licenses/by/3.0/',title:'A',creator:'Artist',foreign_landing_url:'https://www.jamendo.com/track/1',url:'https://prod.storage.jamendo.com/a'}
  assert.ok(openverse(o,'House'))
  assert.equal(openverse({...o,license:'by-nc'}),undefined)
  assert.equal(openverse({...o,url:'https://example.org'}),undefined)
})
