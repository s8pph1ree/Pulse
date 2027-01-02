const {
  app, BrowserWindow, WebContentsView, ipcMain: rawIPC, globalShortcut,
  Tray, Menu, nativeImage, Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const {trusted,seal,unseal,idle,clearAccount}=require('./privacy');
const {safeStorage,session,dialog}=require('electron');
const { VkApi } = require('./vk-api');

const VK_HOME = 'https://vk.ru/audio';
// Страница входа по QR-коду (гостевую «Музыку» ВК с кнопками «Войти/Регистрация» не показываем)
const LOGIN_URL = 'https://vk.ru/';
const TITLE_H = 44;
const ICON = path.join(__dirname, 'assets', 'icon.png');

app.setName('Пульс');
// для съёмки роликов: интерфейс в высоком разрешении (кадры ×N)
if (process.env.VKP_SCALE) app.commandLine.appendSwitch('force-device-scale-factor', process.env.VKP_SCALE);
app.setPath('userData', path.join(app.getPath('appData'), 'pulse-beta-131'));
// У рабочей версии свой ID в Windows, у тестовой (electron.exe) — другой,
// чтобы иконка на панели задач всегда вела на Волна.exe
const APP_ID = app.isPackaged ? 'ru.volna.player' : 'ru.volna.player.dev';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

// Медиа-клавиши обрабатываем сами через globalShortcut, чтобы не было двойных нажатий.
app.commandLine.appendSwitch('disable-features', [
  'HardwareMediaKeyHandling',
  'SpareRendererForSitePerProcess', // не держать запасной процесс «на всякий случай»
  // звук — в основном процессе: иначе служебный аудиопроцесс перезапускается и Windows
  // сбрасывает громкость «Пульса» в микшере громкости
  'AudioServiceOutOfProcess',
  'MediaRouter', 'DialMediaRouteProvider', 'Translate', 'OptimizationHints', 'AutofillServerCommunication',
  // ушедшую страницу ВК не держать в памяти «для кнопки Назад» (иначе выгрузка не освобождает память)
  'BackForwardCache',
  // с этим расчётом окно после сворачивания/перекрытия оставалось чёрным (интерфейс не перерисовывался)
  'CalculateNativeWinOcclusion',
].join(','));
// Разрешаем ручную сборку мусора — чистим память страницы ВК, когда она простаивает
app.commandLine.appendSwitch('js-flags', '--expose-gc' + (!app.isPackaged && process.env.VKP_JS ? ' ' + process.env.VKP_JS : ''));
// замеры памяти: VKP_SW="name=value;name2" — дополнительные ключи Chromium на этот запуск
for (const kv of String(!app.isPackaged && process.env.VKP_SW || '').split(';').filter(Boolean)) { const [k, v] = kv.split('='); v ? app.commandLine.appendSwitch(k, v) : app.commandLine.appendSwitch(k); }
// Отладка вёрстки страниц ВК: VKP_INSPECT=1 открывает порт для осмотра страниц (только на этот запуск)
if (!app.isPackaged && process.env.VKP_INSPECT) app.commandLine.appendSwitch('remote-debugging-port', '9333');
// Скрытая страница ВК должна запускать звук по нашим командам без «живого» клика
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win, vk, ui, tray;
const {playerIPC, securityPage, pendingReads} = require('./safety');
const ipcMain = playerIPC(rawIPC, () => ui?.webContents, require('node:url').pathToFileURL(path.join(__dirname,'ui','index.html')).href);
let sharedRead = pendingReads();

let remember=false, wiping=false, limited=true, hiddenAt=0, storageFailed=false;
const vkPartition=()=>remember?'persist:vk':'vk-private';
const marker=path.join(app.getPath('userData'),'cleanup.pending');
function resting(){
  return idle(limited, !!win && win.isVisible() && !win.isMinimized(),
    !!lastState.title && lastState.paused===false, hiddenAt ? Date.now()-hiddenAt : 0);
}
function securityInfo(){
  let last=null;
  try { last=JSON.parse(fs.readFileSync(stopFile,'utf8')); } catch {}
  return {connected:guard.active && !!vkApiSession && vkSignedIn===true, limited,
    remember, rememberNext:readSettings().remember===true, storageFailed, last, monitoring:guard.active};
}
ipcMain.handle('security-info',securityInfo);
ipcMain.handle('security-remember',(_e,enabled)=>{
  // A live partition cannot be switched safely. Never copy a signed-in session.
  if (!remember && !wiping && guard.active && typeof enabled==='boolean') {
    if(enabled && !safeStorage.isEncryptionAvailable()) return null;
    patchSettings({remember:enabled});
    if(readSettings().remember!==enabled) return null;
  }
  return securityInfo();
});
ipcMain.handle('security-idle',(_e,on)=>{
  limited=on===true;
  patchSettings({limited});
  if(!limited) genreWorker();
  return securityInfo();
});
const stopFile = path.join(app.getPath('userData'), 'last-stop.json');
function recordStop(reason) {
  try { fs.writeFileSync(stopFile, JSON.stringify({at:Date.now(),reason})); } catch {}
}
function previousStop() {
  try { return JSON.parse(fs.readFileSync(stopFile,'utf8')); } catch { return null; }
}
require('./radio')(ipcMain, () => ui?.webContents);
let miniPrev = null, wasMax = false;
const vkVisible = false; // сайт ВК на экране только для входа (loginMode)
let loginMode = false;   // ВК показан, потому что нужен вход
let quitting = false;
let lastState = {};
let lastTrackKey = '';

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', showWin);

function showWin() {
  if (!win) return;
  win.show();
  win.focus();
}

function layout() {
  if (!win || !vk || !ui) return;
  const shown = vkVisible || loginMode;
  const [w, h] = win.getContentSize();
  // Страница ВК используется только для входа и получения токена сессии, потом выгружается.
  const top = shown ? TITLE_H + 48 : TITLE_H;
  vk.setBounds({ x: 0, y: top, width: Math.max(400, w), height: Math.max(100, h - top) });
  ui.setBounds({ x: 0, y: 0, width: w, height: shown ? top : h });
  ui.webContents.send('vk-visible', { shown, loginMode });
  if (!vk.webContents.isDestroyed() && !vk.webContents.isCrashed()) vk.webContents.send('vk-hidden', !shown);
}

const isVkSite = (u) => /^(m\.)?vk\.(com|ru)$/.test(u.hostname);
const isVkMusic = (u) => isVkSite(u) && /^\/(?:audio|audios\d+|music|artist)(?:\/|$)/.test(u.pathname);
const isVkLogin = (u) => !isVkSite(u) || /^\/(?:login|join|restore|authcheck|challenge)(?:[.\w/-]*$)/.test(u.pathname);
const loadVk = (url) => guard.active && vk.webContents.loadURL(url).catch(() => {});

function checkUrl(url) {
  if (securityPage(url)) return guard.stop("vk");
  if (!url.startsWith('https://')) return;
  const u = new URL(url);
  if (isVkLogin(u)) requestLogin(false);
}

// ---------- Единый плеер («native», обычный <audio> в интерфейсе) + прямой API ВК ----------
// Скрытая страница ВК нужна только для официального входа и обновления токена веб-сессии,
// после чего сразу выгружается в пустой документ (экономия ~800+ МБ памяти и без DOM-костылей).
const engine = 'native';
const TRANSPORT = new Set(['toggle', 'next', 'prev', 'seek', 'volume', 'volDelta', 'setShuffle', 'playSearch', 'stop']);
const UNLOAD_MS = +process.env.VKP_UNLOAD_MS || 5000;
let vkUnloaded = false, vkUnloadTimer = null, initialLoaded = false;

function scheduleVkUnload() {
  clearTimeout(vkUnloadTimer);
  if (process.env.VKP_NOUNLOAD) return;
  vkUnloadTimer = setTimeout(() => {
    if (!vk || vkUnloaded || loginMode || loginPending || !vkApiSession) return;
    vlog('vk page unloaded (session token active)');
    vkUnloaded = true;
    // пустой документ с другим «сайтом» — Chromium переносит его в новый маленький процесс, а старый закрывает
    vk.webContents.loadURL('data:text/html,').catch(() => {});
  }, UNLOAD_MS);
}

// Параметры запросов музыки берём пассивно из веб-сессии пользователя при загрузке vk.ru/audio.
let vkApiSession = null;

let vkSignedIn = null;
function observeVkApi(details, url) {
  if (details.webContentsId !== vk.webContents.id || url.protocol !== 'https:' ||
      !/^(?:web\.)?api\.vk\.(?:ru|com)$/.test(url.hostname) ||
      !/^\/method\/(?:audio\.|catalog\.|execute\.(?:getAudio|audio))\w*$/i.test(url.pathname)) return;
  const raw = Buffer.concat((details.uploadData || []).flatMap((part) => part.bytes ? [Buffer.from(part.bytes)] : [])).toString('utf8').trim();
  let body;
  try { body = new URLSearchParams(raw.startsWith('{') ? JSON.parse(raw) : raw); } catch { return; }
  const param = (name) => body.get(name) || url.searchParams.get(name) || '';
  const token = param('access_token'), version = param('v'), client = param('client_id'), platform = param('vk_platform');
  if (token.length <= 20 || !/^\d+\.\d+$/.test(version) || (client && !/^\d+$/.test(client))) return;
  const page = new URL(details.frame?.url || vk.webContents.getURL() || VK_HOME);
  if (!isVkSite(page)) return;
  if (token === vkApiSession?.token && url.origin === vkApiSession.origin &&
      version === vkApiSession.version && client === vkApiSession.client && platform === vkApiSession.platform &&
      page.origin === vkApiSession.pageOrigin) return;
  vkApiSession = { token, origin: url.origin, version, client, platform, pageOrigin: page.origin };
  onVkTokenCaptured();
}

async function onVkTokenCaptured() {
  if (loginMode || loginPending) return;
  if (!(await hasVkSession())) return;
  onSessionReady();
}

function onSessionReady() {
  if (!guard.active) return;
  redirected = false;
  setPageIssue('');
  vkSignedIn = true;
  scheduleVkUnload();
  flushCookies();
  if (!initialLoaded) {
    initialLoaded = true;
    boot(80, 'Загрузка вашей музыки…');
    loadMyAudio(true).finally(() => boot(100, 'Готово'));

    setTimeout(() => boot(100, 'Готово'), 8000);
  }
}

const guard = require('./session-stop').sessionStop(reason => {
  recordStop(reason);
  clearTimeout(myRefreshTimer);
  vkApiSession = null;
  vkSignedIn = false;
  clearTimeout(vkUnloadTimer);
  const detail = {
    sleep: 'Компьютер выходил из активного режима. Проверьте подключение перед новым запуском.',
    network: 'Windows сообщила об изменении сети. Проверьте подключение и VPN.',
    monitor: 'Не удалось следить за состоянием сети.',
    warning: 'ВК сообщил о возможном взломе или заморозке. Проверьте аккаунт в официальном приложении ВК. Пульс не будет повторять вход.',
    vk: 'ВК отклонил запрос или требует проверки. Проверьте безопасность аккаунта в официальном приложении ВК.',

  }[reason];
  if (vk && !vk.webContents.isDestroyed()) {
    vk.webContents.stop();
    vk.webContents.session.closeAllConnections().catch(()=>{});
  }
  if (ui && !ui.webContents.isDestroyed()) ui.webContents.setAudioMuted(true);
  require('electron').dialog.showMessageBox({
    type:'warning', title:'Пульс', message:'Сеанс остановлен', detail,
    buttons:['Закрыть Пульс']
  }).finally(()=>app.quit());
});

async function vkApiMain(method, params = {}) {
    if (!guard.active) throw new Error('Сеанс остановлен');

    const current = vkApiSession;
    if (!current) throw new Error('Нет действующей авторизации ВК');
    const pageOrigin = current.pageOrigin;
    const url = new URL('/method/' + method, current.origin);
    url.searchParams.set('v', current.version);
    if (current.client) url.searchParams.set('client_id', current.client);
    if (current.platform) url.searchParams.set('vk_platform', current.platform);
    const body = new URLSearchParams({ ...params, access_token: current.token });
    const r = await vk.webContents.session.fetch(url.href, {
      method: 'POST', body: body.toString(), credentials: 'include', signal: AbortSignal.any([guard.signal, AbortSignal.timeout(10000)]),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: pageOrigin, Referer: pageOrigin + '/' },
      redirect: 'error',
    });
    guard.inspect(r.status);
    if (!r.ok) throw new Error('VK HTTP ' + r.status);
    const j = await r.json();
    guard.inspect(r.status, j.error?.error_code);
    guard.signal.throwIfAborted();
    if (!j.error && Object.hasOwn(j, 'response')) return j.response;
    if (!j.error) throw new Error('Неожиданный ответ API ВК');
    throw new Error('VK API ' + Number(j.error.error_code));
}

