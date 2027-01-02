const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {sessionStop}=require('../session-stop');
function setup(){
  const events=[];
  const child=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){this.killed=true;}});
  const guard=sessionStop(reason=>events.push(reason),()=>child);
  guard.start('fake',()=>events.push('connected'));
  return {guard,events,child};
}
test('network change aborts all work, no reconnect',()=>{
  const {guard,events,child}=setup();
  assert.equal(guard.active,false);
  child.stdout.write('ready\n');
  assert.equal(guard.active,true);
  guard.inspect(200);
  assert.equal(guard.active,true);
  child.stdout.write('changed\nready\n');
  child.emit('close');
  assert.deepEqual(events,['connected','network']);
  assert.ok(child.killed && guard.signal.aborted && !guard.active);
});
test('failed monitor never allows a connection',()=>{
  const {guard,events,child}=setup();
  child.emit('error',Error());
  child.stdout.write('ready\n');
  assert.deepEqual(events,['monitor']);
  assert.ok(guard.signal.aborted);
});
test('stop on authorization refusal, challenge or limiting',()=>{
  for(const code of [401,403,429,5,6,9,14,17,29,1114,1116]){
    const {guard,events,child}=setup();
    child.stdout.write('ready\n');
    if([401,403,429].includes(code))guard.inspect(code);
    else guard.inspect(200,String(code));
    guard.inspect(401);
    assert.deepEqual(events,['connected','vk']);
    assert.ok(guard.signal.aborted && !guard.active);
  }
});
test('closing normally is silent',()=>{
  const {guard,events,child}=setup();
  guard.close();
  child.emit('close');
  assert.deepEqual(events,[]);
});
