const { contextBridge, ipcRenderer } = require('electron');
ipcRenderer.setMaxListeners(100); // интерфейс подписывается на «state» из многих мест — это нормально

// Резервная копия всех данных интерфейса (статистика, профиль, настройки) в файле —
// чтобы они не пропадали при обновлении или переустановке.
// Статистику не заменяем, а объединяем: по каждому дню / треку / исполнителю берём большее значение —
// так ничего не теряется, даже если одна из копий отстала или обнулилась.
function mergeStats(A, B) {
  const max = (x, y) => Math.max(+x || 0, +y || 0);
  const mergeNum = (x = {}, y = {}) => { const o = { ...x }; for (const [k, v] of Object.entries(y)) o[k] = max(o[k], v); return o; };
  const mergeTracks = (x = {}, y = {}) => {
    const o = { ...x };
    for (const [k, t] of Object.entries(y)) {
      const c = o[k];
      o[k] = c ? { ...c, ...t, sec: max(c.sec, t.sec), plays: max(c.plays, t.plays), cover: c.cover || t.cover, c: c.c || t.c } : t;
    }
    return o;
  };
  const months = { ...(A.months || {}) };
  for (const [k, m] of Object.entries(B.months || {})) {
    const c = months[k];
    months[k] = c ? { sec: max(c.sec, m.sec), tracks: mergeTracks(c.tracks, m.tracks), artists: mergeNum(c.artists, m.artists) } : m;
  }
  return { ...A, ...B, days: mergeNum(A.days, B.days), tracks: mergeTracks(A.tracks, B.tracks), artists: mergeNum(A.artists, B.artists), plays: max(A.plays, B.plays), months };
}
// (восстановление при запуске делает app.js — здесь, в preload, хранилище страницы ещё недоступно)
void mergeStats;
const dumpStore = (sync) => {
  try {
    const o = {};
    for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); o[k] = localStorage.getItem(k); }
    if (sync) ipcRenderer.sendSync('store-save-sync', o); else ipcRenderer.send('store-save', o);
  } catch {}
};
setInterval(() => dumpStore(false), 20000);
window.addEventListener('beforeunload', () => dumpStore(true));

