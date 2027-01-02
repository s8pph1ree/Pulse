const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../main.js'),'utf8');
const start=source.indexOf('function refuseVk(');
const end=source.indexOf('const vkApi = new VkApi',start);
function mock(response){
  const events=[];
  let requests=0;
  const env={URL,URLSearchParams,AbortSignal,clearTimeout,
    vkRequests:new AbortController(), vkSignedIn:true, myRefreshTimer:null,vkUnloadTimer:null,
    vkApiSession:{origin:'https://example.invalid',pageOrigin:'https://example.invalid'},
    ui:{webContents:{send:(...args)=>events.push(args)}},
    vk:{webContents:{session:{fetch:async()=>{requests++;return response;}}}}
  };
  vm.runInNewContext(source.slice(start,end),env);
  return {env,events,count:()=>requests};
}
for(const code of [401,403,429,5,6,9,14,17,29,1114,1116]){
  test('refusal '+code+' cancels outstanding requests without relogin',async()=>{
    const {env,events,count}=mock([401,403,429].includes(code)?
      {ok:false,status:code}:{ok:true,status:200,json:async()=>({error:{error_code:code}})});
    await assert.rejects(env.vkApiMain('fixture'));
    assert.equal(env.vkRequests.signal.aborted,true);
    await assert.rejects(env.vkApiMain('fixture'));
    assert.equal(count(),1);
    assert.deepEqual(events,[['vk-denied',code]]);
  });
}
test('failure of a previous session never invalidates its replacement',()=>{
  const {env,events}=mock(null);
  env.refuseVk(new AbortController(),401);
  assert.equal(env.vkRequests.signal.aborted,false);
  assert.deepEqual(events,[]);
});
test('a server error causes no automatic repeat or local sign-out',async()=>{
  const {env,events,count}=mock({ok:false,status:503});
  await assert.rejects(env.vkApiMain('fixture'));
  assert.equal(count(),1);
  assert.equal(env.vkRequests.signal.aborted,false);
  assert.deepEqual(events,[]);
});
