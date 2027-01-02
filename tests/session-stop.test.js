const test=require('node:test');
const assert=require('node:assert/strict');
const {sessionStop}=require('../session-stop');
test('no local route watcher is needed to open the player',()=>{
  const guard=sessionStop(()=>assert.fail());
  assert.equal(guard.active,true);
  for(const status of [200,204,304,404,500,502,503]) guard.inspect(status);
  assert.equal(guard.active,true);
});
test('account warning cancels pending requests only once',()=>{
  const events=[],guard=sessionStop(r=>events.push(r));
  guard.stop('warning');
  guard.inspect(401);
  assert.deepEqual(events,['warning']);
  assert.equal(guard.signal.aborted,true);
});
test('stop on authorization refusal, challenge or limiting',()=>{
  for(const code of [401,403,429,5,6,9,14,17,29,1114,1116]){
    const events=[],guard=sessionStop(r=>events.push(r));
    if([401,403,429].includes(code))guard.inspect(code);
    else guard.inspect(200,String(code));
    guard.inspect(401);
    assert.deepEqual(events,['vk']);
    assert.ok(guard.signal.aborted && !guard.active);
  }
});
test('closing normally is silent',()=>{
  const events=[],guard=sessionStop(r=>events.push(r));
  guard.close();
  assert.deepEqual(events,[]);
});