const vkApi = new VkApi({ callApi: (method, params) => vkApiMain(method, params), log: vlog });
const vkAccountLoads = new Map();
const vkDataLoaders = new Map([
  ['profile', () => vkApi.getProfile()],
  ['friends', () => vkApi.getFriends()],
  ['discover', () => vkApi.getDiscover()],
]);

async function loadVkAccountData(type) {
  if (vkAccountLoads.has(type)) return;
  if (loginMode || loginPending) {
    if (type !== 'profile') ui?.webContents.send(type, null);
    return;
  }
  const request = vkDataLoaders.get(type)();
  vkAccountLoads.set(type, request);
  try {
    const result = await request;
    if (vkAccountLoads.get(type) === request) ui?.webContents.send(type, result);
  } catch (e) {
    vlog('vk ' + type, e.message);
    if (type !== 'profile' && vkAccountLoads.get(type) === request) ui?.webContents.send(type, null);
  } finally {
    if (vkAccountLoads.get(type) === request) vkAccountLoads.delete(type);
  }
}

function resetReads() {
  sharedRead = pendingReads();
  clearTimeout(myRefreshTimer);
  searchSeq++; hintSeq++; artistSeq++; friendSeq++;
  myLastAt = 0;
}
let myLastAt = 0;
async function loadMyAudio(force = false) {
  if (!guard.active || loginMode || loginPending) return;
  if (!force && vkApi.myTracks.length && Date.now() - myLastAt < 30000) {
    ui?.webContents.send('list', { view: 'my', tracks: vkApi.myTracks, api: true });
    return;
  }
  try {
    const read = sharedRead;
    const res = await read('library',()=>vkApi.getMyAudio());
    if (read !== sharedRead || !guard.active) return;
    myLastAt = Date.now();
    if (res.tracks.length) boot(100, 'Готово');
    ui?.webContents.send('list', { view: 'my', tracks: res.tracks, api: true });
    ui?.webContents.send('mycount', { count: res.count, seconds: res.seconds });
  } catch (e) {
    vlog('vk my', e.message);
  }
}

let searchSeq = 0;
async function searchMain(q) {
  const my = ++searchSeq;
  if (loginPending || loginMode) {
    ui?.webContents.send('list', { view: 'search', query: q, tracks: [], error: 'login' });
    return;
  }
  try {
    const tracks = await sharedRead('tracks:'+q,()=>vkApi.search(q, 100));
    if (my !== searchSeq || !ui) return;
    ui.webContents.send('list', { view: 'search', query: q, tracks });
  } catch (e) {
    vlog('search', e.message);
    if (my !== searchSeq || !ui) return;
    const isAuth = /действующей авторизации|(?:^|:\s*)(?:5|1114|1116):/.test(e.message);
    ui.webContents.send('list', { view: 'search', query: q, tracks: [], error: isAuth ? 'login' : 'search' });
  }
}

let hintSeq = 0;
async function artistHintMain(q) {
  const my = ++hintSeq;
  if (loginPending || loginMode) return;
  try {
    const res = await sharedRead('artist:'+q,()=>vkApi.getArtistHint(q));
    if (my === hintSeq && ui) ui.webContents.send('artist-hint', res);
  } catch (e) {
    vlog('artistHint', e.message);
    if (my === hintSeq && ui) ui.webContents.send('artist-hint', { q });
  }
}

let artistSeq = 0;
async function openArtistMain(val) {
  const my = ++artistSeq;
  if (loginPending || loginMode) {
    ui?.webContents.send('artist', { error: true, name: val?.name || '' });
    return;
  }
  try {
    const res = await vkApi.getArtist(val || {}, (part) => {
      if (my === artistSeq && ui) ui.webContents.send('artist', part);
    });
    if (res?.error && my === artistSeq && ui) ui.webContents.send('artist', res);
  } catch (e) {
    vlog('artist', e.message);
    if (my === artistSeq && ui) ui.webContents.send('artist', { error: true, name: val?.name || '' });
  }
}

