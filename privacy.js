'use strict';
const fs = require('node:fs');
const path = require('node:path');
const allowed = /(^|\.)(vk\.(com|ru|me)|vkontakte\.ru|userapi\.com|mail\.ru|ok\.ru|gosuslugi\.ru)$/;
function trusted(url, kind='navigation') {
  try {
    const u = new URL(url);
    if(u.protocol!=='https:' || u.username || u.password || u.port) return false;
    if(kind==='popup') return /^(id|oauth|login)\.vk\.(ru|com)$/.test(u.hostname);
    if(kind==='external') return ['github.com','vk.com','vk.ru'].includes(u.hostname);
    return allowed.test(u.hostname);
  } catch { return false; }
}
function seal(safe, value) {
  if(!safe.isEncryptionAvailable()) throw Error('Storage unavailable');
  return safe.encryptString(JSON.stringify(value)).toString('base64');
}
function unseal(safe, data) {
  return JSON.parse(safe.decryptString(Buffer.from(data,'base64')));
}
function idle(limited, visible, playing, elapsed) {
  return limited && !visible && !playing && elapsed >= 60000;
}
async function clearAccount(root, sessions) {
  for(const s of sessions) {
    await s.closeAllConnections();
    await s.clearStorageData();
    await s.clearCache();
    await s.clearAuthCache();
  }
  for(const name of ['store.bin','store.bin.tmp','genres.json','covers.json','last-stop.json','volna.log','volna.log.old']) {
    fs.rmSync(path.join(root,name),{force:true});
  }
  const file=path.join(root,'settings.json');
  if(fs.existsSync(file)){
    const st=JSON.parse(fs.readFileSync(file,'utf8'));
    for(const k of ['myUrl','remoteKey','remote','remember','remoteSecret']) delete st[k];
    fs.writeFileSync(file,JSON.stringify(st));
  }
}
module.exports={trusted,seal,unseal,idle,clearAccount};
