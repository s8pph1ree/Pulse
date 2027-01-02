const test=require('node:test');
const assert=require('node:assert/strict');
const {playerIPC, securityPage, pendingReads}=require('../safety');
test('only the main local player frame can dispatch commands',()=>{
  const entry='file:///app/ui/index.html';
  const mainFrame={url:entry};
  const sender={mainFrame,isDestroyed:()=>false};
  const handlers={};
  const register=(k,v)=>handlers[k]=v;
  const ipc=playerIPC({on:register,handle:register},()=>sender,entry);
  let count=0;
  ipc.on('cmd',()=>count++);
  ipc.handle('read',()=>++count);
  for(const send of Object.values(handlers)){
    send({sender:{},senderFrame:mainFrame});
    send({sender,senderFrame:{url:entry}});
    mainFrame.url='https://vk.ru/';
    send({sender,senderFrame:mainFrame});
    mainFrame.url=entry;
  }
  assert.equal(count,0);
  handlers.cmd({sender,senderFrame:mainFrame});
  assert.equal(handlers.read({sender,senderFrame:mainFrame}),2);
});
test('security pages are distinct from music and normal login',()=>{
  for(const path of ['/blocked','/frozen','/captcha.php','/account?act=security_check','/#/unblock'])
    assert.ok(securityPage('https://vk.ru'+path));
  for(const url of ['https://vk.ru/audio','https://id.vk.com/login','https://vk.ru/audio?q=blocked','https://notvk.ru/frozen','invalid'])
    assert.equal(securityPage(url),false);
});
test('overlapping reads share work and subsequent reads are fresh',async()=>{
  const read=pendingReads();
  let requests=0;
  const run=()=>++requests;
  assert.deepEqual(await Promise.all([read('a',run),read('a',run),read('b',run)]),[1,1,2]);
  assert.equal(await read('a',run),3);
});
test('failed reads are never automatically retried',async()=>{
  const read=pendingReads();
  let requests=0;
  const fail=()=>{requests++;throw Error('refused')};
  await Promise.all([assert.rejects(read('a',fail)),assert.rejects(read('a',fail))]);
  assert.equal(requests,1);
  assert.equal(await read('a',()=>42),42);
});
