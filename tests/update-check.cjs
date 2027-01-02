// Run from the repository root with a release/check snapshot of GitHub metadata,
// the installer and its extracted resources. No installer is written or executed.
const fs=require('node:fs'),vm=require('node:vm'),assert=require('node:assert/strict');
const path=require('node:path'),asar=require('@electron/asar'),crypto=require('node:crypto');
const {EventEmitter}=require('node:events');
const latest=JSON.parse(fs.readFileSync('release/check/latest.json','utf8').replace(/^\uFEFF/,''));
const target=latest.tag_name.slice(1);
assert.match(target,/^\d+\.\d+\.\d+$/);
const file=fs.readFileSync('release/check/Pulse-Setup-'+target+'.exe');
const digest=crypto.createHash('sha256').update(file).digest('hex');
async function run(folder,version,mode){
  const read=f=>asar.extractFile('release/'+folder+'/resources/app.asar',f).toString();
  const pkg=JSON.parse(read('package.json')),code=read('main.js'),uiCode=read('ui/app.js');
  const checker=code.slice(code.indexOf('const UPDATE_REPO ='),code.indexOf('// Обновления: проверяем'));
  const display=uiCode.match(/player.onUpdate[^]*?\n\}\);/)[0];
  const nodes={updBar:{hidden:true},updVer:{}};
  let show,install,launch=0,writes=0,send='good';
  const env={require:key=>{
    if(key==='./package.json')return pkg;
    if(key==='crypto')return crypto;
    assert.equal(key,'child_process');
    return {spawn(){launch++;const child=new EventEmitter();child.unref=()=>{};queueMicrotask(()=>child.emit('spawn'));return child;}};
  },Buffer,path,quitting:false,setTimeout(){},fs:{mkdtempSync:()=>'/virtual',writeFileSync(_f,buf){writes++;assert.ok(buf.equals(file));}},
  ipcMain:{handle(name,fn){assert.equal(name,'update-install');install=fn}},
  app:{isPackaged:true,getVersion:()=>version,getPath:()=>'/virtual'}, URL,AbortSignal,
  player:{onUpdate:fn=>show=fn},$:id=>nodes[id],updDismissed:null,
  ui:{webContents:{send:(event,info)=>{assert.equal(event,'update');show(info)}}},vlog(){},
  fetch:async(u,opts)=>{
    if(String(u).endsWith('.exe')){
      if(send==='offline')throw Error('offline');
      const buf=Buffer.from(file);
      if(send==='corrupt')buf[0]^=1;
      return {ok:true,arrayBuffer:async()=>buf};
    }
    if(String(u).includes('api.github.com'))return mode==='api'?Response.json(latest):new Response('',{status:403});
    assert.equal(new URL(u).origin,'https://github.com');
    return fetch(u,opts);
  }};
  const info=await vm.runInNewContext(display+'\n'+checker+'\ncheckUpdate()',env);
  if(version!==target){
    assert.equal(info?.version,target);assert.equal(info.sha256,digest);
    assert.equal(info.url,'https://github.com/s8pph1ree/Pulse/releases/download/v'+target+'/Pulse-Setup-'+target+'.exe');
    assert.equal(nodes.updBar.hidden,false);assert.equal(nodes.updVer.textContent,target);
    if(mode==='api'){
      send='corrupt';assert.equal(await install(),false);assert.equal(writes,0);assert.equal(launch,0);
      if(folder==='win-unpacked'){send='offline';assert.equal(await install(),false);assert.equal(launch,0);}
      send='good';assert.equal(await install(),true);assert.equal(writes,1);assert.equal(launch,1);
    }
  }else{assert.equal(info,null);assert.equal(nodes.updBar.hidden,true);}
  console.log(folder,mode,version,info?'banner':'no downgrade or repeat','OK');
}
(async()=>{
  for(const folder of ['check/original','win-unpacked']){
    for(const v of ['1.3.0',target])await run(folder,v,'api');
    await run(folder,'1.3.0','fallback');
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
