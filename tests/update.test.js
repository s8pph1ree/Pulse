const test=require('node:test')
const assert=require('node:assert/strict')
const vm=require('node:vm')
const fs=require('node:fs')
const main=fs.readFileSync(require.resolve('../main.js'),'utf8')
const updater=main.slice(main.indexOf('const UPDATE_REPO'))
async function check(name,tag='v1.5.0',digest='sha256:'+'1'.repeat(64)){
  const env={require:require("node:module").createRequire(require.resolve("../main.js")),AbortSignal,URL,vlog:()=>{},ui:null,app:{getVersion:()=>require('../package.json').version,isPackaged:true,whenReady:()=>({then(){}})},ipcMain:{handle(){}},
    fetch:async url=>({ok:true,status:200,headers:{get:()=>null},json:async()=>({tag_name:tag,assets:[{name,digest,browser_download_url:'https://github.com/'+require('../package.json').volnaUpdates+'/releases/download/'+tag+'/'+name}]})})}
  return vm.runInNewContext(updater+'\ncheckUpdate()',env)
}
test('updater ignores previous branding, old versions, prereleases and missing digests',async()=>{
  assert.equal(await check('Pulse-Setup-1.5.0.exe'),null)
  assert.equal(await check('SONAR-Setup-1.3.1.exe','v1.3.1'),null)
  assert.equal(await check('SONAR-Setup-1.5.0.exe','v1.5.0-beta.1'),null)
  assert.equal(await check('SONAR-Setup-1.5.0.exe','v1.5.0',''),null)
  assert.equal((await check('SONAR-Setup-1.5.0.exe')).version,'1.5.0')
})
