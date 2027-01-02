const {app,dialog}=require('electron');
const fs=require('node:fs'),path=require('node:path');
const dir=path.resolve('release/win-unpacked/resources'),base=path.join(dir,'app.asar'),file=path.join(base,'main.js');
const tmp=fs.mkdtempSync(path.join(app.getPath('temp'),'pulse-dry-'));
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND');
if(process.argv.includes('--persist'))fs.writeFileSync(path.join(tmp,'settings.json'),JSON.stringify({remember:true}));
const held=process.argv.includes('--held');
if(held || process.argv.includes("--reviewed"))fs.writeFileSync(path.join(tmp,'last-stop.json'),JSON.stringify({reason:'warning',at:Date.now(),reviewed:!held}));
dialog.showMessageBox=async()=>{ console.error('Unexpected modal'); app.exit(1); };
setTimeout(()=>app.exit(1),16000);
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
  const assert=require('node:assert/strict');
  const wc=vk.webContents;
  const wait=()=>new Promise(resolve=>setTimeout(resolve,80));
  const assertPlayer=async()=>{
    await wait();
    assert.ok(guard.active && !loginMode && !loginPending);
    assert.equal(ui.getBounds().height,win.getContentSize()[1]);
    assert.equal(await js("document.body.classList.contains('vk-shown')"),false);
  };
  require('electron').powerMonitor.emit('suspend');
  require('electron').powerMonitor.emit('resume');
  assert.ok(guard.active);
  if(process.argv.includes('--held')){
    assert.equal(offlineLoads,0);
    assert.ok(reviewPending);
    assert.equal(await js("document.getElementById('pageIssue').hidden"),false);
    await js("document.getElementById('retryPage').click()");
    await wait();
    assert.equal(offlineLoads,1);
    assert.equal(reviewPending,false);
  }
  requestLogin(false);revealLogin();
  await handleLoginPage(VK_HOME,true);
  await assertPlayer();
  requestLogin(false);revealLogin();
  await handleLoginPage(VK_HOME,null);
  await assertPlayer();
  requestLogin(false);revealLogin();
  const before=offlineLoads;
  await handleLoginPage('https://vk.ru/feed',true);
  await assertPlayer();
  assert.equal(offlineLoads,before+1);
  await handleLoginPage('https://vk.ru/feed',true);
  await assertPlayer();
  assert.equal(offlineLoads,before+1);
  await handleLoginPage(VK_HOME,true);
  await assertPlayer();
  wc.emit('did-fail-load',{},-3,'cancel',VK_HOME,true);
  wc.emit('did-fail-load',{},-105,'subframe',VK_HOME,false);
  assert.equal(pageIssue,'');
  requestLogin(false);revealLogin();
  wc.emit('did-fail-load',{},-105,'offline',VK_HOME,true);
  await assertPlayer();
  assert.equal(await js("document.getElementById('pageIssue').hidden"),false);
  assert.equal(offlineLoads,before+1);
  await js("document.getElementById('retryPage').click()");
  await wait();
  assert.equal(offlineLoads,before+2);
  assert.equal(pageIssue,'');
  await handleLoginPage('https://vk.ru/feed',true);
  await assertPlayer();
  assert.equal(offlineLoads,before+3);
  console.log('Login return, pending and duplicate redirects, manual retry OK');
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
    const requests=offlineLoads;
    const wasMuted=ui.webContents.isAudioMuted();
    guard.inspect(401);
    await wait();
    assert.ok(!win.isDestroyed() && !quitting && !guard.active);
    assert.equal(offlineLoads,requests);
    assert.equal(ui.webContents.isAudioMuted(),wasMuted);
    assert.equal(await js("document.getElementById('pageIssue').hidden"),false);
    assert.equal(await js("document.getElementById('retryPage').hidden"),true);
    await js("document.getElementById('dismissPageIssue').click()");
    assert.equal(await js("document.getElementById('pageIssue').hidden"),true);
    console.log('Player stays open without mute, reconnect or forced modal');
    return app.exit(0);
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
  .replace(/^const loadVk = .*$/m,'let offlineLoads=0; const loadVk = () => {offlineLoads++};')
  .replace('const hasSession = await hasVkSession();','const hasSession = true;')
  .replace('vk.webContents.getURL() !== url || vkUnloaded','vkUnloaded')
  .replace('cancel:!guard.active','cancel:true')
  .replace(/  registerHotkeys\(\);(?=\s*\}\);\s*app.on\('will-quit')/,'setTimeout(()=>('+verify.toString()+')().catch(e=>{console.error(e);app.exit(1)}),1500);');
if(!source.includes('async function verify()') || !source.includes(JSON.stringify(tmp)) || source.includes('vk.webContents.loadURL(url)') || !source.includes('const loadVk = () => {offlineLoads++};')) throw Error('Offline stub missing');
require('node:vm').compileFunction(source,['require','__dirname','process'],{filename:file})(require('node:module').createRequire(file),base,process);
