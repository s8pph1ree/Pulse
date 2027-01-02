const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {idle,trusted,seal,clearAccount}=require('../privacy');
test('only approved https destinations and login popups',()=>{
  assert.ok(trusted('https://id.vk.ru/account/','popup'));
  assert.ok(trusted('https://github.com/s8pph1ree/Pulse','external'));
  assert.ok(trusted('https://vk.ru/audio'));
  for(const u of ['https://vk.ru.invalid/','https://foo@vk.ru','http://vk.ru','https://vk.ru:8443','javascript:alert(1)','file:///tmp','https://vk.ru@evil.invalid']){
    for(const mode of ['navigation','popup','external']) assert.equal(trusted(u,mode),false);
  }
  assert.equal(trusted('https://vk.ru','popup'),false);
  assert.equal(trusted('https://id.vk.ru','external'),false);
});
test('idle only when hidden, stopped and opted in for a minute',()=>{
  assert.ok(idle(true,false,false,60000));
  for (const args of [[true,true,false,70000],[true,false,true,60000],[false,false,false,61000],[true,false,false,59999]])
    assert.equal(idle(...args),false);
});
test('no plaintext backup fallback when protected storage is unavailable',()=>{
  assert.throws(()=>seal({isEncryptionAvailable:()=>false},{name:'sample'}),/Storage unavailable/);
});
test('logout clears both sessions and account files, preserving unrelated preferences',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'pulse-clean-'));
  const st=path.join(root,'settings.json');
  fs.writeFileSync(st,JSON.stringify({limited:true,remember:true,remoteSecret:'demo',hotkeys:{},remote:true}));
  const files=['store.bin','store.bin.tmp','last-stop.json','genres.json','covers.json'];
  for(const name of files)fs.writeFileSync(path.join(root,name),'demo');
  const calls=[];
  const session=Object.fromEntries(['closeAllConnections','clearStorageData','clearCache','clearAuthCache'].map(k=>[k,async()=>calls.push(k)]));
  await clearAccount(root,[session,session]);
  assert.equal(calls.length,8);
  assert.deepEqual(fs.readdirSync(root),['settings.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(st)),{limited:true,hotkeys:{}});
  fs.unlinkSync(st);fs.rmdirSync(root);
});
test('cleanup errors are not silently ignored',async()=>{
  await assert.rejects(clearAccount(null,[{closeAllConnections(){throw Error('offline')}}]),/offline/);
});
