'use strict';
// A service refusal only cancels VK requests. It must not close or mute the player.
function sessionStop(onStop) {
  const controller = new AbortController();
  function close(){ controller.abort(); }
  function stop(reason){
    if(controller.signal.aborted) return;
    close();
    onStop(reason);
  }
  function inspect(http,code) {
    if([401,403,429].includes(http) || [5,6,9,14,17,29,1114,1116].includes(Number(code))) stop('vk');
  }
  return {close,stop,inspect,signal:controller.signal,get active(){return !controller.signal.aborted;}};
}
module.exports={sessionStop};
