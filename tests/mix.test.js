const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const track = n => ({id:'aid:1_'+n, title:'Song '+n, artist:'Artist', url:'test:'+n});
const flush = () => new Promise(resolve => setImmediate(resolve));
function player(nativeMix, store = new Map()) {
  const events = {}, played = [], messages = [];
  class Audio {
    addEventListener(name, fn) { (events[name] ??= []).push(fn); }
    fire(name) { for (const fn of events[name]) fn(); }
    async play() { this.paused = false; played.push(this.src); this.fire('playing'); }
    pause() { this.paused = true; }
  }
  const window = {
    player: { nativeMix, setEngine() {}, nativeState() {}, onNativeCmd() {} },
    installRadio: get => ({ source(url) { get().src = url; } })
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../ui/native.js'), 'utf8'), {
    window, Audio, setInterval() {}, setTimeout: fn => queueMicrotask(fn),
    localStorage: {getItem: k => store.get(k), setItem: (k,v) => store.set(k,v)}
  });
  const np = window.NP;
  np.hooks.toast = m => messages.push(m);
  return {np, played, messages, async cmd(type) { np.cmd({type}); await flush(); }};
}
test('duplicate batches do not wrap, play retries after exhaustion', async () => {
  let n = 1;
  const p = player(async () => [track(n), track(n), {...track(n), id:'other'}]);
  await p.np.playMix(); await flush();
  await p.cmd('next');
  assert.deepEqual(p.played,['test:1']);
  assert.equal(p.messages.length,1);
  n = 2;
  await p.cmd('toggle');
  assert.deepEqual(p.played,['test:1','test:2']);
});
test('recent tracks survive restart, retries recover from errors and duplicates', async () => {
  const store = new Map(), calls = [];
  const a = player(async () => [track(1)],store);
  await a.np.playMix(); await flush();
  const b = player(async count => {
    calls.push(count);
    if (count === 20) throw Error('timeout');
    if (count === 40) return [track(1)];
    return [{...track(1),id:'copy'}, track(2)];
  },store);
  await b.np.playMix(); await flush();
  assert.deepEqual(calls.slice(0,3),[20,40,80]);
  assert.deepEqual(b.played,['test:2']);
});
test('prefetch at five remaining, keep only last 200 played tracks', async () => {
  const store = new Map();
  let index = 0;
  const p = player(async () => Array.from({length:20},()=>track(++index)),store);
  await p.np.playMix(); await flush();
  for(let i=1;i<=200;i++) {
    await p.cmd('next');
    if(i===13) assert.equal(index,20);
    if(i===14) assert.equal(index,40);
  }
  const history = JSON.parse(store.get('vkMixRecent'));
  assert.equal(history.length,200);
  assert.equal(history[0].id,track(2).id);
  assert.equal(new Set(p.played).size,201);
});
test('late mix response cannot replace a new playlist',async () => {
  let finish;
  const p = player(() => new Promise(resolve => {finish=resolve;}));
  const pending = p.np.playMix();
  p.np.play([track(6)],0);
  finish([track(1)]);
  await pending; await flush();
  assert.deepEqual(p.played,['test:6']);
});
