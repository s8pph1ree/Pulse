'use strict';
const {spawn}=require('node:child_process');
const readline=require('node:readline');

function sessionStop(onStop, launch=spawn) {
  const controller=new AbortController();
  let child, timer, state='idle';
  function close() {
    state='closed';
    controller.abort();
    clearTimeout(timer);
    if(child) child.kill();
  }
  function stop(reason) {
    if(state==='closed') return;
    close();
    onStop(reason);
  }
  function start(file,ready) {
    if(state!=='idle') return;
    state='waiting';
    const failure=()=>stop('monitor');
    timer=setTimeout(failure,10000);
    try {
      child=launch(file,[],{windowsHide:true,stdio:['pipe','pipe','ignore']});
      child.on('error',failure);
      child.on('close',failure);
      readline.createInterface({input:child.stdout}).on('line',line=>{
        if(line==='ready' && state==='waiting') {
          clearTimeout(timer);
          state='active';
          ready();
        } else stop(line==='changed'?'network':'monitor');
      });
    } catch { failure(); }
  }
  function inspect(http,code) {
    if([401,403,429].includes(http) || [5,6,9,14,17,29,1114,1116].includes(Number(code))) stop('vk');
  }
  return {start,close,stop,inspect,signal:controller.signal,get active(){return state==='active';}};
}
module.exports={sessionStop};