let friendSeq = 0;
async function loadFriendAudio(fid) {
  const my = ++friendSeq;
  if (loginPending || loginMode) {
    ui?.webContents.send('friend', { fid: String(fid), tracks: [], done: true, error: 'login' });
    return;
  }
  try {
    const res = await vkApi.getFriendAudio(fid, (part) => {
      if (my === friendSeq && ui) ui.webContents.send('friend', part);
    });
    if (my === friendSeq && ui) ui.webContents.send('friend', res);
  } catch (e) {
    vlog('friend', e.message);
    if (my === friendSeq && ui) ui.webContents.send('friend', { fid: String(fid), tracks: [], done: true, error: 'fail' });
  }
}

let myRefreshTimer = null;
async function addRemoveMain(info, remove) {
  const obj = info && typeof info === 'object' ? info : { id: info };
  const id = obj.current ? '__current' : obj.id;
  if (loginPending || loginMode) {
    ui?.webContents.send('added', { id, status: 'login' });
    return;
  }
  try {
    const status = await vkApi.addOrRemove(obj, remove);
    vlog('added-result', { id, status });
    ui?.webContents.send('added', { id, status });
    if (guard.active && (status === 'added' || status === 'removed')) {
      myLastAt = 0;
      clearTimeout(myRefreshTimer);
      myRefreshTimer = setTimeout(() => loadMyAudio(true), 1500);
    }
  } catch (e) {
    vlog('add/remove error', e.message);
    const isAuth = /действующей авторизации|(?:^|:\s*)(?:5|1114|1116):/.test(e.message);
    ui?.webContents.send('added', { id, status: isAuth ? 'login' : 'error' });
  }
}

function sendCmd(type, value) {
  if (TRANSPORT.has(type)) {
    ui?.webContents.send('native-cmd', { type, value });
    return;
  }
  if (vkDataLoaders.has(type)) { loadVkAccountData(type); return; }
  switch (type) {
    case 'view': if (value === 'my') loadMyAudio(false); break;
    case 'list': loadMyAudio(false); break;
    case 'fullMy': loadMyAudio(false); break;
    case 'refreshMy': case 'myApi': loadMyAudio(true); break;
    case 'search': searchMain(value); break;
    case 'artistHint': artistHintMain(value); break;
    case 'artist': openArtistMain(value); break;
    case 'friend': loadFriendAudio(value); break;
    case 'add': case 'remove': addRemoveMain(value, type === 'remove'); break;
    case 'addCurrent': case 'removeCurrent':
      addRemoveMain({ id: lastState.id, key: lastState.key, title: lastState.title, artist: lastState.artist, current: true }, type === 'removeCurrent');
      break;
    default: break;
  }
}

ipcMain.on('engine', () => {});
ipcMain.on('native-state', (_e, st) => { if (st && typeof st === 'object') onState(st); });

// ссылки на файлы: audio.getById по 'owner_id_aid_key' (ссылки живут несколько часов и привязаны к IP)
ipcMain.handle('native-resolve', async (_e, list) => {
  try { return await vkApi.resolveTracks(list); } catch (e) { vlog('native-resolve', e.message); return []; }
});
// VK Микс: бесконечный поток — каждый запрос даёт следующую пачку треков
ipcMain.handle('native-mix', async (_event, count) => {
  try { return await vkApi.getMix(count); } catch (e) { vlog('native-mix', e.message); return []; }
});
ipcMain.handle('native-playlist', async (e, playlist) => {
  if (e.sender !== ui?.webContents) return [];
  try { return await vkApi.getPlaylist(playlist); } catch (err) { vlog('native-playlist', err.message); return []; }
});
ipcMain.handle('native-search', async (_e, q) => {
  try { return await vkApi.searchPlayable(q, 20); } catch (e) { vlog('native-search', e.message); return []; }
});

function createWindow() {
  win = new BrowserWindow({
    width: 400,
    height: 740,
    minWidth: 340,
    minHeight: 620,
    frame: false,
    show: false,
    backgroundColor: '#000000',
    icon: ICON,
    title: 'Пульс',
  });
  if (process.platform === 'win32' && app.isPackaged) {
    win.setAppDetails({
      appId: APP_ID,
      appIconPath: process.execPath,
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"`,
      relaunchDisplayName: 'Пульс',
    });
  }
  for (const name of ['hide','minimize']) win.on(name,()=>{hiddenAt=Date.now();});
  for (const name of ['show','restore']) win.on(name,()=>{hiddenAt=0; genreWorker();});
  ui = new WebContentsView({
    webPreferences: {
      partition:'pulse-ui',
      preload: path.join(__dirname, 'ui-preload.js'),
      backgroundThrottling: false,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      devTools: !app.isPackaged,
      spellcheck: false,
    },
  });
  ui.setBackgroundColor('#000000');
  // Защита: интерфейс никуда не уходит и не открывает окна; ссылки — только в обычном браузере
  ui.webContents.on('will-navigate', (e) => e.preventDefault());
  ui.webContents.setWindowOpenHandler(({ url }) => {
    if (trusted(url,'external')) require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });
  const uiPermissions = ['media', 'clipboard-sanitized-write', 'fullscreen'];
  if (process.env.VKP_T53) uiPermissions.push('display-capture');
  ui.webContents.session.webRequest.onBeforeRequest({urls:['https://*/*','http://*/*']}, (_d,cb)=>cb({cancel:!guard.active}));
  ui.webContents.session.setPermissionRequestHandler((_wc, perm, cb) => cb(uiPermissions.includes(perm)));
  if (process.env.VKP_SHOT || process.env.VKP_TEST || process.env.VKP_T10) ui.webContents.on('console-message', (_e, l, m, line) => console.log('UI:', m, line));
  ui.webContents.on('console-message', (_e, level, msg, line) => { if (level >= 2) vlog('ui:', msg.slice(0, 300), 'line', line); });
  ui.webContents.loadFile(path.join(__dirname, 'ui', 'index.html'));
  // всегда открываемся в базовом размере (400×740) по центру — без самопроизвольного расширения
  ui.webContents.once('did-finish-load', () => {
    if (!process.env.VKP_T25 && !process.env.VKP_T11) { win.unmaximize(); win.setSize(400, 740); win.center(); }
    layout(); win.show();
  });
  win.on('resize', layout);
  // после сворачивания и перекрытия окна — заставляем интерфейс перерисоваться
  const repaint = () => setTimeout(() => { try { ui.webContents.invalidate(); layout(); } catch {} }, 50);
  for (const ev of ['restore', 'show', 'focus']) win.on(ev, repaint);
  const sendMax = () => ui && ui.webContents.send('maximized', win.isMaximized() || win.isFullScreen());
  win.on('maximize', sendMax); win.on('unmaximize', sendMax);
  win.on('enter-full-screen', () => { sendMax(); layout(); });
  win.on('leave-full-screen', () => { sendMax(); layout(); });
  win.on('close', (e) => {
    if (!quitting) { e.preventDefault(); win.hide(); }
  });

  vk = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'vk-preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: vkPartition(),  // вход сохраняется между запусками
      backgroundThrottling: false,
      devTools: !app.isPackaged,
    },
  });
  vk.setBackgroundColor('#000000'); // под страницей ВК — чёрный, а не белый
  win.contentView.addChildView(vk);
  win.contentView.addChildView(ui); // добавлен последним — лежит сверху

  // Защита от падений: если интерфейс упал или завис, сайт ВК под ним стал бы виден —
  // прячем ВК за край и перезапускаем интерфейс; упавшую страницу входа открываем заново.
  let uiHung = null;
  const reviveUi = (why) => {
    vlog('ui revive:', why);
    try { vk.setBounds({ x: -3000, y: TITLE_H, width: 400, height: 600 }); } catch {}
    ui.webContents.once('did-finish-load', () => layout());
    ui.webContents.reload();
  };
  ui.webContents.on('render-process-gone', (_e, d) => { if (!quitting) reviveUi('gone ' + d.reason); });
  ui.webContents.on('unresponsive', () => { clearTimeout(uiHung); uiHung = setTimeout(() => reviveUi('unresponsive'), 8000); });
  ui.webContents.on('responsive', () => clearTimeout(uiHung));
  // Звук играет в главном процессе и декодируется в UI-процессе: повышенный приоритет убирает треск под нагрузкой.
  const boost = (pid) => { try { if (pid) require('os').setPriority(pid, require('os').constants.priority.PRIORITY_ABOVE_NORMAL); } catch (e) { vlog('priority', e.message); } };
  boost(process.pid);
  ui.webContents.on('did-finish-load', () => boost(ui.webContents.getOSProcessId()));
  vk.webContents.on('dom-ready', () => vk.webContents.send('vk-hidden', !(vkVisible || loginMode)));
  vk.webContents.on('render-process-gone', (_e, d) => {
    if (quitting || vkUnloaded) return; // выгрузили сами
    vlog('vk page gone:', d.reason);
    pageUnavailable('Окно входа ВК закрылось');
  });

  // Пассивно читаем параметры веб-сессии ВК (без блокировки запросов сайта или рекламы).
  vk.webContents.session.webRequest.onBeforeRequest((details, cb) => {
    if (!guard.active) return cb({cancel:true});
    if (details.resourceType === 'mainFrame' && securityPage(details.url)) {
      cb({cancel:true});
      guard.stop('vk');
      return;
    }
    if (details.resourceType === 'mainFrame' && !trusted(details.url) && details.url !== 'data:text/html,' && details.url !== 'about:blank') return cb({cancel:true});
    try { const u = new URL(details.url); observeVkApi(details, u); } catch {}
    cb({});
  });

  // Реальные этапы запуска для экрана загрузки
  vk.webContents.on('did-start-loading', () => boot(20, 'Подключение к ВК…'));
  vk.webContents.on('dom-ready', () => boot(45, 'Загрузка сессии…'));
  vk.webContents.on('did-finish-load', () => boot(65, 'Проверка входа…'));
  // Защита: страница авторизации может открывать только ВК и сервисы входа
  const restrict = (e,url) => { if (!trusted(url)) e.preventDefault(); };
  vk.webContents.on('will-navigate',restrict);
  vk.webContents.on('will-redirect',restrict);
  vk.webContents.on('did-create-window',child=>{
    child.webContents.on('will-navigate',restrict);
    child.webContents.on('will-redirect',restrict);
    child.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  });
  vk.webContents.session.webRequest.onCompleted(d=>{
    if (d.resourceType === 'mainFrame' && /^https:\/\/(?:[\w-]+\.)*vk\.(?:com|ru)\//i.test(d.url)) guard.inspect(d.statusCode);
  });
  vk.webContents.session.setPermissionRequestHandler((_wc, perm, cb) => cb(['fullscreen', 'clipboard-sanitized-write', 'media'].includes(perm)));
  // Никаких всплывающих окон — разрешаем только вход через VK ID
  vk.webContents.setWindowOpenHandler(({ url }) => {
    if (trusted(url,'popup')) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, width: 480, height: 640, parent: win, modal: false } };
    }
    console.log('popup blocked:');
    return { action: 'deny' };
  });
  // Страницы входа id.vk.ru запрещают встраивать стили (CSP) — добавляем исправление вёрстки через Electron.
  // Блок «Введите код с телефона» шириной 400 px + отступы по 16 px вылезал за окно и съезжал вправо.
  vk.webContents.on('dom-ready', () => {
    try {
      if (!/(^|\.)id\.vk\.(ru|com)$/.test(new URL(vk.webContents.getURL()).hostname)) return;
      vk.webContents.insertCSS(`
        [class*="Layout-module__container"] { box-sizing: border-box !important; max-width: 100% !important; }
        html, body { overflow-x: hidden !important; }
      `).catch(() => {});
    } catch {}
  });
  vk.webContents.on('did-navigate', (_e, url) => checkUrl(url));
  vk.webContents.on('did-navigate-in-page', (_e, url, isMainFrame) => { if (isMainFrame) checkUrl(url); });
  vk.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (!isMain || code === -3 || vkUnloaded || !guard.active) return;
    if (securityPage(url)) return guard.stop('vk');
    pageUnavailable('Не удалось загрузить страницу ВК');
  });
  ui.webContents.on('did-finish-load',sendPageStatus);
  loadVk(VK_HOME);

  layout();
}

