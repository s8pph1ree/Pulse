const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../vk-preload.js'),'utf8');
function simulate(innerText){
  const events=[];
  let tick;
  const ipcRenderer={on(){},send(...args){events.push(args)}};
  vm.runInNewContext(source,{
    require:()=>({ipcRenderer}), location:{protocol:'https:'},
    window:{addEventListener(){}},
    document:{body:{innerText},readyState:'complete',addEventListener(){},querySelector:()=>({})},
    MutationObserver:class {observe(){}},
    setInterval(fn){tick=fn;}
  });
  tick();tick();
  return events;
}
test('warning takes priority over signed-in UI without sending private text',()=>{
  for(const msg of ['Похоже, ваша страница\nбыла взломана — мы подозреваем, что на вашем компьютере может быть вирус','Ваш профиль можно разблокировать 4 января']){
    assert.deepEqual(simulate(msg),[['vk-account-warning']]);
  }
});
test('unrelated content does not trigger a warning',()=>{
  assert.deepEqual(simulate('Моя музыка • Проверка обновлений'),[['vk-auth',true]]);
});