contextBridge.exposeInMainWorld('player', {
  radioSet: on => ipcRenderer.send('radio-set', !!on),
  radioBlocked: on => ipcRenderer.send('radio-blocked', !!on),
  radioData: data => ipcRenderer.send('radio-data', data),
  onRadio: fn => { ipcRenderer.on('radio-state', (_e, state) => fn(state)); },
  storeBackup: () => { try { return ipcRenderer.sendSync('store-get'); } catch { return null; } },
  cmd: (type, value) => ipcRenderer.send('cmd', { type, value }),
  win: (action) => ipcRenderer.send('win', action),
  hiResArt: (t) => ipcRenderer.invoke('hires-art', t),
  hotkeysGet: () => ipcRenderer.invoke('hotkeys-get'),
  hotkeysSet: (action, accel) => ipcRenderer.invoke('hotkeys-set', { action, accel }),
  hotkeysPause: (p) => ipcRenderer.send('hotkeys-pause', p),
  volumeGet: () => ipcRenderer.sendSync('volume-get'),
  volumeSave: (v) => ipcRenderer.send('volume-save', v),
  getVersion: () => ipcRenderer.invoke('get-version'),
  onBoot: (fn) => ipcRenderer.on('boot', (_e, b) => fn(b)),
  onAdded: (fn) => ipcRenderer.on('added', (_e, r) => fn(r)),
  onOptimistic: (fn) => ipcRenderer.on('optimistic', (_e, t) => fn(t)),
  onDiscover: (fn) => ipcRenderer.on('discover', (_e, d) => fn(d)),
  onProfile: (fn) => ipcRenderer.on('profile', (_e, p) => fn(p)),
  onFriends: (fn) => ipcRenderer.on('friends', (_e, f) => fn(f)),
  onFriend: (fn) => ipcRenderer.on('friend', (_e, f) => fn(f)),
  onArtist: (fn) => ipcRenderer.on('artist', (_e, a) => fn(a)),
  remoteGet: () => ipcRenderer.invoke('remote-get'),
  // свой плеер
  setEngine: (name) => ipcRenderer.send('engine', name),
  nativeState: (st) => ipcRenderer.send('native-state', st),
  nativeResolve: (list) => ipcRenderer.invoke('native-resolve', list),
  nativeSearch: (q) => ipcRenderer.invoke('native-search', q),
  nativeMix: count => ipcRenderer.invoke('native-mix', count),
  nativePlaylist: (playlist) => ipcRenderer.invoke('native-playlist', playlist),
  onNativeCmd: (fn) => ipcRenderer.on('native-cmd', (_e, c) => fn(c)),
  onRemoteCmd: (fn) => ipcRenderer.on('remote-cmd', (_e, c) => fn(c)),
  remoteExtra: (x) => ipcRenderer.send('remote-extra', x),
  remoteSet: (o) => ipcRenderer.invoke('remote-set', o),
  onSkip: (fn) => ipcRenderer.on('skip', (_e, a) => fn(a)),
  onArtistHint: (fn) => ipcRenderer.on('artist-hint', (_e, a) => fn(a)),
  onMyCount: (fn) => ipcRenderer.on('mycount', (_e, c) => fn(c)),
  onMaximized: (fn) => ipcRenderer.on('maximized', (_e, v) => fn(v)),
  subscription: () => ipcRenderer.invoke('subscription'),
  openSubs: () => ipcRenderer.send('open-subs'),
  openBoosty: () => ipcRenderer.send('open-boosty'),
  securityInfo: () => ipcRenderer.invoke('security-info'),
  rememberNext: on => ipcRenderer.invoke('security-remember',on),
  setIdle: on => ipcRenderer.invoke('security-idle',on),
  logout: () => ipcRenderer.invoke('logout'),
  onMiniMode: (fn) => ipcRenderer.on('mini-mode', (_e, v) => fn(v)),
  saveCard: (dataUrl) => ipcRenderer.invoke('save-card', dataUrl),
  openPath: (p) => ipcRenderer.send('open-path', p),
  onUpdate: (fn) => ipcRenderer.on('update', (_e, u) => fn(u)),
  installUpdate: () => ipcRenderer.invoke('update-install'),
  discordGet: () => ipcRenderer.invoke('discord-get'),
  discordSet: (on) => ipcRenderer.invoke('discord-set', on),
  genresGet: (a) => ipcRenderer.invoke('genres-get', a),
  onGenres: (fn) => ipcRenderer.on('genres', (_e, g) => fn(g)),
  tgJoin: (code) => ipcRenderer.invoke('tg-join', code),
  tgSend: (m) => ipcRenderer.send('tg-send', m),
  tgLeave: () => ipcRenderer.send('tg-leave'),
  onTg: (fn) => ipcRenderer.on('tg-msg', (_e, m) => fn(m)),
  onTgStatus: (fn) => ipcRenderer.on('tg-status', (_e, s) => fn(s)),
  getState: () => ipcRenderer.invoke('get-state'),
  onState: (fn) => ipcRenderer.on('state', (_e, s) => fn(s)),
  onPageStatus: fn => ipcRenderer.on('page-status',(_e,msg,canRetry,review)=>fn(msg,canRetry,review)),
  retryPage: () => ipcRenderer.send('retry-page'),
  onVkVisible: (fn) => ipcRenderer.on('vk-visible', (_e, v) => fn(v)),
  onList: (fn) => ipcRenderer.on('list', (_e, l) => fn(l)),
  onPinned: (fn) => ipcRenderer.on('pinned', (_e, v) => fn(v)),
});