// ---------- Статус в Discord ----------
const { DiscordPresence } = require('./discord');
const DISCORD_ID = (() => { try { return require('./package.json').volnaDiscord || ''; } catch { return ''; } })();
const discord = new DiscordPresence(DISCORD_ID, (m) => vlog(m));
function discordEnabled() { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).discord !== false; } catch { return true; } }
ipcMain.handle('discord-get', () => ({ available: !!DISCORD_ID, enabled: discordEnabled() }));
ipcMain.handle('discord-set', (_e, on) => {
  let st = {}; try { st = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch {}
  st.discord = !!on; fs.writeFileSync(settingsFile(), JSON.stringify(st, null, 2));
  discord.setEnabled(!!on);
  return { available: !!DISCORD_ID, enabled: !!on };
});


function onState(s) {
  lastState = s;
  if (DISCORD_ID) discord.update(s);
  if (ui) ui.webContents.send('state', s);

  const key = `${s.artist}—${s.title}`;
  if (s.title && key !== lastTrackKey) {
    lastTrackKey = key;
    if (tray) tray.setToolTip(`${s.artist} — ${s.title}`.slice(0, 127));
  }
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
  tray.setToolTip('Пульс');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Пауза / Играть', click: () => sendCmd('toggle') },
    { label: 'Следующий', click: () => sendCmd('next') },
    { label: 'Предыдущий', click: () => sendCmd('prev') },
    { type: 'separator' },
    { label: 'Показать', click: showWin },
    { label: 'Выход', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => (win.isVisible() && win.isFocused() ? win.hide() : showWin()));
}

// ---------- Журнал для разбора проблем: %APPDATA%\vk-player\volna.log (только на этом компьютере) ----------
function vlog() {} // Не сохранять данные сеанса в журнал.

// ---------- Горячие клавиши (настраиваются, хранятся в settings.json) ----------
const ACTIONS = {
  toggle: () => sendCmd('toggle'),
  next: () => sendCmd('next'),
  prev: () => sendCmd('prev'),
  volUp: () => sendCmd('volDelta', 0.05),
  volDown: () => sendCmd('volDelta', -0.05),
};
const DEFAULT_KEYS = {
  toggle: 'Alt+P',
  next: 'Alt+N',
  prev: 'Alt+B',
  volUp: 'Alt+Up',
  volDown: 'Alt+Down',
};
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
function loadKeys() {
  try { return { ...DEFAULT_KEYS, ...JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).hotkeys }; }
  catch { return { ...DEFAULT_KEYS }; }
}
function saveKeys(keys) {
  try {
    let st = {};
    try { st = JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch {}
    st.hotkeys = keys; // остальные настройки (адрес «Моей музыки» и т.п.) не трогаем
    fs.writeFileSync(settingsFile(), JSON.stringify(st, null, 2));
  } catch (e) { console.warn(e.message); }
}
let hotkeys = {};
let hotkeyStatus = {};
// ---------- Кнопки мыши: перехватчик (uiohook) ----------
// Клавиатуру целиком отдаём Windows (globalShortcut). Перехватчик нужен только для кнопок мыши
// и запускается, лишь когда на мышь действительно что-то назначено.
let hook = null, hookOn = false;
let hookCombos = {};    // 'Alt+Mouse4' -> действие
function ensureHook(need) {
  if (need && !hook) {
    try {
      hook = require('uiohook-napi');
      hook.uIOhook.on('mousedown', (e) => {
        const mods = [];
        if (e.ctrlKey) mods.push('CommandOrControl');
        if (e.altKey) mods.push('Alt');
        if (e.shiftKey) mods.push('Shift');
        if (e.metaKey) mods.push('Super');
        const action = hookCombos[[...mods, 'Mouse' + Number(e.button)].join('+')];
        if (action) setImmediate(ACTIONS[action]);
      });
      app.on('will-quit', () => { try { hook.uIOhook.stop(); } catch {} });
    } catch (e) { vlog('uiohook unavailable', e.message); hook = null; return false; }
  }
  if (!hook) return false;
  try {
    if (need && !hookOn) { hook.uIOhook.start(); hookOn = true; }
    else if (!need && hookOn) { hook.uIOhook.stop(); hookOn = false; }
  } catch (e) { vlog('uiohook toggle failed', e.message); return false; }
  return true;
}

function registerHotkeys() {
  globalShortcut.unregisterAll();
  hotkeys = loadKeys();
  hotkeyStatus = {};
  hookCombos = {};
  for (const [action, acc] of Object.entries(hotkeys)) {
    if (!acc) { hotkeyStatus[action] = 'off'; continue; }
    if (/(^|\+)Mouse\d$/.test(acc)) { hookCombos[acc] = action; continue; }
    try { hotkeyStatus[action] = globalShortcut.register(acc, ACTIONS[action]) ? 'ok' : 'busy'; }
    catch { hotkeyStatus[action] = 'bad'; }
  }
  const mouseOk = ensureHook(Object.keys(hookCombos).length > 0);
  for (const action of Object.values(hookCombos)) hotkeyStatus[action] = mouseOk ? 'ok' : 'bad';
  // Медиа-клавиши клавиатуры/наушников — всегда
  const media = { MediaPlayPause: 'toggle', MediaNextTrack: 'next', MediaPreviousTrack: 'prev' };
  for (const [acc, action] of Object.entries(media)) {
    if (Object.values(hotkeys).includes(acc)) continue;
    try { globalShortcut.register(acc, ACTIONS[action]); } catch {}
  }
}
ipcMain.handle('hotkeys-get', () => ({ keys: hotkeys, status: hotkeyStatus }));
ipcMain.handle('hotkeys-set', (_e, { action, accel }) => {
  const keys = loadKeys();
  if (action === '*reset') Object.assign(keys, DEFAULT_KEYS);
  else if (action in DEFAULT_KEYS) {
    for (const k of Object.keys(keys)) if (accel && keys[k] === accel) keys[k] = ''; // одно сочетание — одно действие
    keys[action] = accel || '';
  }
  saveKeys(keys);
  registerHotkeys();
  return { keys: hotkeys, status: hotkeyStatus };
});
// Пока пользователь записывает сочетание — глобальные клавиши отключены
ipcMain.on('hotkeys-pause', (_e, paused) => { if (paused) { globalShortcut.unregisterAll(); hookCombos = {}; } else registerHotkeys(); });

// ---------- Громкость: храним в файле, чтобы она переживала обновления ----------
const volumeFile = () => path.join(app.getPath('userData'), 'volume.json');
ipcMain.on('volume-get', (e) => { try { e.returnValue = JSON.parse(fs.readFileSync(volumeFile(), 'utf8')).volume; } catch { e.returnValue = null; } });
ipcMain.on('volume-save', (_e, v) => { try { fs.writeFileSync(volumeFile(), JSON.stringify({ volume: v })); } catch {} });

// ---------- Жанры исполнителей: ВК их не отдаёт — берём из каталога iTunes (бесплатно, без ключа), кэшируем ----------
const genreFile = () => path.join(app.getPath('userData'), 'genres.json');
let genreCache = null, genreQ = [], genreBusy = false;
const genres = () => { if (!genreCache) { try { genreCache = JSON.parse(fs.readFileSync(genreFile(), 'utf8')); } catch { genreCache = {}; } } return genreCache; };
function niceGenre(g) {
  g = String(g || '').replace(/\u00a0/g, ' ').trim();
  const m = /^(.*?) на русском языке$/i.exec(g);
  return m ? 'Русский ' + m[1].toLowerCase() : g;
}
async function genreWorker() {
  if (genreBusy) return; genreBusy = true;
  while (genreQ.length && guard.active && !resting()) {
    const a = genreQ.shift(), k = a.toLowerCase();
    if (k in genres()) continue;
    try {
      const r = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(a)}&entity=musicArtist&limit=5&country=ru&lang=ru_ru`, { signal: AbortSignal.timeout(8000) });
      if (r.status === 403 || r.status === 429) break;
      const j = await r.json();
      const hit = (j.results || []).find((x) => String(x.artistName).toLowerCase() === k);
      genres()[k] = hit ? niceGenre(hit.primaryGenreName) : '';
      if (remember && !wiping) fs.writeFileSync(genreFile(), JSON.stringify(genres()));
      if (ui) ui.webContents.send('genres', { [k]: genres()[k] });
    } catch (e) { vlog('genre lookup failed', a, e.message); }
    await new Promise((z) => setTimeout(z, 3200)); // у iTunes лимит ~20 запросов в минуту
  }
  genreBusy = false;
}
ipcMain.handle('genres-get', (_e, artists) => {
  const out = {};
  for (const a of artists || []) {
    const k = String(a).toLowerCase();
    if (k in genres()) out[k] = genres()[k];
    else if (!genreQ.some((x) => x.toLowerCase() === k)) genreQ.push(String(a));
  }
  genreWorker();
  return out;
});

// ---------- «Слушать вместе»: связь через HTTPS (порт 443, ntfy.sh) + публичные MQTT-брокеры ----------
// У разных провайдеров в РФ бывают заблокированы нестандартные порты (8081/8084/8884) или отдельные брокеры.
// Поэтому держим параллельно HTTPS-поток на порту 443 и 3 MQTT-брокера: друзья гарантированно встретятся
// хотя бы на одном общем канале, а дубли отбрасываются по id сообщения (mid).
const TG_BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
const TG_NTFY = 'https://ntfy.sh';
let tg = null;
function tgLeave() {
  const room = tg;
  tg = null;
  if (!room) return;
  room.closed = true;
  room.finish(false);
  if (room.ntfyAc) { try { room.ntfyAc.abort(); } catch {} }
  clearTimeout(room.ntfyRetry);
  for (const c of room.clients) c.end(!c.connected);
}
ipcMain.handle('tg-join', (_e, code) => new Promise((resolve) => {
  const roomCode = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(roomCode)) return resolve(false);
  tgLeave();
  const topic = 'volna/v1/room/' + roomCode;
  const ntfyTopic = 'volna_v1_room_' + roomCode;
  const seen = new Map(), subscribed = new Set();
  let resolved = false;
  const timer = setTimeout(() => { if (tg === me && !resolved) tgLeave(); }, 15000);
  const finish = (ok) => { clearTimeout(timer); if (!resolved) { resolved = true; resolve(ok); } };
  const me = tg = { clients: [], subscribed, topic, ntfyTopic, ntfyOpen: false, ntfyAc: null, ntfyRetry: null, ntfyLastHb: 0, closed: false, finish };
  const onlineCount = () => subscribed.size + (me.ntfyOpen ? 1 : 0);
  const status = () => { if (ui && tg === me) ui.webContents.send('tg-status', onlineCount() ? 'online' : 'offline'); };

  let ntfyOpenTime = 0;
  const acceptMessage = (raw, serverTime) => {
    if (tg !== me || !raw || raw.length > 4096) return;
    // Отбрасываем старые сообщения из истории ntfy (старше 45 с по часам сервера — не зависит от часов ПК)
    if (serverTime && ntfyOpenTime && ntfyOpenTime - serverTime > 45) return;
    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.k !== 'string' || typeof msg.from !== 'string') return;
    for (const f of ['title', 'artist', 'cover', 'name', 'text']) if (msg[f] != null) msg[f] = String(msg[f]).slice(0, 300);
    if (msg.cover && !/^https:\/\//.test(msg.cover)) msg.cover = '';
    if (msg.pos != null) msg.pos = Math.max(0, Math.min(36000, Number(msg.pos) || 0));
    if (msg.mid) {
      if (seen.has(msg.mid)) return;
      seen.set(msg.mid, Date.now());
      if (seen.size > 500) for (const [k] of seen) { seen.delete(k); if (seen.size < 300) break; }
    }
    if (ui && tg === me) ui.webContents.send('tg-msg', msg);
  };

  // Канал 1: стандартный HTTPS (порт 443) через ntfy.sh JSON stream + автопереподключение
  const connectNtfy = (since = '30s') => {
    if (me.closed || tg !== me) return;
    const ac = new AbortController();
    me.ntfyAc = ac;
    fetch(`${TG_NTFY}/${ntfyTopic}/json?since=${since}`, { signal: ac.signal })
      .then(async (r) => {
        if (!r.ok || !r.body) throw new Error('HTTP ' + r.status);
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of r.body) {
          if (me.closed || tg !== me) break;
          buf += dec.decode(chunk, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            let ev; try { ev = JSON.parse(line); } catch { continue; }
            if (ev.event === 'open') {
              ntfyOpenTime = Number(ev.time) || 0;
              me.ntfyOpen = true;
              vlog('tg connected ntfy.sh:443 ok');
              finish(true);
              status();
              ui?.webContents.send('tg-status', 'joined');
            } else if (ev.event === 'message' && typeof ev.message === 'string') {
              acceptMessage(ev.message, Number(ev.time) || 0);
            }
          }
        }
      })
      .catch((e) => {
        if (!me.closed && e?.name !== 'AbortError') vlog('tg ntfy', e.message);
      })
      .finally(() => {
        if (me.ntfyOpen) { me.ntfyOpen = false; status(); }
        if (!me.closed && tg === me) {
          me.ntfyRetry = setTimeout(() => connectNtfy('15s'), 2500);
        }
      });
  };
  connectNtfy('30s');

  // Канал 2: параллельные MQTT-брокеры (совместимость и резервирование)
  for (const url of TG_BROKERS) {
    try {
      const c = require('mqtt').connect(url, { connectTimeout: 10000, reconnectPeriod: 3000, keepalive: 20, clean: true, resubscribe: false });
      me.clients.push(c);
      c.on('connect', () => c.subscribe(topic, (err, grants) => {
        if (tg !== me || !c.connected) return;
        const ok = !err && grants?.some((grant) => grant.topic === topic && grant.qos < 128);
        vlog('tg connected', new URL(url).host, ok ? 'ok' : 'subscription rejected');
        if (ok) {
          subscribed.add(c);
          finish(true);
          status();
          ui?.webContents.send('tg-status', 'joined');
        }
      }));
      c.on('message', (messageTopic, m) => {
        if (tg !== me || messageTopic !== topic || !m) return;
        acceptMessage(m.toString());
      });
      c.on('close', () => { if (subscribed.delete(c)) status(); });
      c.on('error', (e) => vlog('tg', url, e.message));
    } catch (e) { vlog('tg connect failed', url, e.message); }
  }
}));
ipcMain.on('tg-send', (_e, msg) => {
  if (!tg || !msg || typeof msg !== 'object') return;
  const isHeartbeat = msg.hb === true;
  const payload = { ...msg, ts: Date.now(), mid: Math.random().toString(36).slice(2) + Date.now().toString(36) };
  delete payload.hb;
  const data = JSON.stringify(payload);
  if (Buffer.byteLength(data) > 4096) return;
  for (const c of tg.subscribed) if (c.connected) c.publish(tg.topic, data);
  // В ntfy.sh важные события шлём сразу, а фоновые heartbeat-пакеты — не чаще раза в 10 с (бережём лимиты)
  if (tg.ntfyOpen && (!isHeartbeat || Date.now() - tg.ntfyLastHb >= 10000)) {
    if (isHeartbeat) tg.ntfyLastHb = Date.now();
    fetch(`${TG_NTFY}/${tg.ntfyTopic}`, { method: 'POST', body: data, signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
});
ipcMain.on('tg-leave', () => tgLeave());

// ---------- Пульт с телефона (remote.js): команды выполняет интерфейс, как обычные нажатия ----------
const readSettings = () => { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')); } catch { return {}; } };
const patchSettings = (o) => { try { fs.writeFileSync(settingsFile(), JSON.stringify({ ...readSettings(), ...o }, null, 2)); } catch {} };
const remote = new (require('./remote').Remote)({
  getState: () => lastState,
  sendCmd: (type, value) => { if (ui) ui.webContents.send('remote-cmd', { type, value }); },
  search: (q) => vkApi.search(q, 20).catch(() => []),
  play: (t) => sendCmd('playSearch', t),
  log: vlog,
});
async function remoteInfo() {
  const url = remote.url;
  let qr = '';
  if (url) try { qr = await require('qrcode').toDataURL(url, { margin: 1, width: 360 }); } catch {}
  return { enabled: !!remote.server, url, qr };
}
async function remoteEnable(on, newKey) {
  if (on) {
    const st = readSettings();
    if (remember && !newKey && st.remoteSecret) { try { remote.key=unseal(safeStorage,st.remoteSecret); } catch { newKey=true; } }
    if (newKey) remote.stop();
    await remote.start(newKey);
    if(remember && !wiping) patchSettings({ remote: !!remote.server, remoteSecret: seal(safeStorage,remote.key) });
  } else { remote.stop(); patchSettings({ remote: false }); }
  return remoteInfo();
}
ipcMain.handle('remote-get', () => remoteInfo());
ipcMain.handle('remote-set', (_e, o) => remoteEnable(!!(o && o.enabled), !!(o && o.newKey)));
ipcMain.on('remote-extra', (_e, x) => { if (x && typeof x === 'object') remote.extra = x; });


// ---------- Резервная копия данных интерфейса ----------
const storeFile = () => path.join(app.getPath('userData'), 'store.bin');
// статистика в копии только накапливается: объединяем с уже сохранённой (по дням/трекам — большее значение)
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
function writeStore(o) {
  if (!remember || wiping || storageFailed) return;
  if (!o || !Object.keys(o).length) return;
  try {
    const prev = unseal(safeStorage,fs.readFileSync(storeFile(),'utf8'));
    if (prev && prev.stats) o = { ...o, stats: o.stats ? JSON.stringify(mergeStats(JSON.parse(prev.stats), JSON.parse(o.stats))) : prev.stats };
  } catch {}
  try { const tmp = storeFile() + '.tmp'; fs.writeFileSync(tmp, seal(safeStorage,o)); fs.renameSync(tmp, storeFile()); } catch (e) { storageFailed=true; }
}
ipcMain.on('store-get', (e) => { if(!remember || wiping || !fs.existsSync(storeFile())) {e.returnValue=null;return;} try { e.returnValue = unseal(safeStorage,fs.readFileSync(storeFile(),'utf8')); } catch { storageFailed=true; e.returnValue = null; } });
ipcMain.on('store-save', (_e, o) => writeStore(o));
ipcMain.on('store-save-sync', (e, o) => { writeStore(o); e.returnValue = true; });

// Stop writers before clearing. Retry interrupted cleanup before creating any view.
async function eraseProfile(sessions) {
  fs.writeFileSync(marker,'pending');
  await clearAccount(app.getPath('userData'),sessions);
  fs.unlinkSync(marker);
}
ipcMain.handle('logout', async () => {
  if(wiping) return false;
  wiping=true;
  guard.close();
  vkApiSession=null; vkSignedIn=false; initialLoaded=false;
  resetReads(); vkApi.reset(); vkAccountLoads.clear();
  clearTimeout(vkUnloadTimer); clearTimeout(hiResSaveTimer);
  genreQ=[]; closeLogin();
  remote.stop(); tgLeave(); discord.setEnabled(false);
  const sessions=[vk.webContents.session,ui.webContents.session];
  for (const w of BrowserWindow.getAllWindows()) if(w!==win) w.destroy();
  vk.webContents.stop();
  ui.webContents.setAudioMuted(true);
  try {
    await eraseProfile(sessions);
  } catch {
    await dialog.showMessageBox({type:'error',message:'Не удалось завершить очистку. Проверьте доступ к папке приложения перед повторным запуском.'});
  } finally { app.quit(); }
  return true;
});
ipcMain.handle('save-card', (_e, dataUrl) => {
  const { nativeImage, clipboard } = require('electron');
  const img = nativeImage.createFromDataURL(dataUrl);
  const d = new Date();
  const file = path.join(app.getPath('pictures'), `Пульс — итоги ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.png`);
  fs.writeFileSync(file, img.toPNG());
  clipboard.writeImage(img);
  return file;
});
ipcMain.on('open-path', (_e, p) => require('electron').shell.showItemInFolder(p));
// ---------- Автообновление: последний выпуск в репозитории GitHub ----------
// Репозиторий задаётся в package.json → "volnaUpdates": "владелец/репозиторий". Пусто — проверка выключена.
const UPDATE_REPO = (() => { try { return require('./package.json').volnaUpdates || ''; } catch { return ''; } })();
const verNum = (v) => String(v).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0);
const newer = (a, b) => { const x = verNum(a), y = verNum(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
let updateInfo = null;
const updateFetch = (url, opts = {}) => fetch(url, {
  headers: { 'User-Agent': 'Volna-updater' }, signal: AbortSignal.timeout(8000), ...opts,
});
async function updateFromReleasePage(base) {
  const latest = await updateFetch(new URL('latest', base), { redirect: 'manual' });
  const release = new URL(latest.headers.get('location') || '', base);
  const tagPath = base.pathname + 'tag/';
  if (latest.status < 300 || latest.status >= 400 || release.origin !== base.origin || !release.pathname.startsWith(tagPath)) return null;
  const tag = release.pathname.slice(tagPath.length);
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !newer(tag, app.getVersion())) return null;
  const version = tag.slice(1);
  const url = new URL('download/' + tag + '/Pulse-Setup-' + version + '.exe', base);
  const assets = await updateFetch(new URL('expanded_assets/' + tag, base));
  if (!assets.ok) return null;
  // GitHub показывает SHA-256 в той же строке списка, что и ссылку на установщик.
  const html = await assets.text();
  const rows = html.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/gi);
  for (const [row] of rows) {
    if (!row.includes('href="' + url.pathname + '"')) continue;
    const sha256 = row.match(/\bsha256:([a-f0-9]{64})\b/i)?.[1].toLowerCase();
    return sha256 ? { version, url: url.href, sha256, notes: '' } : null;
  }
  return null;
}
async function checkUpdate() {
  if (resting() || !guard.active || !UPDATE_REPO || !app.isPackaged) return null;
  const base = new URL('https://github.com/' + UPDATE_REPO + '/releases/');
  let info;
  try {
    const r = await updateFetch('https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest');
    if (r.ok) {
      const j = await r.json();
      if (!newer(j.tag_name, app.getVersion())) return null;
      const asset = (j.assets || []).find((a) => /\.exe$/i.test(a.name));
      const sha256 = /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest)?.[1].toLowerCase();
      if (sha256 && asset.browser_download_url?.startsWith(base.href + 'download/')) {
        info = { version: j.tag_name.replace(/^v/, ''), url: asset.browser_download_url,
          sha256, size: asset.size, notes: (j.body || '').slice(0, 400) };
      }
    } else vlog('update API HTTP', r.status);
  } catch (e) { vlog('update API failed', e.message); }
  if (!info) {
    try { info = await updateFromReleasePage(base); }
    catch (e) { vlog('update release page failed', e.message); }
  }
  if (!info) return null;
  updateInfo = info;
  if (ui) ui.webContents.send('update', info);
  return info;
}
ipcMain.handle('update-install', async () => {
  const info = updateInfo;
  if (!info) return false;
  const file = path.join(app.getPath('temp'), 'Volna-Setup-' + info.version + '.exe');
  const r = await updateFetch(info.url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) return false;
  const buf = Buffer.from(await r.arrayBuffer());
  const sha = require('crypto').createHash('sha256').update(buf).digest('hex');
  if (sha !== info.sha256 || (info.size && buf.length !== info.size)) { vlog('update rejected: checksum mismatch'); return false; }
  fs.writeFileSync(file, buf);
  require('child_process').spawn(file, [], { detached: true, stdio: 'ignore' }).unref();
  quitting = true; setTimeout(() => app.quit(), 500);
  return true;
});

rawIPC.on('vk-account-warning', e => {
  if (guard.active && fromVkPage(e)) guard.stop('warning');
});
rawIPC.on('login-ready', (e) => {
  if (guard.active && fromVkPage(e) && loginPending) revealLogin();
});

// Надёжный признак входа — кука сессии ВК (remixsid / remixnsid). Вид страницы у ВК бывает разным
// (у разных людей разные версии интерфейса), поэтому одной «кнопке профиля в шапке» не доверяем.
async function hasVkSession() {
  try {
    const cs = await vk.webContents.session.cookies.get({});
    return cs.some((c) => /^(remixsid|remixnsid)$/.test(c.name) && c.value && c.value.length > 10 && !/deleted/i.test(c.value)
      && /(^|\.)vk\.(ru|com)$/.test(String(c.domain).replace(/^\./, '')));
  } catch { return false; }
}
let backToAppUntil = 0;
let loginPending = false, loginTimer = null;
const fromVkPage = (e) => {
  try {
    return !!vk && e.sender === vk.webContents && e.senderFrame === vk.webContents.mainFrame &&
      /^https:\/\/(?:[\w-]+\.)*vk\.(?:com|ru)\//i.test(e.senderFrame.url);
  } catch { return false; }
};
function closeLogin() {
  clearTimeout(loginTimer);
  loginPending = false;
  loginMode = false;
}
let redirected = false, pageIssue = '';
function sendPageStatus() {
  if(ui && !ui.webContents.isDestroyed()) ui.webContents.send('page-status',pageIssue);
}
function setPageIssue(message) {
  pageIssue=message;
  sendPageStatus();
}
function returnToPlayer() {
  closeLogin();
  layout();
  boot(100,'Готово');
}
function pageUnavailable(message) {
  if (!guard.active || quitting || wiping) return;
  if (vkUnloaded && initialLoaded) return;
  returnToPlayer();
  setPageIssue(message);
}
ipcMain.on('retry-page',()=>{
  if (!pageIssue || !guard.active || wiping || quitting) return;
  setPageIssue('');
  redirected=false;
  goMusic('button');
});
function goMusic(why) {
  if(!guard.active) return;
  if (why !== 'button' && redirected) {
    if (vk.webContents.isLoadingMainFrame()) return;
    return pageUnavailable('ВК не открыл раздел музыки');
  }
  redirected = true;
  setPageIssue('');
  vlog('back to music:', why);
  vkUnloaded = false;
  clearTimeout(vkUnloadTimer);
  returnToPlayer();
  loadVk(VK_HOME);
}
rawIPC.on('vk-auth', (e,logged)=>{
  if (!guard.active || !fromVkPage(e) || e.senderFrame.url !== vk.webContents.getURL()) return;
  handleLoginPage(e.senderFrame.url,logged).catch(()=>pageUnavailable('Не удалось завершить переход в Пульс'));
});
async function handleLoginPage(url,logged) {
  let u; try { u = new URL(url); } catch { return; }
  if (u.protocol !== 'https:') return;
  if (securityPage(url)) return guard.stop('vk');
  if (logged === null) {
    const hasSession = await hasVkSession();
    if (!guard.active || vk.webContents.getURL() !== url || vkUnloaded) return;
    if (isVkLogin(u)) return requestLogin(false);
    if (!hasSession) {
      if (loginPending || loginMode) return;
      if (isVkMusic(u)) return requestLogin();
      if (u.pathname === '/') return requestLogin(false);
      return pageUnavailable('Не удалось подтвердить вход в ВК');
    }
    // A settled music page may have no profile button. Restore the player
    // even if the login pane is still visible or its timer is pending.
    logged = true;
  }
  if (logged === true) {
    if (!isVkSite(u) || isVkLogin(u)) return;
    vkSignedIn = true;
    if (!isVkMusic(u)) return goMusic('site confirmed login');
    returnToPlayer();
    setPageIssue('');
    flushCookies();
    if (vkApiSession) onSessionReady();
    else {
      setTimeout(() => {
        if (guard.active && !initialLoaded && !loginMode && !loginPending && !vkApiSession && !pageIssue)
          setPageIssue('Вход выполнен, музыка пока недоступна');
      },8000);
    }
  } else if (logged === false) {
    if (initialLoaded) return guard.stop('vk');
    vkSignedIn = false;
    vkApiSession = null;
    initialLoaded = false;
    resetReads(); vkApi.reset();
    for (const type of ['friends', 'discover']) if (vkAccountLoads.has(type)) ui?.webContents.send(type, null);
    vkAccountLoads.clear();
    requestLogin(!isVkLogin(u) && u.pathname !== '/');
  }
}

function requestLogin(openHome = true) {
  if (!guard.active || loginMode || loginPending) return;
  if (Date.now() < backToAppUntil) { boot(100, 'Готово'); return; }
  vkUnloaded = false;
  clearTimeout(vkUnloadTimer);
  setPageIssue('');
  loginPending = true;
  boot(90, 'Открываем вход ВК…');
  if (openHome) loadVk(LOGIN_URL);
  // При смене формы ВК или входе без QR показываем текущую страницу, не сбрасывая шаг входа.
  loginTimer = setTimeout(revealLogin, 9000);
}
function revealLogin() {
  if (!loginPending) return;
  clearTimeout(loginTimer);
  loginPending = false;
  loginMode = true;
  boot(100, 'Войдите в ВК');
  layout();
  showWin();
}

// ---------- Подписка VK Музыки: читаем id.vk.ru/account/#/subs в невидимом окне с тем же входом ----------
// Разбор текста страницы подписок: блок «VK Музыка» (или VK Combo) до раздела «Доступные подписки»
function parseSubscription(text) {
  const mine = String(text || '').split(/Доступные подписки/i)[0];
  const lines = mine.split('\n').map((l) => l.trim()).filter(Boolean);
  const i = lines.findIndex((l) => /^VK Музыка$|VK Combo|^Комбо/i.test(l));
  if (!lines.length) return { status: 'unknown' };
  if (i < 0) return { status: 'none' };
  const block = lines.slice(i + 1, i + 6).join(' | ');
  const date = (block.match(/\d{2}\.\d{2}\.\d{4}/) || [])[0] || '';
  const via = /Combo|Комбо/i.test(lines[i]) ? 'VK Combo' : 'VK Музыка';
  if (/Приостановлен|Заморож/i.test(block)) return { status: 'suspended', via, date };
  if (/Активн/i.test(block)) return { status: 'active', via, date, renew: /списани/i.test(block) };
  if (/Отключен|Закончил|Истек/i.test(block)) return { status: 'ended', via, date };
  return { status: 'unknown', via, date };
}
ipcMain.handle('subscription', async () => {
  if (!guard.active || !initialLoaded || loginMode || loginPending) return null;
  return sharedRead('subscription',async()=>parseSubscription(await readSubscriptionPage()));
});
async function readSubscriptionPage() {
  const w = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { partition: vkPartition(), backgroundThrottling: false } });
  try {
    w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    w.webContents.on('will-redirect',(e,url)=>{ if(!url.startsWith('https://id.vk.ru/account/')) e.preventDefault(); });
    await w.loadURL('https://id.vk.ru/account/#/subs');
    let text = '';
    for (let i = 0; i < 30 && guard.active; i++) {           // страница дорисовывается скриптами — ждём текст
      await new Promise((r) => setTimeout(r, 500));
      if (!guard.active || !w.webContents.getURL().startsWith("https://id.vk.ru/account/")) return "";
      text = await w.webContents.executeJavaScript('document.body ? document.body.innerText : ""');
      if (/подписк/i.test(text) && text.length > 200) { await new Promise((r) => setTimeout(r, 800)); text = await w.webContents.executeJavaScript('document.body.innerText'); break; }
    }
    return text;
  } catch (e) { return ''; }
  finally { if (!w.isDestroyed()) w.destroy(); }
}

ipcMain.on('open-subs', () => require('electron').shell.openExternal('https://id.vk.ru/account/#/subs'));
ipcMain.on('open-boosty', () => require('electron').shell.openExternal('https://boosty.to/s8pph1re'));

// ---------- Экран загрузки: прогресс по настоящим событиям ----------
let bootP = 0, bootDone = false;
function boot(p, text) {
  if (bootDone || !ui) return;
  bootP = Math.max(bootP, p);
  ui.webContents.send('boot', { p: bootP, text });
  if (bootP >= 100) bootDone = true;
}

function flushCookies() {
  try { vk.webContents.session.cookies.flushStore(); } catch {}
}
setInterval(()=>{if(remember && guard.active && !resting()) flushCookies();},30000);

ipcMain.on('cmd', (_e, { type, value }) => {
  if (/add|remove|Current/.test(type)) vlog('cmd', type, value?.id ?? value ?? '');
  sendCmd(type, value);
});
ipcMain.on('win', (_e, action) => {
  if (action === 'minimize') win.minimize();
  if (action === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
  if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
  if (action === 'close') win.hide();
  // сайт ВК вручную не показывается никогда — только экран входа
  if (action === 'back-to-app') { backToAppUntil = Date.now() + 120000; goMusic('button'); }
  // мини-режим: маленькая плашка поверх всех окон
  if (action === 'mini' || action === 'unmini') {
    const on = action === 'mini';
    if (on) {
      miniPrev = win.getBounds(); wasMax = win.isMaximized();
      if (wasMax) win.unmaximize();
      win.setMinimumSize(300, 88);
      win.setSize(360, 92);
      win.setResizable(false); win.setMaximizable(false); // мини-плеер — фиксированного размера
      const wa = require('electron').screen.getDisplayMatching(win.getBounds()).workArea;
      win.setPosition(wa.x + wa.width - 380, wa.y + wa.height - 112);
      win.setAlwaysOnTop(true, 'floating');
    } else {
      win.setAlwaysOnTop(false);
      win.setResizable(true); win.setMaximizable(true);
      win.setMinimumSize(340, 620);
      if (miniPrev) win.setBounds(miniPrev);
      if (wasMax) win.maximize();
    }
    ui.webContents.send('mini-mode', on);
  }
  if (action === 'pin') {
    win.setAlwaysOnTop(!win.isAlwaysOnTop());
    ui.webContents.send('pinned', win.isAlwaysOnTop());
  }
});
// Обложка в высоком качестве из открытого каталога iTunes (ВК отдаёт только 160×160)
const hiResFile = () => path.join(app.getPath('userData'), 'covers.json');
const hiResCache = new Map((() => { try { return Object.entries(JSON.parse(fs.readFileSync(hiResFile(), 'utf8'))); } catch { return []; } })());
let hiResSaveTimer = null;
function saveHiRes() {
  clearTimeout(hiResSaveTimer);
  hiResSaveTimer = setTimeout(() => {
    try { if (remember && !wiping) fs.writeFileSync(hiResFile(), JSON.stringify(Object.fromEntries([...hiResCache].slice(-2000)))); } catch {}
  }, 3000);
}
const norm = (x) => String(x || '').toLowerCase().replace(/\(.*?\)|\[.*?\]|feat\..*|prod\..*/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
ipcMain.handle('hires-art', async (_e, { title, artist }) => {
  const key = `${artist}|${title}`;
  if (hiResCache.has(key)) return hiResCache.get(key);
  let url = '';
  try {
    const firstArtist = String(artist || '').split(',')[0];
    const term = encodeURIComponent(`${firstArtist} ${norm(title)}`.trim());
    for (const country of ['ru', 'us']) {
      const r = await fetch(`https://itunes.apple.com/search?term=${term}&entity=song&limit=10&country=${country}`, { signal: AbortSignal.timeout(5000) });
      const j = await r.json();
      const t = norm(title), a = norm(firstArtist);
      const hit = (j.results || []).find((x) => {
        const xt = norm(x.trackName), xa = norm(x.artistName);
        return (xt === t || xt.startsWith(t) || t.startsWith(xt)) && (xa.includes(a) || a.includes(xa));
      });
      if (hit && hit.artworkUrl100) { url = hit.artworkUrl100.replace(/\d+x\d+bb/, '1000x1000bb'); break; }
    }
  } catch (e) { /* нет сети или ничего не нашли — останется обложка ВК */ }
  if (process.env.VKP_TEST) console.log('HIRES', key, '->', url || 'none');
  hiResCache.set(key, url);
  saveHiRes();
  return url;
});

