const {app,dialog}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const dir=path.resolve('release/win-unpacked/resources'),base=path.join(dir,'app.asar'),file=path.join(base,'main.js');
const tmp=fs.mkdtempSync(path.join(app.getPath('temp'),'pulse-dry-'));
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
if(process.argv.includes('--persist'))fs.writeFileSync(path.join(tmp,'settings.json'),JSON.stringify({remember:true}));
const held=process.argv.includes('--held');
if(held || process.argv.includes("--reviewed"))fs.writeFileSync(path.join(tmp,'last-stop.json'),JSON.stringify({reason:'vk',at:Date.now(),reviewed:!held}));
let dialogs=0;
dialog.showMessageBox=async opts=>{
  dialogs++;
  if(held && dialogs===1 && opts.message.includes('прошлом сеансе') && opts.defaultId===0) return {response:1};
  if(dialogs===(held?2:1) && opts.detail.includes('отклонил')) console.log('Offline stop OK');
  else app.exit(1);
  return {response:0};
};
setTimeout(()=>app.exit(1),12000);
async function verify(){
  if(!guard.active || vk.webContents.getURL()) return app.exit(1);
  const ok=await ui.webContents.executeJavaScript(`
    !!document.querySelector('#mixCard') && !!document.querySelector('[data-tab=search]') &&
    typeof document.getElementById('checkSubscription').onclick === 'function' && player.getVersion()
  `);
  if(!ok) { console.error('UI test failed');return app.exit(1); }
  const added=await ui.webContents.executeJavaScript(`
    (()=>{ const item={title:'Offline test',artist:'Test',id:'local-test'};
      addToMyNow(item); addToMyNow(item);
      return myPreloaded.filter(t=>t.id===item.id).length; })()
  `);
  if(added!==1) return app.exit(1);
  console.log('Search, mix, subscription, IPC, library overlay OK');
  const js=code=>ui.webContents.executeJavaScript(code);
  const info=await js("player.securityInfo()");
  if(info.remember!==process.argv.includes('--persist') || vk.webContents.session.isPersistent()!==info.remember || ui.webContents.session.isPersistent()) return app.exit(1);
  await js("document.getElementById('splash')?.remove(); openSettings()");
  await new Promise(r=>setTimeout(r,450));
  await js("document.querySelector('.secure-panel').scrollIntoView({block:'center',behavior:'instant'})");
  await new Promise(r=>setTimeout(r,300));
  fs.writeFileSync(path.join(app.getPath('temp'),'pulse-b3.png'),(await ui.webContents.capturePage()).resize({width:400}).toPNG());
  if((await js('player.setIdle(false)')).limited) return app.exit(1);
  writeStore({probe:'temporary-private-record'});
  if(process.argv.includes('--held') && previousStop()?.reviewed!==true) return app.exit(1);
  if(!remember) {
    if(!(await js('player.rememberNext(true)'))?.rememberNext || (await js('player.rememberNext(false)'))?.rememberNext!==false) return app.exit(1);
    if(fs.existsSync(storeFile()))return app.exit(1);
    console.log('Temporary session OK');
    guard.inspect(401);
    return;
  }
  if(!fs.existsSync(storeFile()) || fs.readFileSync(storeFile(),'utf8').includes('temporary-private-record') || (await js('player.storeBackup()')).probe!=='temporary-private-record') return app.exit(1);
  console.log('Protected backup OK');
  app.once('before-quit',()=>{
    if(!wiping || fs.existsSync(marker) || fs.existsSync(storeFile()) || readSettings().remember) return app.exit(1);
    console.log('Logout cleanup OK');
  });
  await js('player.logout()');
}
const source=fs.readFileSync(file,'utf8')
  .replace("path.join(app.getPath('appData'), 'pulse-beta-131')",JSON.stringify(tmp))
  .replace("app.isPackaged ? process.resourcesPath : path.join(__dirname,'build')",JSON.stringify(dir))
  .replace(/^const loadVk = .*$/m,'const loadVk = () => {};')
  .replace('cancel:!guard.active','cancel:true')
  .replace('    registerHotkeys();','setTimeout('+verify.toString()+',1500);');
if(!source.includes(JSON.stringify(tmp)) || source.includes('vk.webContents.loadURL(url)') || !source.includes('const loadVk = () => {};')) throw Error('Offline stub missing');
require('node:vm').compileFunction(source,['require','__dirname','process'],{filename:file})(require('node:module').createRequire(file),base,process);
