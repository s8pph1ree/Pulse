const fs=require('node:fs'),path=require('node:path'),os=require('node:os')
const base=process.argv.includes('--packed')?path.resolve('release/sonar/win-unpacked/resources/app.asar'):process.cwd()
const file=path.join(base,'main.js')
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'sonar-test-'))
delete process.env.SONAR_SERVER_URL
async function test(){
  const wait=ms=>new Promise(r=>setTimeout(r,ms))
  const wc=ui.webContents,js=s=>wc.executeJavaScript(s,true)
  wc.on('console-message',(d)=>{if(d.level==='error')console.log(d.message?.slice(0,120))})
  if(wc.isLoading())await new Promise(r=>wc.once('did-finish-load',r))
  await wait(600)
  const capture=async name=>{
    const f=path.join(require('os').tmpdir(),'sonar-'+name+'.png')
    require('fs').writeFileSync(f,(await wc.capturePage()).resize({width:400}).toPNG())
  }
  await wait(1600);await capture('start'); console.log('status',await js('[tab,typeof sonar,typeof NP]'))
  await js("setTab('my')");await wait(400);await capture('home'); console.log('dot',await js("getComputedStyle($('newDot')).backgroundColor"))
  await js("setTab('profile')");await wait(400);await capture('profile')
  await js("setTab('search')");await wait(3000);await capture('discover');console.log('daily',await js("Array.from(document.querySelectorAll('#dailyCards b'),n=>n.textContent)"));await js("$('searchInput').value='house';$('searchInput').dispatchEvent(new Event('input'))")
  await wait(4100);console.log('tracks',await js('tracks.length'));await capture('search')
  console.log('providers',await js("Promise.all(['a:','o:'].map(async p=>{const t=tracks.find(t=>t.id.startsWith(p));if(!t)return false;const [r]=await player.nativeResolve([t]);return !!r?.url&&r.id===t.id}))"))
  await js("$('list').querySelector('.add-btn')?.click();setTab('my')"); await wait(300);console.log('likes',await js('sonar.data.likes.length'))
  console.log('audio',await js(`(async()=>{
    const buf=new ArrayBuffer(48044),v=new DataView(buf)
    for(const [i,s] of [[0,'RIFF'],[8,'WAVEfmt '],[36,'data']])for(let j=0;j<s.length;j++)v.setUint8(i+j,s.charCodeAt(j))
    for(const [i,a] of [[4,48036],[16,16],[24,8000],[28,16000],[40,48000]])v.setUint32(i,a,true)
    for(const [i,a] of [[20,1],[22,1],[32,2],[34,16]])v.setUint16(i,a,true)
    const dt=new DataTransfer()
    dt.items.add(new File([buf],'SONAR - Test.wav',{type:'audio/wav'}))
    $('sonarFiles').files=dt.files;$('sonarFiles').dispatchEvent(new Event('change'))
    const ts=[...sonar.files.values()];setTab('player');NP.play(ts,0,{source:'list'});return ts.length
  })()`))
  await wait(900);console.log('playing',await js('[state.title,state.duration,state.paused,state.position]'));await capture('player')
  await js("NP.stop();setTab('profile');const a=$('sonarAccount').querySelectorAll('input');a[0].value='tester';a[1].value='test-only';$('sonarAccount').querySelectorAll('button')[1].click()")
  await wait(2000);console.log('identity',await js('[sonar.id.name,sonar.data.likes.length,sonar.files.size,bridge.identity().name,document.getElementById("toast")?.textContent,!!document.getElementById("splash")]'))
  await js("player.logout();void 0");await wait(1500);console.log('guest',await js('[sonar.id.name,sonar.data.likes.length]'))
}
const code=fs.readFileSync(file,'utf8').replace("path.join(app.getPath('appData'), 'SONAR')",JSON.stringify(temp))+
'\napp.whenReady().then('+test.toString()+').then(()=>app.exit(0)).catch(e=>{console.error(e);app.exit(1)})'
if(!code.includes(JSON.stringify(temp)))throw Error('Missing isolated test directory')
require('node:vm').compileFunction(code,['require','__dirname','process'],{filename:file})(require('node:module').createRequire(file),base,process)