ipcMain.handle('get-version', () => app.getVersion() + '-beta');
ipcMain.handle('get-state', () => lastState);

app.whenReady().then(async () => {
  const power = require('electron').powerMonitor;
  for (const event of ['suspend','resume']) power.on(event,()=>{ if (guard.active) guard.stop('sleep'); });
  if(fs.existsSync(marker)){
    try { await eraseProfile([session.fromPartition('persist:vk')]); }
    catch { dialog.showErrorBox('Пульс','Не удалось очистить прошлый сеанс. Подключение отменено.'); return app.quit(); }
  }
  const saved=readSettings().remember===true;
  limited=readSettings().limited!==false;
  const last = previousStop();
  const warning=last?.reason==='warning';
  if ((last?.reason === 'vk' || warning) && last.reviewed !== true) {
    const {response}=await dialog.showMessageBox({
      type:'warning', title:'Пульс', message:warning?'ВК сообщил о проблеме с аккаунтом в прошлом сеансе':'ВК отклонил запрос в прошлом сеансе',
      detail:warning?'Сначала восстановите доступ через официальный ВК. При продолжении Пульс удалит сохранённый вход ВК на этом устройстве. Статистика останется.':'Проверьте аккаунт в официальном приложении ВК перед повторным входом.',
      buttons:['Закрыть','Аккаунт проверен, продолжить'], defaultId:0, cancelId:0
    });
    if (response!==1) return app.quit();
    try {
      if (warning && saved) {
        const previous=session.fromPartition('persist:vk');
        await previous.clearStorageData();
        await previous.clearCache();
        await previous.clearAuthCache();
      }
      fs.writeFileSync(stopFile,JSON.stringify({...last,reviewed:true}));
    } catch {
      dialog.showErrorBox('Пульс','Не удалось завершить предыдущий сеанс. Подключение отменено.');
      return app.quit();
    }
  }
  remember=saved;
  if(remember && !safeStorage.isEncryptionAvailable()){
    dialog.showErrorBox('Пульс','Защищённое хранилище недоступно. Подключение отменено.');
    return app.quit();
  }
  guard.start(path.join(app.isPackaged ? process.resourcesPath : path.join(__dirname,'build'),'RouteWatch.exe'),()=>{
    createWindow();
    discord.enabled=discordEnabled(); if(DISCORD_ID && discord.enabled) discord.connect();
    if(remember && readSettings().remote) remoteEnable(true,false);
    if (app.isPackaged && UPDATE_REPO) {
      setTimeout(checkUpdate,1500);
      setInterval(checkUpdate,600000);
    }
    createTray();
    registerHotkeys();
  });
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('before-quit', () => { quitting = true; guard.close(); tgLeave(); if(vk && remember && !wiping) flushCookies(); });
