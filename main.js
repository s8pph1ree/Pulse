const {
  app, BrowserWindow, WebContentsView, ipcMain, globalShortcut,
  Tray, Menu, nativeImage, Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const { VkApi } = require('./vk-api');

const VK_HOME = 'https://vk.ru/audio';
// Страница входа по QR-коду (гостевую «Музыку» ВК с кнопками «Войти/Регистрация» не показываем)
const LOGIN_URL = 'https://vk.ru/';
const TITLE_H = 44;
const ICON = path.join(__dirname, 'assets', 'icon.png');

// Имя в системе и прежняя папка данных (там хранится вход в ВК — не теряем его)
app.setName('Пульс');
// для съёмки роликов: интерфейс в высоком разрешении (кадры ×N)
if (process.env.VKP_SCALE) app.commandLine.appendSwitch('force-device-scale-factor', process.env.VKP_SCALE);
app.setPath('userData', path.join(app.getPath('appData'), 'vk-player'));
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
app.commandLine.appendSwitch('js-flags', '--expose-gc' + (process.env.VKP_JS ? ' ' + process.env.VKP_JS : ''));
// замеры памяти: VKP_SW="name=value;name2" — дополнительные ключи Chromium на этот запуск
for (const kv of String(process.env.VKP_SW || '').split(';').filter(Boolean)) { const [k, v] = kv.split('='); v ? app.commandLine.appendSwitch(k, v) : app.commandLine.appendSwitch(k); }
// Отладка вёрстки страниц ВК: VKP_INSPECT=1 открывает порт для осмотра страниц (только на этот запуск)
if (process.env.VKP_INSPECT) app.commandLine.appendSwitch('remote-debugging-port', '9333');
// Скрытая страница ВК должна запускать звук по нашим командам без «живого» клика
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win, vk, ui, tray;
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
  vk.setBounds({ x: 0, y: TITLE_H, width: Math.max(400, w), height: Math.max(100, h - TITLE_H) });
  ui.setBounds({ x: 0, y: 0, width: w, height: shown ? TITLE_H : h });
  ui.webContents.send('vk-visible', { shown, loginMode });
  vk.webContents.send('vk-hidden', !shown);
}

const isVkSite = (u) => /^(m\.)?vk\.(com|ru)$/.test(u.hostname);
const isVkMusic = (u) => isVkSite(u) && /^\/(?:audio|audios\d+|music|artist)(?:\/|$)/.test(u.pathname);
const isVkLogin = (u) => !isVkSite(u) || /^\/(?:login|join|restore|authcheck|challenge)(?:[.\w/-]*$)/.test(u.pathname);
const loadVk = (url) => vkRequests.signal.aborted ? Promise.resolve() : vk.webContents.loadURL(url).catch(() => {});

function checkUrl(url) {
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
    vk.webContents.loadURL(process.env.VKP_BLANK || 'data:text/html,').catch(() => {});
  }, UNLOAD_MS);
}

// Параметры запросов музыки берём пассивно из веб-сессии пользователя при загрузке vk.ru/audio.
let vkApiSession = null;
let vkRequests = new AbortController();
let vkSignedIn = null;
function observeVkApi(details, url) {
  if (vkRequests.signal.aborted || details.webContentsId !== vk.webContents.id || url.protocol !== 'https:' ||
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
  if (vkRequests.signal.aborted) return;
  vkSignedIn = true;
  scheduleVkUnload();
  flushCookies();
  if (!initialLoaded) {
    initialLoaded = true;
    boot(80, 'Загрузка вашей музыки…');
    loadMyAudio(true).finally(() => boot(100, 'Готово'));
    // Профиль и подборки дня/чарт прогреваем в фоне сразу после старта — вкладки откроются мгновенно
    setTimeout(() => {
      if (!vkRequests.signal.aborted && vkSignedIn === true && !loginMode && !loginPending) {
        loadVkAccountData('profile');
        loadVkAccountData('discover');
      }
    }, 1200);
    setTimeout(() => boot(100, 'Готово'), 8000);
  }
}

// A refusal must never start another login, replay a write or close the player.
function refuseVk(scope, code) {
  if (scope !== vkRequests || scope.signal.aborted) return;
  scope.abort();
  clearTimeout(myRefreshTimer);
  clearTimeout(vkUnloadTimer);
  vkApiSession = null;
  vkSignedIn = false;
  ui?.webContents.send('vk-denied', code);
}
async function vkApiMain(method, params = {}) {
  const scope = vkRequests;
  const current = vkApiSession;
  scope.signal.throwIfAborted();
  if (!current) throw new Error('Нет действующей авторизации ВК');
  const pageOrigin = current.pageOrigin;
  const url = new URL('/method/' + method, current.origin);
  url.searchParams.set('v', current.version);
  if (current.client) url.searchParams.set('client_id', current.client);
  if (current.platform) url.searchParams.set('vk_platform', current.platform);
  const body = new URLSearchParams({ ...params, access_token: current.token });
  const r = await vk.webContents.session.fetch(url.href, {
    method: 'POST', body: body.toString(), credentials: 'include', signal: AbortSignal.any([scope.signal, AbortSignal.timeout(10000)]),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: pageOrigin, Referer: pageOrigin + '/' },
    redirect: 'error',
  });
  if ([401,403,429].includes(r.status)) refuseVk(scope, r.status);
  if (!r.ok) throw new Error('VK HTTP ' + r.status);
  const j = await r.json();
  scope.signal.throwIfAborted();
  if (!j.error && Object.hasOwn(j, 'response')) return j.response;
  if (!j.error) throw new Error('Неожиданный ответ API ВК');
  const code = Number(j.error.error_code);
  if ([5,6,9,14,17,29,1114,1116].includes(code)) refuseVk(scope, code);
  throw new Error(code + ': отказ ВК');
}

const vkApi = new VkApi({ callApi: vkApiMain, log: vlog });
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

let myLastAt = 0;
async function loadMyAudio(force = false) {
  if (vkRequests.signal.aborted || loginMode || loginPending) return;
  if (!force && vkApi.myTracks.length && Date.now() - myLastAt < 30000) {
    ui?.webContents.send('list', { view: 'my', tracks: vkApi.myTracks, api: true });
    return;
  }
  try {
    const scope = vkRequests;
    const res = await vkApi.getMyAudio();
    if (scope.signal.aborted) return;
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
    const tracks = await vkApi.search(q, 100);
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
    const res = await vkApi.getArtistHint(q);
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
    const scope = vkRequests;
    const status = await vkApi.addOrRemove(obj, remove);
    if (scope.signal.aborted) return;
    vlog('added-result', { id, status });
    ui?.webContents.send('added', { id, status });
    if (status === 'added' || status === 'removed') {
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
    case 'fullMy': case 'refreshMy': case 'myApi': loadMyAudio(true); break;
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
  ui = new WebContentsView({
    webPreferences: {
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
    if (/^https:\/\/(github\.com|vk\.(com|ru))\//.test(url)) require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });
  const uiPermissions = ['media', 'clipboard-sanitized-write', 'fullscreen'];
  if (process.env.VKP_T53) uiPermissions.push('display-capture');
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
      partition: process.env.VKP_PART || 'persist:vk',  // вход сохраняется между запусками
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
    loginMode = false; layout();
    loadVk(VK_HOME);
  });

  // Пассивно читаем параметры веб-сессии ВК (без блокировки запросов сайта или рекламы).
  vk.webContents.session.webRequest.onBeforeRequest((details, cb) => {
    try { const u = new URL(details.url); observeVkApi(details, u); } catch {}
    cb({});
  });

  // Обычный Chrome UA, без упоминания Electron
  const ua = vk.webContents.getUserAgent()
    .replace(/\sElectron\/\S+/, '')
    .replace(/\svk-player\/\S+/i, '');
  vk.webContents.setUserAgent(ua);

  // Реальные этапы запуска для экрана загрузки
  vk.webContents.on('did-start-loading', () => boot(20, 'Подключение к ВК…'));
  vk.webContents.on('dom-ready', () => boot(45, 'Загрузка сессии…'));
  vk.webContents.on('did-finish-load', () => boot(65, 'Проверка входа…'));
  // Защита: страница авторизации может открывать только ВК и сервисы входа
  const VK_HOSTS = /(^|\.)(vk\.(com|ru|me)|vkontakte\.ru|userapi\.com|mail\.ru|ok\.ru|gosuslugi\.ru)$/;
  vk.webContents.on('will-navigate', (e, url) => {
    let u; try { u = new URL(url); } catch { return e.preventDefault(); }
    if (u.protocol !== 'https:' || !VK_HOSTS.test(u.hostname)) { console.log('navigation blocked:', url.slice(0, 100)); e.preventDefault(); }
  });
  vk.webContents.session.setPermissionRequestHandler((_wc, perm, cb) => cb(['fullscreen', 'clipboard-sanitized-write', 'media'].includes(perm)));
  // Никаких всплывающих окон — разрешаем только вход через VK ID
  vk.webContents.setWindowOpenHandler(({ url }) => {
    let host = '';
    try { host = new URL(url).hostname; } catch {}
    if (/(^|\.)(id|oauth|login)\.vk\.(com|ru)$/.test(host)) {
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, width: 480, height: 640, parent: win, modal: false } };
    }
    console.log('popup blocked:', url.slice(0, 100));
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
  // Не повторять переходы страниц входа. Для стартовой страницы допускаем один повтор при сбое сети.
  let retriedHome = false;
  vk.webContents.on('did-fail-load', (_e, code, desc, url, isMain) => {
    if (vkRequests.signal.aborted || !isMain || code === -3) return; // -3 = загрузка отменена, это нормально
    if (url !== VK_HOME || loginMode || loginPending || retriedHome || ![-105,-106,-118,-21].includes(code)) {
      boot(100, 'Нет связи с ВК');
      return;
    }
    retriedHome = true;
    const scope = vkRequests;
    setTimeout(() => {
      if (!scope.signal.aborted && !vkApiSession && !loginMode && !loginPending && !quitting &&
          (vk.webContents.getURL() === url || !vk.webContents.getURL())) loadVk(VK_HOME);
    }, 3000);
  });
  for (const u of ['https://vk.ru', 'https://id.vk.ru', 'https://api.vk.ru']) {
    try { vk.webContents.session.preconnect({ url: u, numSockets: 3 }); } catch {}
  }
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
app.whenReady().then(() => { discord.enabled = discordEnabled(); if (DISCORD_ID && discord.enabled) discord.connect(); });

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
function vlog(...a) {
  try {
    const f = path.join(app.getPath('userData'), 'volna.log');
    try { if (fs.statSync(f).size > 500000) fs.renameSync(f, f + '.old'); } catch {}
    fs.appendFileSync(f, new Date().toISOString().slice(11, 19) + ' ' + a.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' ') + String.fromCharCode(10));
  } catch {}
}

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
  while (genreQ.length) {
    const a = genreQ.shift(), k = a.toLowerCase();
    if (k in genres()) continue;
    try {
      const r = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(a)}&entity=musicArtist&limit=5&country=ru&lang=ru_ru`, { signal: AbortSignal.timeout(8000) });
      if (r.status === 403 || r.status === 429) { genreQ.unshift(a); await new Promise((z) => setTimeout(z, 60000)); continue; }
      const j = await r.json();
      const hit = (j.results || []).find((x) => String(x.artistName).toLowerCase() === k);
      genres()[k] = hit ? niceGenre(hit.primaryGenreName) : '';
      fs.writeFileSync(genreFile(), JSON.stringify(genres()));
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
    if (!newKey && st.remoteKey) remote.key = st.remoteKey;
    if (newKey) remote.stop();
    await remote.start(newKey);
    patchSettings({ remote: !!remote.server, remoteKey: remote.key });
  } else { remote.stop(); patchSettings({ remote: false }); }
  return remoteInfo();
}
ipcMain.handle('remote-get', () => remoteInfo());
ipcMain.handle('remote-set', (_e, o) => remoteEnable(!!(o && o.enabled), !!(o && o.newKey)));
ipcMain.on('remote-extra', (_e, x) => { if (x && typeof x === 'object') remote.extra = x; });
app.whenReady().then(() => { if (readSettings().remote) remoteEnable(true, false); });

// ---------- Резервная копия данных интерфейса ----------
const storeFile = () => path.join(app.getPath('userData'), 'store.json');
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
  if (!o || !Object.keys(o).length) return;
  try {
    const prev = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
    if (prev && prev.stats) o = { ...o, stats: o.stats ? JSON.stringify(mergeStats(JSON.parse(prev.stats), JSON.parse(o.stats))) : prev.stats };
  } catch {}
  try { const tmp = storeFile() + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(o)); fs.renameSync(tmp, storeFile()); } catch (e) { vlog('store save failed', e.message); }
}
ipcMain.on('store-get', (e) => { try { e.returnValue = JSON.parse(fs.readFileSync(storeFile(), 'utf8')); } catch { e.returnValue = null; } });
ipcMain.on('store-save', (_e, o) => writeStore(o));
ipcMain.on('store-save-sync', (e, o) => { writeStore(o); e.returnValue = true; });

// Выход из аккаунта ВК: стираем вход (cookies, хранилище страницы), останавливаем звук и открываем экран входа
ipcMain.handle('logout', async () => {
  vkRequests.abort();
  clearTimeout(myRefreshTimer);
  vkApiSession = null;
  ui?.webContents.send('native-cmd', { type: 'stop' });
  const ses = vk.webContents.session;
  try { await ses.clearStorageData(); await ses.clearCache(); } catch (e) { console.log('logout', e.message); }
  try {
    const st = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    delete st.myUrl;
    fs.writeFileSync(settingsFile(), JSON.stringify(st, null, 2));
  } catch {}
  vkRequests = new AbortController();
  vkApiSession = null; vkSignedIn = false; initialLoaded = false;
  vkApi.reset();
  vkAccountLoads.clear();
  vkUnloaded = false; clearTimeout(vkUnloadTimer);
  backToAppUntil = 0;
  closeLogin();
  requestLogin(true);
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
  if (!UPDATE_REPO || !app.isPackaged) return null;
  const base = new URL('https://github.com/' + UPDATE_REPO + '/releases/');
  let info;
  try {
    const r = await updateFetch('https://api.github.com/repos/' + UPDATE_REPO + '/releases/latest');
    if (r.ok) {
      const j = await r.json();
      if (j.draft || j.prerelease || !/^v\d+\.\d+\.\d+$/.test(j.tag_name) || !newer(j.tag_name, app.getVersion())) return null;
      const name = 'Pulse-Setup-' + j.tag_name.slice(1) + '.exe';
      const asset = (j.assets || []).find((a) => a.name === name);
      const sha256 = /^sha256:([a-f0-9]{64})$/i.exec(asset?.digest)?.[1].toLowerCase();
      if (sha256 && asset.browser_download_url === base.href + 'download/' + j.tag_name + '/' + name) {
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
  try {
    const r = await updateFetch(info.url, { signal: AbortSignal.timeout(120000) });
    if (!r.ok) return false;
    const buf = Buffer.from(await r.arrayBuffer());
    const sha = require('crypto').createHash('sha256').update(buf).digest('hex');
    if (sha !== info.sha256 || (info.size && buf.length !== info.size)) { vlog('update rejected: checksum mismatch'); return false; }
    const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'Pulse-update-'));
    const file = path.join(dir,'Pulse-Setup-' + info.version + '.exe');
    fs.writeFileSync(file, buf, {flag:'wx'});
    await new Promise((resolve, reject) => {
      const installer = require('child_process').spawn(file, [], { detached: true, stdio: 'ignore' });
      installer.once('error', reject);
      installer.once('spawn', () => { installer.unref(); resolve(); });
    });
    quitting = true; setTimeout(() => app.quit(), 500);
    return true;
  } catch { return false; }
});
// Обновления: проверяем сразу, как интерфейс открылся, и дальше каждые 10 минут — плашка появится без перезапуска
app.whenReady().then(() => {
  const hook = () => { if (!ui) return setTimeout(hook, 300); ui.webContents.on('did-finish-load', () => { if (updateInfo) ui.webContents.send('update', updateInfo); else checkUpdate(); }); };
  hook();
  setTimeout(checkUpdate, 1500); // на случай, если интерфейс загрузился раньше подписки
  setInterval(checkUpdate, 10 * 60000);
});

ipcMain.on('login-ready', (e) => {
  if (fromVkPage(e) && loginPending) revealLogin();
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
const fromVkPage = (e) => e.sender === vk?.webContents && e.senderFrame === vk.webContents.mainFrame;
function closeLogin() {
  clearTimeout(loginTimer);
  loginPending = false;
  loginMode = false;
}
function goMusic(why) {
  vlog('back to music:', why);
  vkUnloaded = false;
  clearTimeout(vkUnloadTimer);
  closeLogin();
  loadVk(VK_HOME);
  layout();
}
ipcMain.on('vk-auth', async (e, logged) => {
  if (!fromVkPage(e) || vkRequests.signal.aborted) return;
  const url = vk.webContents.getURL();
  let u; try { u = new URL(url); } catch { return; }
  if (u.protocol !== 'https:') return;
  if (logged === true) {
    if (!isVkSite(u) || isVkLogin(u)) return;
    vkSignedIn = true;
    if (!isVkMusic(u)) return goMusic('site confirmed login');
    closeLogin();
    layout();
    flushCookies();
    if (vkApiSession) onSessionReady();
    else {
      boot(80, 'Подготовка сессии…');
      setTimeout(() => { if (!initialLoaded && !loginMode && !loginPending) boot(100, 'Готово'); }, 8000);
    }
  } else if (logged === false) {
    vkSignedIn = false;
    vkApiSession = null;
    initialLoaded = false;
    vkApi.reset();
    for (const type of ['friends', 'discover']) if (vkAccountLoads.has(type)) ui?.webContents.send(type, null);
    vkAccountLoads.clear();
    requestLogin(!isVkLogin(u) && u.pathname !== '/');
  } else {
    const hasSession = await hasVkSession();
    if (vk.webContents.getURL() !== url || loginPending || loginMode) return;
    if (hasSession && isVkMusic(u)) {
      if (vkApiSession) onSessionReady();
      else boot(100, 'Готово');
    } else if (isVkMusic(u)) requestLogin();
    else if (isVkLogin(u) || u.pathname === '/') requestLogin(false);
    else goMusic('VK redirected from music');
  }
});

function requestLogin(openHome = true) {
  if (vkRequests.signal.aborted || loginMode || loginPending) return;
  if (Date.now() < backToAppUntil) { boot(100, 'Готово'); return; }
  vkUnloaded = false;
  clearTimeout(vkUnloadTimer);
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
ipcMain.handle('subscription', async () => vkRequests.signal.aborted ? null : parseSubscription(await readSubscriptionPage()));
ipcMain.on('open-subs', () => require('electron').shell.openExternal('https://id.vk.ru/account/#/subs'));
ipcMain.on('open-boosty', () => require('electron').shell.openExternal('https://boosty.to/s8pph1re'));

async function readSubscriptionPage() {
  const w = new BrowserWindow({ show: false, width: 1000, height: 800, webPreferences: { partition: process.env.VKP_PART || 'persist:vk', backgroundThrottling: false } });
  try {
    w.webContents.setUserAgent(vk.webContents.getUserAgent());
    await w.loadURL('https://id.vk.ru/account/#/subs');
    let text = '';
    for (let i = 0; i < 30; i++) {           // страница дорисовывается скриптами — ждём текст
      await new Promise((r) => setTimeout(r, 500));
      text = await w.webContents.executeJavaScript('document.body ? document.body.innerText : ""');
      if (/подписк/i.test(text) && text.length > 200) { await new Promise((r) => setTimeout(r, 800)); text = await w.webContents.executeJavaScript('document.body.innerText'); break; }
    }
    return text;
  } catch (e) { console.log('subs error', e.message); return ''; }
  finally { if (!w.isDestroyed()) w.destroy(); }
}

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
setInterval(flushCookies, 30000);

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
    try { fs.writeFileSync(hiResFile(), JSON.stringify(Object.fromEntries([...hiResCache].slice(-2000)))); } catch {}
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

ipcMain.handle('get-version', () => app.getVersion());
ipcMain.handle('get-state', () => lastState);

// Самопроверка: VKP_TEST=1 npm start — открывает вкладки и сохраняет скриншоты в test-shots/
async function selfTest() {
  const fs = require('fs');
  const dir = path.join(__dirname, 'test-shots');
  fs.mkdirSync(dir, { recursive: true });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const shot = async (name) => {
    const img = await ui.webContents.capturePage();
    fs.writeFileSync(path.join(dir, name + '.png'), img.toPNG());
  };
  const js = (code) => ui.webContents.executeJavaScript(code);
  await wait(9000);
  await shot('1-player');
  const t0 = Date.now();
  await js(`document.querySelector('[data-tab=my]').click()`);
  for (let i = 0; i < 20; i++) {
    await wait(500);
    const n = await js(`document.querySelectorAll('.row').length`);
    console.log('TEST my t=' + (Date.now() - t0) + 'ms rows=' + n + ' url=' + vk.webContents.getURL());
    if (n > 20) break;
  }
  for (let i = 0; i < 20; i++) { await wait(1000); }
  console.log('TEST full my:', await js(`document.querySelectorAll('.row').length`));
  console.log('TEST rows(my):', await js(`document.querySelectorAll('.row').length`));
  await shot('2-my');
  await js(`document.querySelector('.row') && document.querySelector('.row').click()`);
  await wait(4000);
  console.log('TEST state:', JSON.stringify(lastState));
  fs.writeFileSync(path.join(dir, '3b-vkpage.png'), (await vk.webContents.capturePage()).toPNG());
  fs.writeFileSync(path.join(dir, 'row0.html'), await vk.webContents.executeJavaScript(
    `(() => { const r = document.querySelector('[data-testid="MusicTrackRow"]'); return r ? r.outerHTML : 'none'; })()`));
  await shot('3-playing');
  const brief = () => `${lastState.title} paused=${lastState.paused} vol=${lastState.volume}`;
  await wait(2500); console.log('TEST steady:', brief());
  sendCmd('next'); await wait(3500); console.log('TEST after next:', brief());
  await js(`document.querySelector('[data-tab=player]').click()`); await wait(500);
  await shot('3c-next');
  console.log('TEST art:', await js(`document.getElementById('art').naturalWidth + ' ' + document.getElementById('art').src.slice(0,60)`));
  console.log('TEST ui icon:', await js(`(document.getElementById('icPlay').hasAttribute('hidden') ? 'pause-shown' : 'play-shown') + ' uiPaused=' + state.paused`));
  sendCmd('toggle'); await wait(2500); console.log('TEST after pause:', brief(),
    await js(`document.getElementById('icPlay').hasAttribute('hidden') ? 'pause-shown' : 'play-shown'`));
  sendCmd('toggle'); await wait(2500); console.log('TEST after play:', brief());
  await js(`document.querySelector('[data-tab=my]').click()`); await wait(2500);
  for (const idx of [45, 30, 2]) {
    const want = await js(`(document.querySelectorAll('.row-title')[${idx}]||{}).textContent||''`);
    await js(`window.__titles=[];window.__ti=setInterval(()=>{const t=document.getElementById('miniTitle').textContent;if(window.__titles[window.__titles.length-1]!==t)window.__titles.push(t)},30);document.querySelectorAll('.row')[${idx}] && document.querySelectorAll('.row')[${idx}].click()`);
    const t1 = Date.now(); let ok = false;
    while (Date.now() - t1 < 8000) { await wait(200); if (lastState.title.replace(/[^\p{L}\p{N}]/gu,'').toLowerCase().startsWith(want.replace(/[^\p{L}\p{N}]/gu,'').toLowerCase().slice(0,15)) && !lastState.paused && lastState.position > 0) { ok = true; break; } }
    await wait(1500);
    console.log('TEST titles seq', idx, await js(`clearInterval(window.__ti);JSON.stringify(window.__titles)`));
    console.log('TEST far row', idx, JSON.stringify(want), ok ? 'played in ' + (Date.now() - t1) + 'ms' : 'FAILED now=' + lastState.title);
  }
  await js(`document.querySelector('[data-tab=search]').click();
    const i=document.getElementById('searchInput'); i.value='Тима Белорусских'; i.dispatchEvent(new Event('input'))`);
  await wait(6000);
  console.log('TEST rows(search):', await js(`document.querySelectorAll('.row').length`),
    await js(`[...document.querySelectorAll('.row-title')].slice(0,3).map(e=>e.textContent).join(' | ')`));
  await shot('4-search');
  sendCmd('toggle');
  await js(`document.querySelector('[data-tab=player]').click()`);
  await wait(1500);
  await shot('5-paused');
  console.log('TEST done');
}

// Отладка: VKP_DUMP=<url> — открыть страницу, сохранить HTML в vk-dump-page.html и выйти
async function dumpUrl(url) {
  await new Promise((r) => setTimeout(r, 1500));
  vk.webContents.loadURL(url);
  await new Promise((r) => setTimeout(r, 7000));
  // докручиваем вниз, чтобы увидеть все блоки страницы
  for (let i = 0; i < 6; i++) {
    await vk.webContents.executeJavaScript('window.scrollTo(0, document.body.scrollHeight)');
    await new Promise((r) => setTimeout(r, 1200));
  }
  if (process.env.VKP_HOVER) {
    await vk.webContents.executeJavaScript('window.scrollTo(0,0)');
    await new Promise((r) => setTimeout(r, 800));
    const r = await vk.webContents.executeJavaScript(`(() => { const b = document.querySelectorAll('[data-testid="MusicTrackRow"]')[2].getBoundingClientRect(); return { x: b.left + b.width * 0.7, y: b.top + b.height / 2 }; })()`);
    vk.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(r.x), y: Math.round(r.y) });
    await new Promise((res) => setTimeout(res, 800));
    vk.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(r.x), y: Math.round(r.y), button: 'right', clickCount: 1 });
    vk.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(r.x), y: Math.round(r.y), button: 'right', clickCount: 1 });
    await new Promise((res) => setTimeout(res, 1200));
    console.log('HOVER menu:', await vk.webContents.executeJavaScript(`[...document.querySelectorAll('[role=menuitem], [role=menu] *, .vkuiActionSheetItem, [class*=ActionSheet] *, [class*=Popover] *, [class*=Dropdown] *')].filter(e=>e.childElementCount===0 && e.textContent.trim()).map(e=>e.textContent.trim()).slice(0,30).join(' | ')`));
    console.log('HOVER add-texts:', await vk.webContents.executeJavaScript(`[...document.querySelectorAll('*')].filter(e=>e.childElementCount===0 && /Добавить|В мою музыку|Удалить из/.test(e.textContent)).map(e=>e.tagName+':'+e.textContent.trim().slice(0,40)+':'+(e.closest('[data-testid]')||{}).dataset?.testid).slice(0,15).join(' | ')`));
    const row = await vk.webContents.executeJavaScript(`document.querySelectorAll('[data-testid="MusicTrackRow"]')[2].closest('[data-audio-id]').outerHTML`);
    require('fs').writeFileSync(path.join(__dirname, 'vk-row-hover.html'), row);
  }
  const html = await vk.webContents.executeJavaScript('document.documentElement.outerHTML');
  require('fs').writeFileSync(path.join(__dirname, 'vk-dump-page.html'), html);
  console.log('DUMPED', vk.webContents.getURL());
  quitting = true; app.quit();
}

app.whenReady().then(() => {
  createWindow();
  createTray();
  registerHotkeys();
  if (process.env.VKP_DUMP) dumpUrl(process.env.VKP_DUMP);
  if (process.env.VKP_T2) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const vj = (c) => vk.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    console.log('T2 splash gone:', await js(`!document.getElementById('splash')`));
    await js(`document.querySelector('[data-tab=my]').click()`);
    await w(3000);
    for (let i = 0; i < 15; i++) { await w(1000); }
    const ours = await js(`[...document.querySelectorAll('.row-title')].map(e=>e.textContent)`);
    console.log('T2 my count', ours.length, 'sorted-new first:', ours.slice(0, 3).join(' | '), 'first:', ours.slice(0, 4).join(' | '), ' last:', ours.slice(-3).join(' | '));
    // порядок ВК: прокрутка наверх и чтение первых строк
    await vj(`window.scrollTo(0,0)`); await w(800);
    console.log('T2 vk top:', await vj(`[...document.querySelectorAll('[data-testid=MusicTrackRow_Title]')].slice(0,4).map(e=>e.textContent.trim()).join(' | ')`));
    await vj(`window.scrollTo(0,document.body.scrollHeight)`); await w(1500);
    console.log('T2 vk bottom:', await vj(`[...document.querySelectorAll('[data-testid=MusicTrackRow_Title]')].slice(-3).map(e=>e.textContent.trim()).join(' | ')`));
    for (let i = 0; i < 15; i++) await w(1000);
    console.log('T2 my count after 30s:', await js(`document.querySelectorAll('.row').length`));
    // режим перемешивания: «Перемешать» → потом «следующий» должен давать случайные треки
    await js(`document.getElementById('shufBtn').click()`);
    await w(5000);
    console.log('T2 shuffle ->', lastState.title, 'paused=', lastState.paused, 'btn on:', await js(`document.getElementById('shufBtn2').classList.contains('on')`));
    // мгновенность: через сколько меняется название в ИНТЕРФЕЙСЕ после «следующий» (по «Моей музыке»)
    await js(`document.getElementById('shufBtn2').click()`); await w(300); // выключаем перемешивание
    await js(`document.querySelectorAll('.row')[4].click()`); await w(4000);
    for (let k = 0; k < 3; k++) {
      const was = await js(`document.getElementById('miniTitle').textContent`);
      const t0 = Date.now(); sendCmd('next'); let t = 0;
      while (Date.now() - t0 < 5000) { await w(10); if ((await js(`document.getElementById('miniTitle').textContent`)) !== was) { t = Date.now() - t0; break; } }
      console.log('T2 ui-next', k, t ? t + 'ms' : 'no change', '->', await js(`document.getElementById('miniTitle').textContent`));
      await w(2500);
    }
    await js(`document.getElementById('shufBtn').click()`); await w(4000);
    const seq = [lastState.title];
    for (let i = 0; i < 3; i++) { sendCmd('next'); await w(4500); seq.push(lastState.title); }
    console.log('T2 shuffle seq:', seq.join(' -> '));
    await js(`document.getElementById('shufBtn2').click()`); await w(300);
    console.log('T2 shuffle off, btn on:', await js(`document.getElementById('shufBtn2').classList.contains('on')`));
    // следующий: время до смены и до звука
    for (let k = 0; k < 3; k++) {
      const t0 = Date.now(), was = lastState.title; let tChange = 0, tSound = 0;
      sendCmd('next');
      while (Date.now() - t0 < 10000) {
        await w(100);
        if (!tChange && lastState.title !== was) tChange = Date.now() - t0;
        if (tChange && !lastState.paused && lastState.position > 0.3) { tSound = Date.now() - t0; break; }
      }
      console.log('T2 next', k, 'title in', tChange, 'ms, sound in', tSound, 'ms ->', lastState.title, 'dur', Math.round(lastState.duration));
      await w(1500);
    }
    // пауза держится
    await js(`document.getElementById('playBtn').click()`);
    await w(5000);
    console.log('T2 after pause 5s: paused=', lastState.paused, 'pos', lastState.position.toFixed(1));
    await w(3000);
    console.log('T2 after pause 8s: paused=', lastState.paused, 'pos', lastState.position.toFixed(1));
    await js(`document.getElementById('setBtn').click()`); await w(600);
    console.log('T2 version text:', await js(`document.getElementById('appVersion').textContent`));
    const fs2 = require('fs'); const d2 = path.join(__dirname, 'test-shots'); fs2.mkdirSync(d2, { recursive: true });
    await js(`document.getElementById('setDone').click(); document.querySelector('[data-tab=player]').click()`); await w(900);
    fs2.writeFileSync(path.join(d2, 't2-player.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`document.querySelector('[data-tab=my]').click()`); await w(1500);
    fs2.writeFileSync(path.join(d2, 't2-my.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`document.querySelector('[data-tab=player]').click()`);
    // ресурсы во время игры: 10 секунд на экране плеера
    await js(`document.getElementById('playBtn').click()`); await w(10000);
    app.getAppMetrics(); await w(5000);
    const m = app.getAppMetrics();
    console.log('T2 per-process:', m.map((x) => `${x.type}${x.serviceName ? '/' + x.serviceName : ''} ${x.cpu.percentCPUUsage.toFixed(1)}% ${(x.memory.workingSetSize / 1024).toFixed(0)}MB`).join(' ; '));
    const cpu = m.reduce((a, x) => a + x.cpu.percentCPUUsage, 0);
    const mem = m.reduce((a, x) => a + x.memory.workingSetSize, 0) / 1024;
    console.log('T2 resources: CPU', cpu.toFixed(1) + '%', 'RAM', mem.toFixed(0) + ' MB', 'procs', m.length, 'playing', !lastState.paused);
    fs2.writeFileSync(path.join(d2, 't2-player2.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T3) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); require('fs').mkdirSync(d, { recursive: true });
    const shot = async (n) => require('fs').writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`document.querySelector('[data-tab=my]').click()`); await w(2500);
    await js(`document.getElementById('sortBtn').click()`); await w(500);
    await shot('t3-sortmenu');
    await js(`document.body.click()`); await w(400);
    await shot('t3-my');
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Кино Группа крови'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    console.log('T3 search first:', await js(`[...document.querySelectorAll('.row-title')].slice(0,3).map(e=>e.textContent).join(' | ')`), 'add buttons:', await js(`document.querySelectorAll('.add-btn').length`));
    await shot('t3-search');
    await js(`document.querySelector('.add-btn').click()`);
    const t0 = Date.now(); let st = '';
    while (Date.now() - t0 < 8000) { await w(250); st = await js(`(document.querySelector('.add-btn')||{}).className||''`); if (/done/.test(st) || !/busy/.test(st)) break; }
    console.log('T3 add result:', st, 'toast:', await js(`(document.getElementById('toast')||{}).textContent||''`), 'in', Date.now() - t0, 'ms');
    await shot('t3-added');
    await js(`document.querySelector('[data-tab=my]').click()`); await w(1500);
    await js(`document.getElementById('mixCard').click()`); await w(7000);
    console.log('T3 mix ->', lastState.title, '/', lastState.artist, 'paused=', lastState.paused);
    console.log('T3 mini prev exists:', await js(`!!document.getElementById('miniPrev') && !document.getElementById('mini').hidden`));
    await shot('t3-mini');
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T4) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); require('fs').mkdirSync(d, { recursive: true });
    const shot = async (n) => require('fs').writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    await shot('t4-start');
    await js(`document.querySelector('[data-tab=my]').click()`); await w(2000);
    await shot('t4-my-off');
    await js(`document.getElementById('mixCard').click()`); await w(7000);
    console.log('T4 mix ->', lastState.title, 'src', lastState.source, 'owned', lastState.owned, 'paused', lastState.paused);
    await shot('t4-my-mix');
    await js(`document.getElementById('mixCard').click()`); await w(2500);
    console.log('T4 card pause -> paused', lastState.paused, 'icon pause hidden', await js(`document.getElementById('mixIcPause').hasAttribute('hidden')`));
    await shot('t4-my-paused');
    await js(`document.getElementById('mixCard').click()`); await w(2500);
    console.log('T4 card resume -> paused', lastState.paused, 'src', lastState.source);
    for (let k = 0; k < 4; k++) {
      const was = lastState.title, t0 = Date.now(); let t = 0;
      sendCmd('next');
      while (Date.now() - t0 < 8000) { await w(150); if (lastState.title !== was && !lastState.paused) { t = Date.now() - t0; break; } }
      console.log('T4 next', k, t ? 'ok ' + t + 'ms' : 'STUCK', '->', lastState.title, 'src', lastState.source);
      await w(1200);
    }
    await js(`document.querySelector('[data-tab=player]').click()`); await w(1000);
    await shot('t4-player');
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T5) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const st = () => `${lastState.title} | src=${lastState.source} paused=${lastState.paused}`;
    for (const mode of ['my', 'search']) {
      await js(`document.querySelector('[data-tab=my]').click()`); await w(2000);
      if (lastState.source !== 'mix') { await js(`document.getElementById('mixCard').click()`); await w(6000); }
      console.log('T5', mode, 'mix playing:', st());
      if (mode === 'my') {
        const want = await js(`document.querySelectorAll('.row-title')[3].textContent`);
        await js(`document.querySelectorAll('.row')[3].click()`); await w(5000);
        console.log('T5 my picked', JSON.stringify(want), '->', st(), 'card active:', await js(`document.getElementById('mixCard').classList.contains('active')`));
      } else {
        await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Кино Звезда по имени Солнце'; i.dispatchEvent(new Event('input'))`);
        await w(6000);
        const want = await js(`document.querySelectorAll('.row-title')[0].textContent`);
        await js(`document.querySelectorAll('.row')[0].click()`); await w(5000);
        console.log('T5 search picked', JSON.stringify(want), '->', st());
      }
      sendCmd('next'); await w(4000);
      console.log('T5', mode, 'after next ->', st());
    }
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T6) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    let last = null;
ipcMain.on('vk-added', (_e, r) => { last = r; console.log('T6 vk-added', JSON.stringify(r)); });
    const waitRes = async () => { last = null; for (let i = 0; i < 60 && !last; i++) await w(150); return last; };
    // 1) «+» в поиске: добавить, потом убрать обратно
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    const id = await js(`tracks[0] && tracks[0].id`), title = await js(`tracks[0] && tracks[0].title`);
    console.log('T6 search track', title, id);
    await js(`document.querySelector('.add-btn').click()`);
    const r1 = await waitRes();
    console.log('T6 search add ->', r1 && r1.status);
    if (r1 && r1.status === 'added') { await w(1500); sendCmd('removeTest', id); const r2 = await waitRes(); console.log('T6 search cleanup remove ->', r2 && r2.status); }
    // 2) «+» на плеере (текущий трек из VK Микса)
    await js(`document.querySelector('[data-tab=my]').click()`); await w(1500);
    await js(`document.getElementById('mixCard').click()`); await w(7000);
    console.log('T6 mix track', lastState.title, 'owned', lastState.owned);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(500);
    await js(`document.getElementById('addBtn2').click()`);
    const r3 = await waitRes();
    await w(800);
    console.log('T6 player add ->', r3 && r3.status, 'owned now', lastState.owned);
    if (r3 && r3.status === 'added') { await w(1500); sendCmd('removeCurrentTest'); const r4 = await waitRes(); await w(800); console.log('T6 player cleanup remove ->', r4 && r4.status, 'owned now', lastState.owned); }
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T7) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const vj = (c) => vk.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=my]').click()`); await w(4000);
    const before = await js(`document.querySelectorAll('.row').length`);
    const want = await js(`document.querySelectorAll('.row-title')[2].textContent`);
    await js(`document.querySelectorAll('.row')[2].click()`); await w(6000);
    const after = await js(`document.querySelectorAll('.row').length`);
    const has = await js(`[...document.querySelectorAll('.row-title')].some(e => e.textContent === ${JSON.stringify(want)})`);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(1000);
    await js(`document.querySelector('[data-tab=my]').click()`); await w(6000);
    const re = await js(`[...document.querySelectorAll('.row-title')].some(e => e.textContent === ${JSON.stringify(want)})`);
    const playingMark = await js(`!!document.querySelector('.row.playing')`);
    console.log('T7 after reopening My Music: still in list', re, 'rows', await js(`document.querySelectorAll('.row').length`), 'highlighted as playing', playingMark);
    console.log('T7 rows before', before, 'after', after, 'played', JSON.stringify(want), 'still in list:', has, 'now', lastState.title);
    const html = await vj(`(() => { const a = document.querySelector('[data-testid="MusicTrackRow_isActive"]'); const r = a && (a.closest('[data-audio-id]') || a.closest('[data-testid="MusicTrackRow"]')); return r ? r.outerHTML : 'no active row'; })()`);
    require('fs').writeFileSync(path.join(__dirname, 'vk-active-row.html'), html);
    console.log('T7 active row testids:', (html.match(/data-testid="[^"]*"/g) || []).filter((v, i, a) => a.indexOf(v) === i).join(' '));
    console.log('T7 active row has audio-id:', /data-audio-id/.test(html), 'title link:', /MusicTrackRow_Title"[^>]*href/.test(html) || /href="[^"]*"[^>]*data-testid="MusicTrackRow_Title"/.test(html));
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_MEM) (async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    ui.webContents.once('did-finish-load', async () => console.log('MEM volume slider at UI load:', await js(`document.getElementById('vol').value`)));
    // время до конца заставки и до готового списка
    while (Date.now() - t0 < 30000 && !(await js(`!document.getElementById('splash') || document.getElementById('splash').classList.contains('done')`))) await w(100);
    console.log('MEM splash done in', Date.now() - t0, 'ms');
    console.log('MEM volume slider after splash:', await js(`document.getElementById('vol').value`), 'vk volume', lastState.volume);
    await w(1500);
    await js(`document.querySelector('[data-tab=my]').click()`);
    const t1 = Date.now();
    while ((await js(`document.querySelectorAll('.row').length`)) < 20 && Date.now() - t1 < 20000) await w(100);
    console.log('MEM my list shown in', Date.now() - t1, 'ms');
    await js(`document.querySelectorAll('.row')[1].click()`);
    await w(20000);
    app.getAppMetrics(); await w(4000);
    const m = app.getAppMetrics();
    console.log('MEM per-process:', m.map((x) => `${x.type}${x.serviceName ? '/' + x.serviceName.split('.')[0] : ''} ${(x.memory.workingSetSize / 1024).toFixed(0)}MB ${x.cpu.percentCPUUsage.toFixed(1)}%`).join(' ; '));
    const vkMem = () => app.getAppMetrics().find((x) => x.pid === vk.webContents.getOSProcessId());
    console.log('MEM vk before cleanup', (vkMem().memory.workingSetSize / 1024).toFixed(0), 'MB');
    await vk.webContents.executeJavaScript('try { window.gc && window.gc(); } catch (e) {}');
    vk.webContents.session.clearCache();
    await w(3000);
    console.log('MEM vk after cleanup', (vkMem().memory.workingSetSize / 1024).toFixed(0), 'MB');
    console.log('MEM end: vk volume', lastState.volume, 'saved', await js(`localStorage.getItem('volume')`), 'slider', await js(`document.getElementById('vol').value`));
    console.log('MEM total RAM', (m.reduce((a, x) => a + x.memory.workingSetSize, 0) / 1024).toFixed(0), 'MB, CPU', m.reduce((a, x) => a + x.cpu.percentCPUUsage, 0).toFixed(1) + '%', 'procs', m.length, 'playing', !lastState.paused);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T8) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    console.log('T8 restored:', lastState.title, 'paused', lastState.paused, 'hasMedia', lastState.hasMedia);
    await js(`document.querySelector('[data-tab=my]').click()`); await w(2500);
    const idx = await js(`[...document.querySelectorAll('.row')].findIndex(r => r.classList.contains('playing'))`);
    console.log('T8 highlighted row index', idx);
    if (idx >= 0) await js(`document.querySelectorAll('.row')[${idx}].click()`);
    else await js(`document.getElementById('miniPlay').click()`);
    await w(4000);
    console.log('T8 after click: playing', !lastState.paused, 'pos', (lastState.position || 0).toFixed(1), lastState.title);
    quitting = true; app.quit();
  }, 8000);
  if (process.env.VKP_T9) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=my]').click()`); await w(2500);
    if (await js(`document.getElementById('shufBtn2').classList.contains('on')`)) await js(`document.getElementById('shufBtn2').click()`);
    await js(`document.querySelectorAll('.row')[4].click()`); await w(4000);
    console.log('T9 playing', lastState.title, 'src', lastState.source);
    for (let k = 0; k < 3; k++) {
      const was = await js(`document.getElementById('miniTitle').textContent`);
      const t0 = Date.now(); sendCmd('next'); let t = 0;
      while (Date.now() - t0 < 5000) { await w(10); if ((await js(`document.getElementById('miniTitle').textContent`)) !== was) { t = Date.now() - t0; break; } }
      await w(1500);
      console.log('T9 next', k, t ? 'ui ' + t + 'ms' : 'NO CHANGE', '-> ui', await js(`document.getElementById('miniTitle').textContent`), '| vk', lastState.title);
    }
    quitting = true; app.quit();
  }, 8000);
  if (process.env.VKP_T10) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`localStorage.removeItem('discover'); discoverData = { chart: [], daily: [], at: 0 }; discoverAsked = 0;`);
    await js(`document.querySelector('[data-tab=search]').click()`);
    console.log('T10 dbg:', await js(`(() => { try { return JSON.stringify({ tab, lastQuery, at: discoverData.at, asked: discoverAsked, hidden: document.getElementById('discover').hidden }); } catch (e) { return 'ERR ' + e.message; } })()`));
    const t0 = Date.now();
    while (Date.now() - t0 < 50000 && !(await js(`discoverData.chart.length || discoverData.daily.length`))) await w(300);
    console.log('T10 discover in', Date.now() - t0, 'ms; chart', await js(`discoverData.chart.length`), 'first:', await js(`discoverData.chart.slice(0,3).map(t=>t.title+' — '+t.artist).join(' | ')`));
    console.log('T10 daily:', await js(`discoverData.daily.map(c=>c.title+(c.cover?'':' (без обложки)')).join(' | ')`));
    for (let i = 0; i < 40 && !(await js(`document.querySelectorAll('#dailyCards .card').length`)); i++) await w(250);
    console.log('T10 render dbg:', await js(`(() => { try { renderDiscover(); return 'daily ' + discoverData.daily.length + ' cards ' + document.querySelectorAll('#dailyCards .card').length + ' hidden ' + document.getElementById('discover').hidden + ' tab ' + tab + ' q ' + JSON.stringify(lastQuery); } catch (e) { return 'ERR ' + e.message; } })()`));
    await w(800); await shot('t10-search');
    await js(`document.querySelector('#dailyCards .card') && document.querySelector('#dailyCards .card').click()`); await w(7000);
    console.log('T10 daily play ->', lastState.title, '| src', lastState.source, lastState.sourceTitle, '| paused', lastState.paused);
    await js(`document.querySelector('#chartList .row') && document.querySelector('#chartList .row').click()`); await w(7000);
    console.log('T10 chart rows rendered:', await js(`document.querySelectorAll('#chartList .row').length`));
    console.log('T10 chart play ->', lastState.title, '| src', lastState.source, '| paused', lastState.paused, '| expected', await js(`discoverData.chart[0] && discoverData.chart[0].title`));
    await js(`document.querySelector('[data-tab=player]').click()`); await w(700); await shot('t10-player');
    await js(`document.querySelector('[data-tab=profile]').click()`); await w(2500);
    const tf = Date.now();
    while (Date.now() - tf < 20000 && !(await js(`document.querySelectorAll('.fr-row').length`))) await w(300);
    console.log('T10 friends:', await js(`friends.map(f => f.name + ' (' + f.sub + ')').join(' | ')`));
    await shot('t10-profile');
    const fi = await js(`(() => { let b = -1, m = 1e9; friends.forEach((f, i) => { const n = parseInt(f.sub); if (n && n < m) { m = n; b = i; } }); return b; })()`);
    if (fi >= 0) {
      await js(`document.querySelectorAll('.fr-row')[${fi}].click()`);
      const t1 = Date.now();
      while (Date.now() - t1 < 40000 && !/Проанализировано|скрыл|не ответил/.test(await js(`document.getElementById('frMatchSub').textContent`))) await w(400);
      console.log('T10 friend', await js(`document.getElementById('frName').textContent`), '->', await js(`document.getElementById('frMatchSub').textContent`), '| match', await js(`document.getElementById('frPct').textContent`), '| common', await js(`document.getElementById('frCommon').textContent`), '| commonA', await js(`document.getElementById('frCommonA').textContent`), 'in', Date.now() - t1, 'ms');
      await w(600); await shot('t10-friend');
    }
    await js(`document.getElementById('friendBack').click()`);
    const tp = Date.now();
    while (Date.now() - tp < 30000 && (await js(`document.getElementById('stTracks').textContent`)) === '100') await w(500);
    console.log('T10 profile tracks became', await js(`document.getElementById('stTracks').textContent`), 'after', Date.now() - tp, 'ms');
    await shot('t10-profile2');
    console.log('T10 profile name:', await js(`document.getElementById('pfName').textContent`), 'tracks', await js(`document.getElementById('stTracks').textContent`), 'today', await js(`document.getElementById('stToday').textContent`));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_SUBS) setTimeout(async () => {
    for (const u of ['/settings?act=payments&section=subscriptions', '/settings?act=payments', '/vk_music_subscription', '/combo']) {
      const r = await vk.webContents.executeJavaScript(`fetch(${JSON.stringify(u)}, { credentials: 'include' }).then(async (r) => ({ status: r.status, url: r.url, text: await r.text() })).catch((e) => ({ err: String(e) }))`);
      const name = 'subs-' + u.replace(/[^a-z]/gi, '_') + '.html';
      if (r.text) fs.writeFileSync(path.join(__dirname, name), r.text);
      console.log('SUBS', u, '->', r.status, r.url, r.text ? r.text.length : r.err);
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T11) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    win.setSize(1280, 800); win.center(); await w(800);
    await shot('t11-player');
    win.maximize(); await w(1200); await shot('t11-player-max');
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_SUBS2) setTimeout(async () => {
    const t = await readSubscriptionPage();
    fs.writeFileSync(path.join(__dirname, 'subs-text.txt'), t || '');
    console.log('SUBS2 len', (t || '').length);
    quitting = true; app.quit();
  }, 6000);
  if (process.env.VKP_T12) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`localStorage.removeItem('sub'); sub = null;`);
    await js(`document.querySelector('[data-tab=profile]').click()`);
    for (let i = 0; i < 40 && !(await js(`!!sub && sub.status !== 'unknown'`)); i++) await w(500);
    console.log('T12 sub:', await js(`JSON.stringify(sub)`), '|', await js(`document.getElementById('subTitle').textContent + ' / ' + document.getElementById('subSub').textContent`));
    await w(1500);
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 't12-profile.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  }, 8000);
  if (process.env.VKP_T13) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    loginMode = false; loginPending = false; layout();
    await js(`document.getElementById('setBtn').click()`); await w(800); await shot('t13-settings');
    await js(`document.getElementById('logoutBtn').click()`); await w(500); await shot('t13-confirm');
    await js(`document.getElementById('confirmYes').click()`);
    for (let i = 0; i < 30 && !loginMode; i++) await w(500);
    console.log('T13 after logout: loginMode', loginMode, 'url', vk.webContents.getURL());
    quitting = true; app.quit();
  }, 15000);
  if (process.env.VKP_T14) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    while (!loginMode && Date.now() - t0 < 30000) await w(200);
    console.log('T14 login shown after', Date.now() - t0, 'ms, url', vk.webContents.getURL());
    await w(2500);
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 't14-login.png'), (await vk.webContents.capturePage()).toPNG());
    console.log('T14 guide present:', await vk.webContents.executeJavaScript(`!!document.getElementById('volna-guide')`), 'qr:', await vk.webContents.executeJavaScript(`!!document.querySelector('iframe[src*=qr_auth]')`));
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T15) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const t0 = Date.now();
    while (!loginMode && Date.now() - t0 < 30000) await w(200);
    await w(1500);
    const r = await vk.webContents.executeJavaScript(`(() => { const b = document.querySelector('[data-testid="enter-another-way"]'); if (!b) return null; const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 }; })()`);
    console.log('T15 button', JSON.stringify(r));
    console.log('T15 html', await vk.webContents.executeJavaScript(`(() => { const b = document.querySelector('[data-testid="enter-another-way"]'); const a = b.closest('a'); return b.outerHTML.slice(0, 300) + ' | link: ' + (a ? a.href : 'none') + ' | frames: ' + [...document.querySelectorAll('iframe')].map(f => f.src.slice(0, 60)).join(', '); })()`));
    if (r) {
      vk.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 });
      vk.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(r.x), y: Math.round(r.y), button: 'left', clickCount: 1 });
    }
    await w(6000);
    console.log('T15 url', vk.webContents.getURL(), 'loginMode', loginMode, 'windows', BrowserWindow.getAllWindows().length);
    console.log('T15 text', JSON.stringify((await vk.webContents.executeJavaScript('document.body.innerText')).slice(0, 300)));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 't15-other.png'), (await vk.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T16) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    let last = null; ipcMain.on('vk-added', (_e, r) => { last = r; });
    // a) подборки
    await js(`document.querySelector('[data-tab=search]').click()`);
    for (let i = 0; i < 60 && !(await js(`document.querySelectorAll('#dailyCards .card').length`)); i++) await w(300);
    console.log('T16 daily:', await js(`[...document.querySelectorAll('#dailyCards .card-title')].map(e=>e.textContent).join(' | ')`), '|| mixes:', await js(`document.querySelectorAll('#mixCards .card').length`));
    // c) добавление трека
    await js(`const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(6000);
    const id = await js(`tracks[0] && tracks[0].id`), title = await js(`tracks[0] && tracks[0].title`);
    await js(`document.querySelector('.add-btn').click()`);
    const t0 = Date.now(); last = null;
    while (!last && Date.now() - t0 < 10000) await w(100);
    await w(300);
    console.log('T16 add', title, '->', last && last.status, '| my first now:', await js(`myPreloaded[0] && myPreloaded[0].title`), '| count', await js(`myCount.count`));
    if (last && last.status === 'added') { await w(1500); last = null; sendCmd('removeTest', id); const t1 = Date.now(); while (!last && Date.now() - t1 < 10000) await w(100); console.log('T16 cleanup remove ->', last && last.status); }
    // b) друг
    await js(`document.querySelector('[data-tab=profile]').click()`);
    for (let i = 0; i < 40 && !(await js(`document.querySelectorAll('.fr-row').length`)); i++) await w(300);
    const fi = await js(`friends.findIndex(f => /549/.test(f.sub))`);
    if (fi >= 0) {
      await js(`document.querySelectorAll('.fr-row')[${fi}].click()`);
      const t2 = Date.now();
      while (Date.now() - t2 < 60000 && !/Проанализировано|скрыл|не ответил/.test(await js(`document.getElementById('frMatchSub').textContent`))) await w(300);
      console.log('T16 friend', await js(`document.getElementById('frName').textContent`), '->', await js(`document.getElementById('frMatchSub').textContent`), 'in', Date.now() - t2, 'ms');
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_FIXREMOVE) setTimeout(async () => {
    // убрать «Хару Мамбуру», добавленный тестом: ищем его в «Моей музыке» и удаляем через меню трека
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    let last = null; ipcMain.on('vk-added', (_e, r) => { last = r; });
    let owned; ipcMain.on('vk-owned', (_e, r) => { owned = r; });
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    const id = await js(`tracks[0] && tracks[0].id`), title = await js(`tracks[0] && (tracks[0].title + ' — ' + tracks[0].artist)`);
    sendCmd('checkOwned', id); const t0 = Date.now(); while (owned === undefined && Date.now() - t0 < 10000) await w(100);
    console.log('FIX', title, 'owned:', owned && owned.owned);
    if (owned && owned.owned) {
      await w(800); last = null; sendCmd('removeTest', id); const t1 = Date.now(); while (!last && Date.now() - t1 < 12000) await w(100);
      console.log('FIX remove ->', last && last.status);
      await w(1500); owned = undefined; sendCmd('checkOwned', id); const t2 = Date.now(); while (owned === undefined && Date.now() - t2 < 10000) await w(100);
      console.log('FIX owned after remove:', owned && owned.owned);
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T17) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    let last = null; ipcMain.on('vk-added', (_e, r) => { last = r; });
    let owned; ipcMain.on('vk-owned', (_e, r) => { owned = r; });
    const waitAdded = async () => { const t = Date.now(); while (!last && Date.now() - t < 15000) await w(100); const r = last; last = null; return r && r.status; };
    await js(`document.querySelector('[data-tab=search]').click()`);
    for (let i = 0; i < 60 && !(await js(`document.querySelectorAll('#dailyCards .card').length`)); i++) await w(300);
    await w(800); await shot('t17-search');
    // «+» в поиске: добавить → убрать
    await js(`const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(6000);
    const id = await js(`tracks[0].id`);
    last = null; await js(`document.querySelector('.add-btn').click()`); console.log('T17 search add ->', await waitAdded(), '| btn', await js(`document.querySelector('.add-btn').className`));
    await w(1000); await js(`document.querySelector('.add-btn').click()`); console.log('T17 search remove ->', await waitAdded(), '| btn', await js(`document.querySelector('.add-btn').className`));
    // «+» на плеере: включаем этот же трек, добавляем и убираем
    await js(`document.querySelector('#list .row').click()`); await w(5000);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(800);
    await js(`document.getElementById('addBtn2').click()`); console.log('T17 player add ->', await waitAdded(), 'owned', lastState.owned, 'pos', Math.round(lastState.position));
    await w(1200); await js(`document.getElementById('addBtn2').click()`); console.log('T17 player remove ->', await waitAdded(), 'owned', lastState.owned);
    // итог: трек точно не в «Моей музыке»
    await js(`document.querySelector('[data-tab=search]').click()`); await w(2500);
    owned = undefined; sendCmd('checkOwned', id); const tc = Date.now(); while (owned === undefined && Date.now() - tc < 12000) await w(100);
    console.log('T17 FINAL owned (must be false):', owned && owned.owned);
    // друг
    await js(`document.querySelector('[data-tab=profile]').click()`);
    for (let i = 0; i < 40 && !(await js(`document.querySelectorAll('.fr-row').length`)); i++) await w(300);
    const fi = await js(`friends.findIndex(f => /549/.test(f.sub))`);
    if (fi >= 0) {
      await js(`document.querySelectorAll('.fr-row')[${fi}].click()`); const t2 = Date.now();
      while (Date.now() - t2 < 90000 && !/Проанализировано|скрыл|не ответил/.test(await js(`document.getElementById('frMatchSub').textContent`))) await w(300);
      console.log('T17 friend ->', await js(`document.getElementById('frMatchSub').textContent`), 'in', Date.now() - t2, 'ms');
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T18) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`document.querySelector('[data-tab=my]').click()`); await w(3000);
    console.log('T18 my rows', await js(`document.querySelectorAll('#list .row').length`), 'remove buttons', await js(`document.querySelectorAll('#list .add-btn.mine').length`));
    await shot('t18-my');
    await js(`document.querySelector('[data-tab=search]').click()`);
    for (let i = 0; i < 60 && !(await js(`document.querySelectorAll('#dailyCards .dcard').length`)); i++) await w(300);
    await w(1000); await shot('t18-search');
    console.log('T18 cards', await js(`[...document.querySelectorAll('#dailyCards .dcard')].map(c => { const r = c.getBoundingClientRect(); return c.querySelector('b').textContent + '@' + Math.round(r.left) + ',' + Math.round(r.top) + ' ' + Math.round(r.width) + 'x' + Math.round(r.height); }).join(' | ')`));
    await js(`document.querySelector('[data-tab=profile]').click()`);
    for (let i = 0; i < 40 && !(await js(`document.querySelectorAll('.fr-row').length`)); i++) await w(300);
    const fi = await js(`friends.findIndex(f => /549/.test(f.sub))`);
    if (fi >= 0) {
      await js(`document.querySelectorAll('.fr-row')[${fi}].click()`); const t2 = Date.now();
      while (Date.now() - t2 < 120000 && !/Проанализировано|скрыл|не ответил/.test(await js(`document.getElementById('frMatchSub').textContent`))) await w(300);
      console.log('T18 friend ->', await js(`document.getElementById('frMatchSub').textContent`), 'in', Date.now() - t2, 'ms');
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T19) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    let last = null; ipcMain.on('vk-added', (_e, r) => { last = r; });
    let owned; ipcMain.on('vk-owned', (_e, r) => { owned = r; });
    const waitAdded = async () => { const t = Date.now(); while (!last && Date.now() - t < 20000) await w(100); const r = last; last = null; return r && r.status; };
    const inMy = () => js(`[...document.querySelectorAll('#list .row-title')].some(e => /Хару Мамбуру/i.test(e.textContent))`);
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    const sid = await js(`tracks[0].id`);
    await js(`document.querySelector('.add-btn').click()`); console.log('T19 add ->', await waitAdded());
    await js(`document.querySelector('[data-tab=my]').click()`); await w(1500);
    console.log('T19 in My Music right after add:', await inMy());
    await w(15000);
    console.log('T19 in My Music after 15s:', await inMy(), '| first:', await js(`document.querySelector('#list .row-title').textContent`));
    // убираем кнопкой ✓ в «Моей музыке»
    const idx = await js(`[...document.querySelectorAll('#list .row-title')].findIndex(e => /Хару Мамбуру/i.test(e.textContent))`);
    // имитируем старую сохранённую копию списка: у трека ссылка со страницы, а не номер записи ВК
    if (idx >= 0) await js(`tracks[${idx}].id = '/audio-2001000000_100000000'`);
    if (idx >= 0) {
      await js(`document.querySelectorAll('#list .row')[${idx}].querySelector('.add-btn').click()`);
      console.log('T19 remove from My Music ->', await waitAdded());
      await w(1500); console.log('T19 in My Music right after remove:', await inMy());
      await w(15000); console.log('T19 in My Music after 15s:', await inMy());
    }
    // итог у ВК
    await js(`document.querySelector('[data-tab=search]').click()`); await w(2500);
    const fin = await vk.webContents.executeJavaScript(`__vkApi('audio.get', { count: 6000 }).then(r => JSON.stringify({ count: r.count, has: r.items.some(a => /Хару Мамбуру/i.test(a.title)) }))`);
    console.log('T19 FINAL in VK (must be has:false, count 105):', fin);
    if (/"has":true/.test(fin)) console.log('T19 cleanup ->', await vk.webContents.executeJavaScript(`(async () => { const r = await __vkApi('audio.get', { count: 6000 }); for (const a of r.items.filter(a => /Хару Мамбуру/i.test(a.title))) await __vkApi('audio.delete', { audio_id: a.id, owner_id: a.owner_id }); return 'done'; })()`));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_SNIFF) setTimeout(async () => {
    // нажимаем «Добавить в мою музыку» в меню трека и смотрим, какие запросы уходят
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    let owned; ipcMain.on('vk-owned', (_e, r) => { owned = r; });
    const sid = await js(`tracks[0].id`);
    sendCmd('checkOwned', sid); const t0 = Date.now(); while (owned === undefined && Date.now() - t0 < 12000) await w(100);
    console.log('SNIFF owned now:', owned && owned.owned);
    console.log('SNIFF >>> remove click');
    if (owned && owned.owned) await js(`document.querySelector('.add-btn').classList.add('done'); document.querySelector('.add-btn').click()`);
    await w(6000);
    console.log('SNIFF >>> done');
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_API) setTimeout(async () => {
    const run = async (label, code) => { try { console.log('API', label, await vk.webContents.executeJavaScript(code)); } catch (e) { console.log('API', label, 'ERR', e.message); } };
    await run('sexy', `__vkApi('audio.get', { count: 6000 }).then(r => JSON.stringify({ count: r.count, hits: r.items.filter(a => /sexy girls/i.test(a.title)).map(a => ({ id: a.owner_id + '_' + a.id, title: a.title, sub: a.subtitle, flags: Object.keys(a).filter(k => /delet|restor|is_|content_restricted/.test(k)).map(k => k + '=' + JSON.stringify(a[k])).join(' ') })) }))`);
    await run('my', `__vkApi('audio.get', { count: 6000 }).then(r => JSON.stringify({ count: r.count, items: r.items.length, first: r.items.slice(0,2).map(a => a.artist + ' — ' + a.title + ' #' + a.owner_id + '_' + a.id + ' dur ' + a.duration) })).catch(e => 'ERR ' + e.message)`);
    await run('friend', `__vkApi('audio.get', { owner_id: 581004743, count: 6000 }).then(r => JSON.stringify({ count: r.count, items: r.items.length, first: r.items.slice(0,2).map(a => a.artist + ' — ' + a.title) })).catch(e => 'ERR ' + e.message)`);
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_CLEAN) setTimeout(async () => {
    const r = await vk.webContents.executeJavaScript(`(async () => {
      const me = +(document.querySelector('a[href^="/audios"]') || { getAttribute: () => '' }).getAttribute('href').replace(/\D+/g, '') || 0;
      const list = await __vkApi('audio.get', { count: 6000 });
      const hits = list.items.filter(a => /Хару Мамбуру/i.test(a.title) && /Ногу Свело/i.test(a.artist));
      for (const a of hits) await __vkApi('audio.delete', { audio_id: a.id, owner_id: a.owner_id });
      const after = await __vkApi('audio.get', { count: 6000 });
      return JSON.stringify({ before: list.count, removed: hits.length, after: after.count, stillThere: after.items.some(a => /Хару Мамбуру/i.test(a.title)), newest: after.items.slice(0, 4).map(a => a.artist + ' — ' + a.title + ' (' + new Date(a.date * 1000).toLocaleString('ru') + ')') });
    })()`).catch((e) => 'ERR ' + e.message);
    console.log('CLEAN', r);
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T20) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=search]').click()`);
    for (let i = 0; i < 60 && !(await js(`document.querySelectorAll('#dailyCards .dcard').length`)); i++) await w(300);
    await w(800);
    await js(`[...document.querySelectorAll('#dailyCards .dcard')].find(c => /Новинки/.test(c.textContent)).click()`);
    const seq = [];
    for (let i = 0; i < 70; i++) {
      const on = await js(`(() => { const c = [...document.querySelectorAll('#dailyCards .dcard')].find(c => /Новинки/.test(c.textContent)); return c ? (c.classList.contains('on') ? 'ON' : 'off') + (c.querySelector('.card-play rect') ? '⏸' : '▶') : '?'; })()`);
      if (seq[seq.length - 1] !== on) seq.push(on);
      await w(100);
    }
    console.log('T20 card states:', seq.join(' → '), '| now', lastState.title, lastState.source, lastState.sourceTitle);
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T21) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=my]').click()`); await w(5000);
    await js(`window.__rr = 0; new MutationObserver(() => window.__rr++).observe(document.getElementById('list'), { childList: true })`);
    await w(8000);
    console.log('T21 re-renders in 8s:', await js(`window.__rr`), 'rows', await js(`document.querySelectorAll('#list .row').length`));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T22) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const btn = () => js(`document.getElementById('addBtn2').classList.contains('done') ? '✓' : '+'`);
    const watch = async (ms) => { const seq = []; const t = Date.now(); while (Date.now() - t < ms) { const b = await btn(); if (seq[seq.length - 1] !== b) seq.push(b); await w(150); } return seq.join(' → '); };
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    await js(`document.querySelector('#list .row').click()`); await w(5000);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(1500);
    console.log('T22 playing', lastState.title, '| button', await btn());
    await js(`document.getElementById('addBtn2').click()`);
    console.log('T22 after +  (15s):', await watch(15000));
    await js(`document.getElementById('addBtn2').click()`);
    console.log('T22 after ✓ (25s):', await watch(25000));
    const fin = await vk.webContents.executeJavaScript(`__vkApi('audio.get', { count: 6000 }).then(r => JSON.stringify({ count: r.count, has: r.items.some(a => /Хару Мамбуру/i.test(a.title)) }))`);
    console.log('T22 FINAL in VK:', fin);
    if (/"has":true/.test(fin)) console.log('T22 cleanup ->', await vk.webContents.executeJavaScript(`(async () => { const r = await __vkApi('audio.get', { count: 6000 }); for (const a of r.items.filter(a => /Хару Мамбуру/i.test(a.title))) await __vkApi('audio.delete', { audio_id: a.id, owner_id: a.owner_id }); return 'done'; })()`));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T23) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const btn = () => js(`document.getElementById('addBtn2').classList.contains('done') ? '✓' : '+'`);
    await js(`document.querySelector('[data-tab=my]').click()`); await w(3000);
    await js(`document.querySelectorAll('#list .row')[3].click()`); await w(5000);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(1500);
    const seq = []; for (let i = 0; i < 20; i++) { const b = await btn(); if (seq[seq.length - 1] !== b) seq.push(b); await w(250); }
    console.log('T23 playing (from My Music):', lastState.title, '| owned', lastState.owned, '| button over 5s:', seq.join(' → '));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T24) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    const r = await vk.webContents.executeJavaScript(`(async () => {
      const h = document.querySelector('[data-audio-id]'); const [o, a] = h.getAttribute('data-audio-id').split('_').map(Number);
      const out = [];
      const has = async () => (await __vkApi('audio.get', { count: 6000 })).items.find(x => /Хару Мамбуру/i.test(x.title));
      const before = (await __vkApi('audio.get', { count: 6000 })).count;
      await __vkApi('audio.add', { audio_id: a, owner_id: o }); let mine = await has(); out.push('added:' + !!mine);
      await __vkApi('audio.delete', { audio_id: mine.id, owner_id: mine.owner_id }); await new Promise(r => setTimeout(r, 1500)); out.push('afterDelete:' + !!(await has()));
      await __vkApi('audio.restore', { audio_id: mine.id, owner_id: mine.owner_id }); await new Promise(r => setTimeout(r, 1500)); out.push('afterRestore:' + !!(await has()));
      const again = await has(); if (again) await __vkApi('audio.delete', { audio_id: again.id, owner_id: again.owner_id });
      await new Promise(r => setTimeout(r, 1500));
      const after = (await __vkApi('audio.get', { count: 6000 })).count;
      out.push('countBefore:' + before, 'countAfter:' + after, 'finalHas:' + !!(await has()));
      return out.join(' ');
    })()`).catch((e) => 'ERR ' + e.message);
    console.log('T24', r);
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_P2) setTimeout(async () => {
    const run = async (label, code) => { try { console.log('P2', label, await vk.webContents.executeJavaScript(code)); } catch (e) { console.log('P2', label, 'ERR', e.message); } };
    await run('big', `__vkApi('audio.get', { owner_id: 526704365, count: 6000 }).then(r => 'count ' + r.count + ' items ' + r.items.length).catch(e => 'ERR ' + e.message)`);
    await run('big2', `__vkApi('audio.get', { owner_id: 526704365, count: 2000, offset: 2000 }).then(r => 'count ' + r.count + ' items ' + r.items.length).catch(e => 'ERR ' + e.message)`);
    await run('lyr-fields', `__vkApi('audio.get', { count: 5 }).then(r => JSON.stringify(r.items.map(a => ({ t: a.title, lyrics_id: a.lyrics_id, has: a.has_lyrics, keys: Object.keys(a).filter(k => /lyr|text/i.test(k)) }))))`);
    await run('lyr1', `__vkApi('audio.get', { count: 50 }).then(async r => { const a = r.items.find(x => x.has_lyrics || x.lyrics_id) || r.items[0]; try { const l = await __vkApi('audio.getLyrics', { audio_id: a.owner_id + '_' + a.id }); return a.title + ' :: ' + JSON.stringify(l).slice(0, 300); } catch (e) { return a.title + ' ERR ' + e.message; } })`);
    // горячие клавиши: запись сочетания
    const js = (c) => ui.webContents.executeJavaScript(c);
    await js(`document.getElementById('setBtn').click()`); await new Promise((r) => setTimeout(r, 800));
    await js(`document.querySelector('.hk-key[data-a="next"]').click()`); await new Promise((r) => setTimeout(r, 300));
    console.log('P2 rec state:', await js(`recording + ' / ' + document.querySelector('.hk-key[data-a="next"]').textContent`));
    ui.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: ['control', 'shift'] });
    ui.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: ['control', 'shift'] });
    await new Promise((r) => setTimeout(r, 800));
    console.log('P2 after key:', await js(`recording + ' / ' + document.querySelector('.hk-key[data-a="next"]').textContent + ' / ' + JSON.stringify(hk && hk.keys.next)`));
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T25) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    const before = await vk.webContents.executeJavaScript(`__vkApi('audio.get', { count: 2000 }).then(r => r.count)`);
    // 1) первое добавление: мигает ли трек в «Моей музыке»
    // 2) широкое окно и текст песни
    win.setSize(1500, 900); win.center();
    await js(`document.querySelector('[data-tab=my]').click()`); await w(2500);
    await js(`document.querySelectorAll('#list .row')[2].click()`); await w(4000);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(4000);
    console.log('T25 lyrics:', lastState.title, '|', await js(`document.getElementById('lyricsPanel').hidden ? 'hidden' : document.getElementById('lyBody').innerText.slice(0, 80)`));
    await shot('t25-wide-player');
    // 3) профиль и большой друг
    await js(`document.querySelector('[data-tab=profile]').click()`); await w(2000);
    console.log('T25 my artists:', await js(`[...document.querySelectorAll('#pfArtists .pf-bar span')].map(e => e.textContent).join(', ')`));
    for (let i = 0; i < 40 && !(await js(`document.querySelectorAll('.fr-row').length`)); i++) await w(300);
    const fi = await js(`friends.findIndex(f => /3273|3 273/.test(f.sub))`);
    if (fi >= 0) {
      await js(`document.querySelectorAll('.fr-row')[${fi}].click()`); const t2 = Date.now();
      while (Date.now() - t2 < 40000 && !/проанализировано|скрыл|не ответил/i.test(await js(`document.getElementById('frMatchSub').textContent`))) await w(200);
      console.log('T25 big friend:', await js(`document.getElementById('frPct').textContent + ' | ' + document.getElementById('frMatchSub').textContent + ' | треков в списке ' + frTracksAll.length`), 'in', Date.now() - t2, 'ms');
      await w(800); await shot('t25-friend');
      const want = await js(`frTracksAll[3] && frTracksAll[3].title`);
      await js(`document.querySelectorAll('#frTracks .row')[3].click()`);
      const t3 = Date.now(); while (Date.now() - t3 < 15000 && !(lastState.title && lastState.title.toLowerCase().slice(0, 6) === String(want).toLowerCase().slice(0, 6) && !lastState.paused)) await w(200);
      console.log('T25 friend track play:', JSON.stringify(want), '->', lastState.title, 'in', Date.now() - t3, 'ms');
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T26) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    const id = await js(`tracks[0].id`);
    sendCmd('playTrack', id); await w(6000);
    await js(`document.querySelector('[data-tab=player]').click()`); await w(1500);
    console.log('T26 playing', lastState.title, 'owned', lastState.owned);
    const seq = [];
    const sample = async () => { const v = (await js(`document.getElementById('addBtn2').classList.contains('done') ? '✓' : '+'`)) + '/owned=' + lastState.owned; if (seq[seq.length - 1] !== v) seq.push(v); };
    await sample();
    await js(`document.getElementById('addBtn2').click()`);
    const t0 = Date.now(); while (Date.now() - t0 < 6000) { await sample(); await w(50); }
    console.log('T26 sequence:', seq.join(' → '));
    console.log('T26 cleanup:', await vk.webContents.executeJavaScript(`(async () => { const r = await __vkApi('audio.get', { count: 500 }); for (const a of r.items.filter(a => /Хару Мамбуру/i.test(a.title))) await __vkApi('audio.delete', { audio_id: a.id, owner_id: a.owner_id }); await new Promise(r => setTimeout(r, 1500)); const r2 = await __vkApi('audio.get', { count: 500 }); return 'count ' + r2.count + ', has ' + r2.items.some(a => /Хару Мамбуру/i.test(a.title)); })()`));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_RESTORE) setTimeout(async () => {
    const r = await vk.webContents.executeJavaScript(`(async () => {
      const before = await __vkApi('audio.get', { count: 500 });
      let res = 'skip'; if (!before.items.some(a => /Trap Luv/i.test(a.title))) { try { res = await __vkApi('audio.restore', { audio_id: 456239388, owner_id: 657610672 }); } catch (e) { res = 'ERR ' + e.message; } }
      await new Promise(r => setTimeout(r, 6000));
      const after = await __vkApi('audio.get', { count: 500 });
      return JSON.stringify({ before: before.count, restore: res && (res.title || res), after: after.count, has: after.items.some(a => /Trap Luv/i.test(a.title)) });
    })()`).catch((e) => 'ERR ' + e.message);
    console.log('RESTORE', r);
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_READD) setTimeout(async () => {
    const r = await vk.webContents.executeJavaScript(`(async () => {
      const out = {};
      try { const g = await __vkApi('audio.getById', { audios: '657610672_456239388' }); out.byId = (g[0] || g.items && g.items[0]) ? ((g[0] || g.items[0]).artist + ' — ' + (g[0] || g.items[0]).title) : JSON.stringify(g).slice(0, 200); out.artist = (g[0] || (g.items || [])[0] || {}).artist; } catch (e) { out.byIdErr = e.message; }
      const q = (out.artist ? out.artist + ' ' : '') + 'Trap Luv';
      try {
        const sr = await __vkApi('audio.search', { q, count: 10 });
        const items = sr.items || [];
        out.found = items.slice(0, 4).map(a => a.artist + ' — ' + a.title + ' #' + a.owner_id + '_' + a.id);
        const pick = items.find(a => /^trap luv$/i.test(a.title.trim()) && (!out.artist || a.artist === out.artist)) || items.find(a => /trap luv/i.test(a.title));
        if (pick) { await __vkApi('audio.add', { audio_id: pick.id, owner_id: pick.owner_id, ...(pick.access_key ? { access_key: pick.access_key } : {}) }); out.added = pick.artist + ' — ' + pick.title; }
      } catch (e) { out.searchErr = e.message; }
      await new Promise(r => setTimeout(r, 3000));
      const after = await __vkApi('audio.get', { count: 500 });
      out.after = after.count; out.has = after.items.some(a => /Trap Luv/i.test(a.title));
      return JSON.stringify(out);
    })()`).catch((e) => 'ERR ' + e.message);
    console.log('READD', r);
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_LYRSTAT) setTimeout(async () => {
    const r = await vk.webContents.executeJavaScript(`(async () => {
      const all = (await __vkApi('audio.get', { count: 500 })).items;
      const flagged = all.filter(a => a.has_lyrics);
      let real = 0, unavailable = 0, timed = 0, err = 0;
      for (const a of flagged) {
        try { const l = await __vkApi('audio.getLyrics', { audio_id: a.owner_id + '_' + a.id }); const L = l.lyrics || {};
          if (L.timestamps && L.timestamps.length) timed++;
          const t = L.text || []; if (t.length > 1 || (t.length === 1 && !/недоступ/i.test(t[0]))) real++; else unavailable++;
        } catch (e) { err++; }
      }
      return JSON.stringify({ total: all.length, flagged: flagged.length, real, unavailable, timed, err });
    })()`).catch((e) => 'ERR ' + e.message);
    console.log('LYRSTAT', r);
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T27) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    let cmds = []; ipcMain.on('cmd', (_e, c) => cmds.push(c.type));
    // тестовый трек — прямым запросом
    await js(`document.querySelector('[data-tab=search]').click(); const i=document.getElementById('searchInput'); i.value='Ногу свело Хару Мамбуру'; i.dispatchEvent(new Event('input'))`);
    await w(7000);
    await js(`document.querySelector('.add-btn').click()`); await w(4000);
    await js(`document.querySelector('[data-tab=my]').click()`); await w(3000);
    const r = await js(`(() => { const t = [...document.querySelectorAll('#list .row')].find(r => /Хару Мамбуру/i.test(r.textContent)); if (!t) return null; t.scrollIntoView({ block: 'center' }); const b = t.querySelector('.add-btn'); if (!b) return 'nobtn'; const q = b.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 }; })()`);
    console.log('T27 button at', JSON.stringify(r));
    if (r && r.x) {
      cmds = [];
      const x = Math.round(r.x), y = Math.round(r.y);
      ui.webContents.sendInputEvent({ type: 'mouseMove', x, y }); await w(200);
      ui.webContents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 }); await w(60);
      ui.webContents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 }); await w(3000);
      console.log('T27 cmds after real click:', cmds.join(',') || 'НИЧЕГО', '| still in list:', await js(`[...document.querySelectorAll('#list .row-title')].some(e => /Хару Мамбуру/i.test(e.textContent))`));
    }
    console.log('T27 cleanup:', await vk.webContents.executeJavaScript(`(async () => { await new Promise(r => setTimeout(r, 1500)); const r = await __vkApi('audio.get', { count: 500 }); for (const a of r.items.filter(a => /Хару Мамбуру/i.test(a.title))) await __vkApi('audio.delete', { audio_id: a.id, owner_id: a.owner_id }); await new Promise(r => setTimeout(r, 1500)); const r2 = await __vkApi('audio.get', { count: 500 }); return 'count ' + r2.count + ', has ' + r2.items.some(a => /Хару Мамбуру/i.test(a.title)); })()`));
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T28) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    // мини-режим
    await js(`document.getElementById('miniModeBtn').click()`); await w(1500);
    console.log('T28 mini size', JSON.stringify(win.getBounds()), 'onTop', win.isAlwaysOnTop());
    await shot('t28-mini');
    await js(`document.getElementById('mmExpand').click()`); await w(1200);
    console.log('T28 restored size', JSON.stringify(win.getSize()), 'onTop', win.isAlwaysOnTop());
    // итоги
    await js(`document.querySelector('[data-tab=profile]').click()`); await w(2000);
    console.log('T28 recap:', await js(`document.getElementById('recap').innerText.slice(0, 160).split(String.fromCharCode(10)).join(' / ')`));
    await js(`document.getElementById('recap').scrollIntoView()`); await w(500); await shot('t28-recap');
    let saved = null; ipcMain.removeHandler('save-card');
    ipcMain.handle('save-card', (_e, url) => { const f = path.join(d, 't28-card.png'); fs.writeFileSync(f, require('electron').nativeImage.createFromDataURL(url).toPNG()); saved = f; return f; });
    await js(`document.getElementById('rcShare') && document.getElementById('rcShare').click()`); await w(4000);
    console.log('T28 card saved:', saved);
    // общий микс
    for (let i = 0; i < 40 && !(await js(`document.querySelectorAll('.fr-row').length`)); i++) await w(300);
    const fi = await js(`friends.findIndex(f => /549/.test(f.sub))`);
    await js(`document.querySelectorAll('.fr-row')[${fi}].click()`);
    for (let i = 0; i < 60 && !(await js(`frTracksAll.length`)); i++) await w(300);
    console.log('T28 mix button:', await js(`document.getElementById('mixWithSub').textContent`));
    await js(`document.getElementById('mixWithBtn').click()`); await w(9000);
    console.log('T28 mix playing:', lastState.title, '—', lastState.artist, '| src', lastState.source, lastState.sourceTitle, '| paused', lastState.paused);
    const was = lastState.title; sendCmd('next'); const tn = Date.now(); while (Date.now() - tn < 25000 && (lastState.title === was || lastState.paused)) await w(200);
    console.log('T28 mix next in', Date.now() - tn, 'ms:', lastState.title, '—', lastState.artist, '| src', lastState.sourceTitle);
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_T54) (async () => {
    // съёмка главного экрана: играет «КОД ГИАС» с нужного момента, кадры ~25 к/с
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const out = process.env.VKP_T54; fs.mkdirSync(path.join(out, 'f'), { recursive: true });
    win.setBounds({ x: 40, y: 0, width: 420, height: 760 });
    await w(20000);
    // трек: VKP_ARTIST + VKP_TITLE (свой плеер, поиском), иначе «КОД ГИАС» из «Моей музыки»
    const want = new RegExp(process.env.VKP_TITLE || 'КОД ГИАС', 'i');
    if (process.env.VKP_PICK) { fs.writeFileSync(path.join(out, 'cands.json'), JSON.stringify(await js(`player.nativeSearch(${JSON.stringify((process.env.VKP_ARTIST || '') + ' ' + (process.env.VKP_TITLE || ''))})`), null, 1)); quitting = true; app.quit(); return; }
    if (process.env.VKP_TRACKID) await js(`player.nativeSearch(${JSON.stringify((process.env.VKP_ARTIST || '') + ' ' + (process.env.VKP_TITLE || ''))}).then((r) => { const t = r.find((x) => x.id === ${JSON.stringify(process.env.VKP_TRACKID || '')}); if (t) NP.play([{ ...t, title: ${JSON.stringify(process.env.VKP_SHOWTITLE || '')} || t.title, artist: ${JSON.stringify(process.env.VKP_SHOWARTIST || '')} || t.artist, cover: ${JSON.stringify(process.env.VKP_COVER || '')} || t.cover }], 0, { source: 'list', sourceTitle: '' }); })`);
    else if (process.env.VKP_TITLE) await js(`NP.playSearch({ artist: ${JSON.stringify(process.env.VKP_ARTIST || '')}, title: ${JSON.stringify(process.env.VKP_TITLE)} })`);
    else {
      await js(`setTab('my')`); await w(1500);
      await js(`(()=>{const r=[...document.querySelectorAll('.list .row')].filter(r=>r.offsetParent).find(r=>/КОД ГИАС/i.test(r.textContent)); if(r) r.click()})()`);
    }
    for (let i = 0; i < 100 && !(want.test(lastState.title || '') && !lastState.paused); i++) await w(200);
    // обложка для съёмки: закрепляем свою (иначе интерфейс подберёт картинку из iTunes по названию)
    if (process.env.VKP_COVER) { await js(`hiRes = { key: state.artist + '|' + state.title, url: ${JSON.stringify(process.env.VKP_COVER)} }; render(state)`); await w(2500); }
    fs.writeFileSync(path.join(out, 'url.txt'), String(await js(`(NP.current()||{}).url||''`)));
    if (process.env.VKP_URLONLY) { console.log('T54 url saved', lastState.title, '-', lastState.artist); quitting = true; app.quit(); return; }
    await js(`setTab('player')`); await w(1500);
    sendCmd('seek', parseFloat(process.env.VKP_SEEK || '82')); await w(1500);
    let n = 0, rec = true; const times = []; const t0 = Date.now();
    (async () => { while (rec) { const st = Date.now(); const img = await ui.webContents.capturePage(); fs.writeFileSync(path.join(out, 'f', String(n).padStart(5, '0') + '.jpg'), img.toJPEG(95)); times.push(st - t0); n++; const left = 30 - (Date.now() - st); if (left > 0) await w(left); } })();
    const pos0 = lastState.position;
    await w(22000); rec = false; await w(300);
    fs.writeFileSync(path.join(out, 'times.json'), JSON.stringify(times));
    fs.writeFileSync(path.join(out, 'pos0.txt'), String(pos0));
    console.log('T54 frames', n, 'pos0', pos0, 'title', lastState.title);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T53) (async () => {
    // съёмка ролика: кадры интерфейса + звук системы (то, что играет)
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const out = process.env.VKP_T53;
    fs.mkdirSync(path.join(out, 'f'), { recursive: true });
    win.setBounds({ x: 40, y: 40, width: 420, height: 760 });
    await w(22000);
    // демо-данные для «Слушать вместе», без личного имени
    await js(`profile.name='Вы'; profile.avatar=''; $('pfName').textContent='Вы'; $('pfAva').style.backgroundImage='linear-gradient(135deg,#8a5cff,#fa2d48)'`);
    // включаем «КОД ГИАС» из «Моей музыки»
    await js(`setTab('my')`); await w(1500);
    await js(`(()=>{const rows=[...document.querySelectorAll('.list .row')].filter(r=>r.offsetParent); const r=rows.find(r=>/КОД ГИАС/i.test(r.textContent)); if(r) r.click(); return !!r})()`);
    for (let i = 0; i < 60 && !(/КОД ГИАС/i.test(lastState.title || '') && !lastState.paused); i++) await w(200);
    console.log('T53 playing', lastState.title);
    await js(`setTab('player')`); await w(2500);
    // Только запись ролика запрашивает захват системного звука.
    ui.webContents.session.setDisplayMediaRequestHandler((_req, cb) => {
      require('electron').desktopCapturer.getSources({ types: ['screen'] })
        .then((sources) => cb({ video: sources[0], audio: 'loopback' }))
        .catch(() => cb({}));
    });
    await js(`window.__rec = (async () => { const s = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true }); s.getVideoTracks().forEach(t => t.stop()); const r = new MediaRecorder(new MediaStream(s.getAudioTracks()), { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 160000 }); const parts = []; r.ondataavailable = e => parts.push(e.data); r.start(); window.__stopRec = () => new Promise(res => { r.onstop = async () => { const b = new Blob(parts, { type: 'audio/webm' }); const u8 = new Uint8Array(await b.arrayBuffer()); let s2 = ''; for (let i = 0; i < u8.length; i += 0x8000) s2 += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); res(btoa(s2)); }; r.stop(); }); return true; })()`);
    await w(400);
    // кадры
    let n = 0, rec = true; const times = []; const t0 = Date.now();
    (async () => { while (rec) { const st = Date.now(); const img = await ui.webContents.capturePage(); fs.writeFileSync(path.join(out, 'f', String(n).padStart(5, '0') + '.jpg'), img.toJPEG(93)); times.push(st - t0); n++; const left = 33 - (Date.now() - st); if (left > 0) await w(left); } })();
    const mark = (name) => console.log('T53 scene', name, Date.now() - t0);
    mark('player'); await w(3000);
    mark('vinyl'); await js(`document.getElementById('vinylSwitch').click()`); await w(2600);
    await js(`document.getElementById('vinylSwitch').click()`);
    mark('my'); await js(`setTab('my')`); await w(600);
    for (let i = 0; i < 12; i++) { await js(`document.getElementById('myView') ? 0 : 0; (document.querySelector('.listview:not([hidden])')||document.scrollingElement).scrollBy({top:60,behavior:'smooth'})`); await w(110); }
    await w(400);
    mark('search'); await js(`setTab('search')`); await w(500);
    for (const ch of 'Toly Summer') { await js(`lib.input.value += ${JSON.stringify(ch)}; lib.input.dispatchEvent(new Event('input'))`); await w(110); }
    for (let i = 0; i < 60; i++) { await w(100); if (await js(`document.querySelectorAll('.list .row').length > 3 && !$('artistHint').hidden`)) break; }
    await w(1400);
    mark('artist'); await js(`openArtist('Toly Summer')`);
    for (let i = 0; i < 60; i++) { await w(100); if (await js(`$('arTracks').querySelectorAll('.row').length > 0`)) break; }
    await w(1500);
    for (let i = 0; i < 8; i++) { await js(`$('artistSheet').scrollBy({top:55,behavior:'smooth'})`); await w(120); }
    await w(500);
    await js(`$('artistBack').click()`); await w(300); await js(`$('artistSheet').hidden=true`);
    mark('recap'); await js(`setTab('profile')`); await w(150); await js(`$('pfName').textContent='Вы'; $('pfAva').style.backgroundImage='linear-gradient(135deg,#8a5cff,#fa2d48)'`); await w(250);
    await js(`document.getElementById('recap').scrollIntoView({block:'center',behavior:'smooth'})`); await w(2600);
    mark('together');
    await js(`profile.name='Вы'`);
    await js(`Object.assign(TG,{code:'K7Q2XM',host:true,peers:{a:{name:'Маша',host:false,seen:Date.now()+1e9},b:{name:'Дима',host:false,seen:Date.now()+1e9}},chat:[{name:'Маша',text:'Это что за трек? 🔥'},{name:'Вы',text:'Сейчас скину 😎',me:true},{name:'Дима',text:'Залетаю!'}]}); renderTg(); document.getElementById('tg').scrollIntoView({block:'center',behavior:'smooth'})`);
    await w(2800);
    mark('end');
    rec = false; await w(200);
    const b64 = await js(`window.__stopRec ? window.__stopRec() : ''`);
    if (b64 && b64.length > 100) fs.writeFileSync(path.join(out, 'audio.webm'), Buffer.from(b64, 'base64'));
    fs.writeFileSync(path.join(out, 'times.json'), JSON.stringify(times));
    console.log('T53 frames', n, 'audio', b64 ? b64.length : 0);
    await js(`Object.assign(TG,{code:'',peers:{},chat:[]}); renderTg()`);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T52) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    await w(18000); await js(`setTab('profile')`); await w(4000);
    await js(`document.querySelector('#pfFriends .fr-row').click()`); await w(9000);
    await js(`document.getElementById('frRecap').scrollIntoView({block:'center',behavior:'instant'})`); await w(1500);
    fs.writeFileSync(path.join(d, 'frrecap.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T51) setTimeout(async () => {
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    console.log('T51 banner', await ui.webContents.executeJavaScript(`!document.getElementById('updBar').hidden + ' ' + document.getElementById('updVer').textContent`));
    fs.writeFileSync(path.join(d, 'upd.png'), (await ui.webContents.capturePage({ x: 0, y: 40, width: 400, height: 110 })).toPNG());
    quitting = true; app.quit();
  }, 7000);
  if (process.env.VKP_T50) (async () => {
    // статистика переживает «обнуление»/«потерю» между запусками (как при неудачном обновлении)
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const snap = `JSON.stringify((()=>{const s=JSON.parse(localStorage.getItem('stats')||'{}');return {plays:s.plays,days:Object.fromEntries(Object.entries(s.days||{}).map(([k,v])=>[k,Math.round(v)])),recap:Math.round(monthRecap().sec)}})())`;
    await w(10000);
    console.log('T50', process.env.VKP_T50, 'при запуске', await js(snap));
    if (process.env.VKP_T50 === 'zero') await js(`(()=>{const d=new Date();const k=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');localStorage.setItem('stats',JSON.stringify({days:{[k]:5},tracks:{},artists:{},plays:1}))})()`);
    if (process.env.VKP_T50 === 'del') await js(`localStorage.removeItem('stats')`);
    await w(3000);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T49) (async () => {
    // скорость интерфейса: вкладки, настройки, поиск, исполнитель, друг
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const frame = `new Promise(r=>{let d=0;const f=()=>{if(++d>=2)r()};requestAnimationFrame(()=>{f();requestAnimationFrame(f)});setTimeout(()=>r(),1500)})`;
    const t = async (name, code) => { const ms = await js(`(async()=>{const t0=performance.now(); ${code}; await ${frame}; return Math.round(performance.now()-t0)})()`); console.log('T49', String(ms).padStart(5), 'ms', name); };
    await w(20000);
    for (const tab of ['my', 'search', 'profile', 'player', 'my', 'profile']) await t('вкладка ' + tab, `setTab('${tab}')`);
    await t('настройки открыть', `await openSettings()`);
    await t('настройки закрыть', `closeSettings()`);
    await js(`setTab('search')`); await w(500);
    const s0 = Date.now(); await js(`lib.input.value='Toly Summer'; lib.input.dispatchEvent(new Event('input'))`);
    for (let i = 0; i < 100; i++) { await w(100); if (await js(`document.querySelectorAll('.list .row').length > 3`)) break; }
    console.log('T49', String(Date.now() - s0).padStart(5), 'ms поиск → результаты');
    const want = await js(`(()=>{const r=document.querySelector('.list .row'); const t=tracks[r.dataset.i]; r.click(); return t.title})()`);
    const p0 = Date.now(); while (Date.now() - p0 < 15000 && !(lastState.title && lastState.title.toLowerCase().startsWith(String(want).toLowerCase().slice(0, 8)) && !lastState.paused)) await w(100);
    console.log('T49', String(Date.now() - p0).padStart(5), 'ms клик по результату → играет', JSON.stringify(want), '→', JSON.stringify(lastState.title));
    for (let i = 0; i < 60; i++) { await w(100); if (!(await js(`$('artistHint').hidden`))) break; }
    console.log('T49', String(Date.now() - s0).padStart(5), 'ms поиск → карточка исполнителя');
    const a0 = Date.now(); await js(`openArtist('Toly Summer')`);
    for (let i = 0; i < 100; i++) { await w(100); if (await js(`$('arTracks').querySelectorAll('.row').length > 0`)) break; }
    console.log('T49', String(Date.now() - a0).padStart(5), 'ms профиль исполнителя → треки');
    await js(`$('artistBack').click()`); await w(500);
    await js(`setTab('profile')`); await w(3000);
    const f0 = Date.now(); await js(`document.querySelector('#pfFriends .fr-row') && document.querySelector('#pfFriends .fr-row').click()`);
    for (let i = 0; i < 150; i++) { await w(100); if (await js(`/%/.test($('frPct').textContent)`)) break; }
    console.log('T49', String(Date.now() - f0).padStart(5), 'ms профиль друга → совпадение');
    await js(`$('friendBack').click()`);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T48) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    await w(15000);
    console.log('T48 session', await hasVkSession());
    ipcMain.emit('vk-auth', {}, false); await w(1500);
    console.log('T48 after false auth: loginMode', loginMode, 'pending', loginPending);
    loginPending = true; await revealLogin(); await w(1500);
    console.log('T48 after revealLogin: loginMode', loginMode, 'pending', loginPending);
    loginMode = true; layout(); await w(1500);
    fs.writeFileSync(path.join(d, 'vkshown.png'), (await win.webContents.capturePage ? (await ui.webContents.capturePage()) : null).toPNG());
    console.log('T48 button visible', await ui.webContents.executeJavaScript(`!document.getElementById('backApp').hidden`));
    await ui.webContents.executeJavaScript(`document.getElementById('backApp').click()`); await w(2500);
    console.log('T48 after button: loginMode', loginMode, 'url', vk.webContents.getURL());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T47) setTimeout(async () => {
    const cs = await vk.webContents.session.cookies.get({});
    console.log('T47', cs.filter((c) => /vk\./.test(c.domain)).map((c) => c.name + '@' + c.domain + (c.value ? '' : '(empty)')).join(' '));
    quitting = true; app.quit();
  }, 12000);
  if (process.env.VKP_T46) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    await w(15000);
    vk.webContents.loadURL('https://vk.ru/'); await w(14000);
    console.log('T46 url', vk.webContents.getURL(), 'loginMode', loginMode, 'pending', loginPending, 'qr', await vk.webContents.executeJavaScript(`!!document.querySelector('iframe[src*=qr_auth]')`).catch(() => '?'));
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T45) (async () => {
    // скриншоты для README
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const crop = async (n, sel) => {
      await js(`document.querySelector('${sel}').scrollIntoView({block:'center',behavior:'instant'})`); await w(1500);
      // ждём, пока карточка перестанет двигаться (дорисовка жанров и т.п.)
      let prev = '';
      for (let i = 0; i < 20; i++) { const cur = await js(`JSON.stringify(document.querySelector('${sel}').getBoundingClientRect())`); if (cur === prev) break; prev = cur; await w(400); }
      const r = JSON.parse(await js(`(()=>{const e=document.querySelector('${sel}');const b=e.getBoundingClientRect();return JSON.stringify({x:Math.ceil(b.x),y:Math.ceil(b.y),width:Math.floor(b.width),height:Math.floor(b.height),rad:parseFloat(getComputedStyle(e).borderTopLeftRadius)||0})})()`));
      const img = await ui.webContents.capturePage({ x: r.x, y: r.y, width: r.width, height: r.height });
      // скругляем углы с прозрачностью — чтобы на светлой и тёмной странице не было чёрных уголков
      const url = await js(`new Promise((res)=>{const im=new Image();im.onload=()=>{const c=document.createElement('canvas');c.width=im.width;c.height=im.height;const g=c.getContext('2d');const k=im.width/${r.width};g.beginPath();g.roundRect(0,0,c.width,c.height,${r.rad}*k);g.clip();g.drawImage(im,0,0);res(c.toDataURL('image/png'))};im.src='${img.toDataURL()}'})`);
      fs.writeFileSync(path.join(d, n + '.png'), Buffer.from(url.split(',')[1], 'base64'));
    };
    await w(20000);
    win.setBounds({ x: 0, y: 0, width: 400, height: 740 }); await w(1500);
    await js(`setTab('player')`); await w(2500);
    fs.writeFileSync(path.join(d, 'player.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`openArtist('Toly Summer')`); await w(9000); await js(`$('artistSheet').scrollTop=0`); await w(800);
    fs.writeFileSync(path.join(d, 'artist.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`$('artistBack').click()`); await w(600); await js(`$('artistSheet').hidden=true`);
    await js(`setTab('profile')`); await w(5000);
    await crop('recap', '#recap');
    await js(`profile.name='Вы'; Object.assign(TG,{code:'K7Q2XM',host:true,peers:{a:{name:'Маша',host:false,seen:Date.now()+1e9},b:{name:'Дима',host:false,seen:Date.now()+1e9}},chat:[{name:'Маша',text:'Это что за трек? 🔥'},{name:'Вы',text:'nyway — WORKHARD PLAYHARD',me:true},{name:'Дима',text:'Добавил себе'}]}); renderTg()`); await w(800);
    await crop('together', '#tg .tg-card');
    await js(`Object.assign(TG,{code:'',peers:{},chat:[]}); renderTg()`);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T44) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(15000);
    console.log('T44 stats', await js(`JSON.stringify({plays: stats.plays, days: stats.days, monthSec: Object.fromEntries(Object.entries(stats.months||{}).map(([k,v])=>[k,Math.round(v.sec)])), recap: Math.round(monthRecap().sec)})`));
    if (process.env.VKP_VOL) { await js(`els.vol.value=volToPos(${process.env.VKP_VOL}); els.vol.dispatchEvent(new Event('input'))`); await w(1500); console.log('T44 vol', await js(`posToVol(els.vol.value)`)); }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T43) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const vj = (c) => vk.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(20000);
    await js(`setTab('my')`); await w(2000);
    await js(`(()=>{const r=[...document.querySelectorAll('.list .row')].filter(x=>x.offsetParent)[3]; r.click()})()`); await w(6000);
    // громкость: ползунок → громкость плеера ВК по кривой
    for (const pos of [1000, 500, 200, 60]) {
      await js(`els.vol.value=${pos}; els.vol.dispatchEvent(new Event('input'))`); await w(1200);
      console.log('T43 slider', pos, '→ vk volume', await vj(`[...document.querySelectorAll('audio')].map(a=>a.volume.toFixed(4)).join(',') || 'n/a'`), 'state', lastState.volume);
    }
    await js(`document.getElementById('playBtn').click()`); await w(1000);
    if (!process.env.VKP_KEEP) { quitting = true; app.quit(); }
  })();
  if (process.env.VKP_T42) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(12000); win.setBounds({ x: 0, y: 0, width: 400, height: 740 }); await w(800);
    await js(`localStorage.removeItem('newSeen')`); await w(300); await js(`location.reload()`); await w(14000);
    console.log('T42 dot', await js(`(()=>{const d=document.getElementById('newDot');const r=d.getBoundingClientRect();return !d.hidden+' '+Math.round(r.width)+'x'+Math.round(r.height)+' '+getComputedStyle(d).backgroundColor})()`));
    fs.mkdirSync(path.join(__dirname, 'test-shots'), { recursive: true });
    fs.writeFileSync(path.join(__dirname, 'test-shots', 'dot.png'), (await ui.webContents.capturePage({ x: 150, y: 6, width: 100, height: 32 })).resize({ width: 600, quality: 'best' }).toPNG());
    fs.writeFileSync(path.join(__dirname, 'test-shots', 'tabs.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T41) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    await w(15000);
    await js(`localStorage.removeItem('newSeen'); location.reload()`); await w(6000);
    await shot('gear');
    const r = JSON.parse(await js(`player.remoteSet({enabled:true}).then(r=>JSON.stringify({url:r.url}))`));
    fs.writeFileSync(path.join(d, 'remote-url.txt'), r.url);
    for (const [W, H] of [[400, 740], [1280, 800]]) {
      win.setBounds({ x: 0, y: 0, width: W, height: H }); await w(1200);
      await js(`openSettings()`); await w(1500);
      await shot('settings-top-' + W);
      await js(`document.getElementById('rmCard').scrollIntoView({block:'center'})`); await w(900);
      await shot('remote-' + W);
      await js(`closeSettings()`); await w(500);
    }
    if (!process.env.VKP_KEEP) await js(`player.remoteSet({enabled:false})`);
    if (!process.env.VKP_KEEP) { quitting = true; app.quit(); }
  })();
  if (process.env.VKP_T60) (async () => {
    // лента «Недавно прослушанные»: колёсико листает горизонтально
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    await w(15000);
    await js(`setTab('my')`); await w(1500);
    const r = JSON.parse(await js(`JSON.stringify((()=>{const b=$('recentRow').getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+50,n:recent.length}})())`));
    fs.writeFileSync(path.join(d, 'rec0.png'), (await ui.webContents.capturePage()).toPNG());
    for (let i = 0; i < 4; i++) { ui.webContents.sendInputEvent({ type: 'mouseWheel', x: Math.round(r.x), y: Math.round(r.y), deltaX: 0, deltaY: -120 }); await w(150); }
    await w(800);
    console.log('T60 items', r.n, 'scrollLeft', await js(`$('recentRow').scrollLeft`), 'pageScroll', await js(`lib.view.scrollTop`));
    fs.writeFileSync(path.join(d, 'rec1.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T59) (async () => {
    // битый трек пропускается; «Недавно прослушанные» в «Моей музыке»
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(20000);
    await js(`NP.play([{ id: 'aid:1_1', title: 'Битый трек', artist: 'Тест' }, myPreloaded[1], myPreloaded[2]], 0, { source: 'list' })`);
    await w(6000);
    console.log('T59 skip:', lastState.title, lastState.paused ? 'paused' : 'playing', /Битый/.test(lastState.title) ? 'FAIL' : 'OK');
    await w(3000); sendCmd('next'); await w(5000);
    await js(`setTab('my')`); await w(1500);
    console.log('T59 recent:', await js(`[...document.querySelectorAll('#recentRow .rc b')].slice(0,4).map(b=>b.textContent).join(' | ') + ' hidden=' + $('recentBox').hidden`));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'recent.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T58) (async () => {
    // «Слушать вместе» целиком: «друг» — отдельное подключение к тем же брокерам.
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const mqtt = require('mqtt');
    const res = [];
    const check = (name, ok, info) => { res.push(ok); console.log('T58', ok ? 'OK  ' : 'FAIL', name, info || ''); };
    const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await w(500); } return false; };
    function friend(code, host) {
      const topic = 'volna/v1/room/' + code, id = 'friend' + Math.random().toString(36).slice(2, 6), got = [];
      const cs = TG_BROKERS.map((u) => { const c = mqtt.connect(u, { reconnectPeriod: 2000, keepalive: 20, clean: true }); c.on('connect', () => c.subscribe(topic)); c.on('message', (_t, m) => { try { const x = JSON.parse(m); if (x.from !== id) got.push(x); } catch {} }); return c; });
      const send = (m) => { const d = JSON.stringify({ ...m, from: id, name: 'Друг', host, mid: Math.random().toString(36).slice(2) }); cs.forEach((c) => c.connected && c.publish(topic, d)); };
      return { got, send, end: () => cs.forEach((c) => c.end(true)), connected: () => cs.some((c) => c.connected) };
    }
    const code = () => 'T' + Math.random().toString(36).slice(2, 7).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
    await w(20000);
    // ---- A: Пульс — ведущий ----
    const ca = code(); const fa = friend(ca, false);
    await until(() => fa.connected(), 15000);
    await js(`setTab('my')`); await w(1500);
    await js(`document.querySelector('#list .row[data-i="2"]').click()`);
    await until(() => lastState.title && !lastState.paused, 15000);
    const hostTitle = lastState.title;
    await js(`tgStart('${ca}', true)`);
    check('A: Пульс подключился к комнате', await until(async () => (await js('TG.code')) === ca, 20000));
    fa.send({ k: 'hello' });
    check('A: друг получил трек ведущего', await until(() => fa.got.some((m) => m.k === 'state' && m.title === hostTitle && m.host), 15000), hostTitle);
    check('A: Пульс видит друга в комнате', await until(async () => (await js(`Object.values(TG.peers).some(p=>p.name==='Друг')`)) === true, 15000));
    sendCmd('toggle'); await w(1500);
    check('A: друг узнал о паузе', await until(() => fa.got.some((m) => m.k === 'state' && m.paused), 10000));
    sendCmd('toggle');
    fa.send({ k: 'chat', text: 'привет из теста' });
    check('A: чат дошёл до Пульса', await until(async () => (await js(`TG.chat.some(c=>c.text==='привет из теста')`)) === true, 10000));
    await js('tgLeave()'); fa.end(); await w(2000);
    // ---- B: Пульс — гость ----
    const cb = code(); const fb = friend(cb, true);
    await until(() => fb.connected(), 15000);
    let hs = { k: 'state', title: 'МАМБЛ', artist: 'GONE.Fludd', cover: '', pos: 30, paused: false };
    const t0 = Date.now(); const beat = setInterval(() => fb.send({ ...hs, pos: hs.paused ? hs.pos : hs.pos + (Date.now() - t0) / 1000 }), 2000);
    await js(`tgStart('${cb}', false)`);
    check('B: Пульс подключился гостем', await until(async () => (await js('TG.code')) === cb, 20000));
    check('B: друг видит гостя', await until(() => fb.got.some((m) => m.k === 'hello' || m.k === 'ping'), 15000));
    check('B: заиграл трек ведущего', await until(() => /мамбл/i.test(lastState.title || '') && !lastState.paused, 30000), lastState.title);
    const expect = 30 + (Date.now() - t0) / 1000;
    check('B: позиция совпадает с ведущим (±4 с)', await until(() => Math.abs((lastState.position || 0) - (30 + (Date.now() - t0) / 1000)) < 4, 15000), `pos ${Math.round(lastState.position)} ждали ~${Math.round(expect)}`);
    hs = { ...hs, pos: 30 + (Date.now() - t0) / 1000, paused: true };
    check('B: пауза у ведущего — пауза у гостя', await until(() => lastState.paused, 15000));
    hs = { ...hs, paused: false };
    check('B: продолжение у ведущего — играет у гостя', await until(() => !lastState.paused, 15000));
    hs = { k: 'state', title: 'КОД ГИАС', artist: 'GONE.Fludd', cover: '', pos: 10, paused: false };
    check('B: смена трека у ведущего — гость переключился', await until(() => /код гиас/i.test(lastState.title || ''), 30000), lastState.title);
    clearInterval(beat); await js('tgLeave()'); fb.end();
    console.log('T58 ИТОГ', res.every(Boolean) ? 'ВСЁ OK' : 'ЕСТЬ ОШИБКИ', res.filter(Boolean).length + '/' + res.length);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T57) (async () => {
    // Свой плеер: поиск и чарт
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const st = () => `${engine} ${lastState.native ? 'N' : 'V'} «${lastState.title}» — ${lastState.artist} ${Math.round(lastState.position || 0)}/${Math.round(lastState.duration || 0)} ${lastState.paused ? 'paused' : 'playing'} src=${lastState.source}/${lastState.sourceTitle}`;
    await w(20000);
    await js(`setTab('search'); lib.input.value='gone fludd мамбл'; lib.input.dispatchEvent(new Event('input'))`); await w(5000);
    await js(`document.querySelector('#list .row[data-i="0"]').click()`); await w(5000);
    console.log('T57 search:', st());
    await js(`lib.input.value=''; lib.input.dispatchEvent(new Event('input'))`); await w(70000);
    console.log('T57 chart rows:', await js(`document.querySelectorAll('#chartList .row').length`));
    await js(`document.querySelector('#chartList .row[data-chart="1"]').click()`); await w(7000);
    console.log('T57 chart:', st());
    sendCmd('next'); await w(6000); console.log('T57 chart next:', st());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T56) (async () => {
    // Свой плеер: «Моя музыка» → next/prev/seek/пауза → выгрузка страницы ВК → VK Микс (снова плеер ВК)
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const st = () => `${engine} ${lastState.native ? 'N' : 'V'} «${lastState.title}» ${Math.round(lastState.position || 0)}/${Math.round(lastState.duration || 0)} ${lastState.paused ? 'paused' : 'playing'} src=${lastState.source}/${lastState.sourceTitle}`;
    await w(20000);
    console.log('T56 start:', st());
    await js(`setTab('my')`); await w(1500);
    await js(`document.querySelector('#list .row[data-i="3"]').click()`); await w(5000);
    console.log('T56 row3:', st(), 'vkUnloaded', vkUnloaded);
    sendCmd('next'); await w(4000); console.log('T56 next:', st());
    sendCmd('prev'); await w(4000); console.log('T56 prev:', st());
    sendCmd('seek', 60); await w(2000); console.log('T56 seek60:', st());
    sendCmd('toggle'); await w(2000); console.log('T56 toggle:', st());
    sendCmd('toggle'); await w(2000); console.log('T56 toggle:', st());
    await w((+process.env.VKP_UNLOAD_MS || 90000) + 8000);
    console.log('T56 after idle: vkUnloaded', vkUnloaded, 'url', vk.webContents.getURL(), st());
    await js(`$('shufBtn').click()`); await w(4000); console.log('T56 shuffle all:', st());
    await js(`setTab('search')`); await w(1000);
    await js(`$('mixCard').click()`); await w(15000);
    console.log('T56 mix:', st(), 'vkUnloaded', vkUnloaded, 'url', vk.webContents.getURL().slice(0, 60));
    await w(10000); console.log('T56 mix+10s:', st());
    sendCmd('next'); await w(5000); console.log('T56 mix next:', st());
    for (let i = 0; i < 20; i++) sendCmd('next'), await w(700);
    await w(5000); console.log('T56 mix +20 next:', st());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T55) (async () => {
    // «Слушать вместе» по-настоящему: приложение — ведущий (или гость), второй участник — внешний скрипт
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(15000);
    const code = process.env.VKP_T55.length === 6 ? process.env.VKP_T55 : 'TSTA' + Math.floor(Math.random() * 90 + 10);
    console.log('T55 code', code, 'host', process.env.VKP_T55 === '1');
    await js(`tgStart('${code}', ${process.env.VKP_T55 === '1'})`);
    for (let i = 0; i < 12; i++) { await w(5000); console.log('T55 peers', await js(`JSON.stringify(Object.values(TG.peers).map(p=>p.name+(p.host?'*':''))) + ' code=' + TG.code`)); }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T40) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const shot = async (n) => { await js(`document.getElementById('tg').scrollIntoView({block:'center'})`); await w(900); fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG()); };
    await w(15000);
    for (const [W, H] of [[400, 740], [1600, 950]]) {
      win.setBounds({ x: 0, y: 0, width: W, height: H }); await w(1500);
      await js(`setTab('profile')`); await w(4000);
      await shot('tg-idle-' + W);
      await js(`Object.assign(TG,{code:'K7Q2XM',host:true,peers:{a:{name:'Маша',host:false,seen:Date.now()+1e9},b:{name:'Дима',host:false,seen:Date.now()+1e9}},chat:[{name:'Маша',text:'Это что за трек? 🔥'},{name:tgName(),text:'nyway — WORKHARD PLAYHARD',me:true},{name:'Дима',text:'Добавил себе'}]}); renderTg()`);
      await shot('tg-room-' + W);
      await js(`Object.assign(TG,{code:'',peers:{},chat:[]}); renderTg()`);
      await js(`document.getElementById('subCard').scrollIntoView({block:'center'})`); await w(600);
      fs.writeFileSync(path.join(d, 'sub-' + W + '.png'), (await ui.webContents.capturePage()).toPNG());
    }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T39) (async () => {
    // Все вкладки на разных размерах окна: скриншоты + поиск элементов, вылезающих за край окна
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(15000);
    const sizes = [[400, 740], [560, 820], [800, 700], [1100, 620], [1280, 720], [1366, 768], [1600, 900], [1920, 1040], [2560, 1400]];
    for (const [W, H] of sizes) {
      win.setBounds({ x: 0, y: 0, width: W, height: H }); await w(1500);
      for (const t of ['player', 'my', 'search', 'profile']) {
        await js(`setTab('${t}')`); await w(1800);
        const bad = await js(`(()=>{const vw=innerWidth,vh=innerHeight,out=[];document.querySelectorAll('body *').forEach(e=>{if(!e.offsetParent&&getComputedStyle(e).position!=='fixed')return;const r=e.getBoundingClientRect();if(r.width<2||r.height<2)return;if(r.right>vw+1||r.left<-1){let s=e.tagName.toLowerCase()+(e.id?'#'+e.id:'')+(e.className&&typeof e.className==='string'?'.'+e.className.split(' ')[0]:'');out.push(s+'['+Math.round(r.left)+'..'+Math.round(r.right)+']')}});return [...new Set(out)].slice(0,6).join(' ')})()`);
        console.log('T39', W + 'x' + H, t, bad ? 'OVERFLOW ' + bad : 'ok');
        fs.writeFileSync(path.join(d, `r${W}-${t}.png`), (await ui.webContents.capturePage()).toPNG());
      }
    }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T38) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(15000);
    win.setBounds({ x: 0, y: 0, width: Number(process.env.VKP_W) || 1600, height: Number(process.env.VKP_H) || 950 }); await w(2500);
    console.log('T38 rects', await js(`JSON.stringify([...document.querySelectorAll('#playerView, #playerView > *')].map(e=>e.className+':'+Math.round(e.getBoundingClientRect().left)+'-'+Math.round(e.getBoundingClientRect().right)+' cs='+getComputedStyle(e).gridTemplateColumns))`));
    for (const t of ['player', 'profile', 'search', 'my']) { await js(`setTab('${t}')`); await w(4000); fs.writeFileSync(path.join(d, 'wide-' + t + '.png'), (await ui.webContents.capturePage()).toPNG()); }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T37) (async () => {
    // Полная проверка переключений: время до старта нужного трека и «дёрганье» (откат на прошлый трек) после старта
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const norm = (x) => String(x || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]+/gu, '');
    const results = [];
    async function step(name, code, expect, opts = {}) {
      const was = lastState.title;
      const t0 = Date.now();
      const exp = await js(code);
      const want = expect === 'change' ? null : exp;
      const ok = () => !lastState.paused && lastState.title && (want ? norm(lastState.title).startsWith(norm(want).slice(0, 12)) || norm(want).startsWith(norm(lastState.title).slice(0, 12)) : lastState.title !== was);
      while (Date.now() - t0 < 20000 && !ok()) await w(50);
      const ms = Date.now() - t0;
      const got = lastState.title;
      // 4 с наблюдаем: не сменился ли трек сам / не встал ли на паузу
      let flips = 0, last = got;
      for (let i = 0; i < 40; i++) { await w(100); if (lastState.title !== last) { flips++; last = lastState.title; } }
      const pausedAfter = lastState.paused;
      const srcOk = opts.src ? (lastState.sourceTitle || lastState.source || '').includes(opts.src) || lastState.source === opts.src : true;
      const good = ok() && flips === 0 && !pausedAfter && srcOk;
      results.push(`${good ? 'OK  ' : 'FAIL'} ${String(ms).padStart(5)} ms  ${name}  → «${got}»${want ? ' (ждали «' + want + '»)' : ''} src=${lastState.source}/${lastState.sourceTitle || ''}${flips ? ' FLIPS=' + flips : ''}${pausedAfter ? ' PAUSED' : ''}`);
      console.log('T37', results[results.length - 1]);
    }
    const myRow = (i) => `(()=>{setTab('my'); const r=[...document.querySelectorAll('#list .row, .list .row')].filter(x=>x.offsetParent)[${i}]; const t=tracks[r.dataset.i]; r.click(); return t.title})()`;
    const daily = (i) => `(()=>{setTab('search'); const c=document.querySelectorAll('#dailyCards .dcard, #dailyCards .card')[${i}]; $('dailyCards').onclickCard({target:c}); return 'change'})()`;
    await w(22000);
    await js(`setTab('my')`); await w(2500);
    if (process.env.VKP_MIXONLY) {
      for (let k = 0; k < 4; k++) { await step('Моя музыка ' + k, myRow(2 + k)); await step('→ VK Микс ' + k, `(()=>{setTab('my'); $('mixCard').click(); return 'change'})()`, 'change', { src: 'mix' }); }
      console.log('T37 MIX', results.join(' || ')); quitting = true; app.quit(); return;
    }
    if (process.env.VKP_FIRST) console.log('T37 LS', await vk.webContents.executeJavaScript(`JSON.stringify(Object.keys(localStorage).filter(k=>/audio|player|ap_|music|mix|stream/i.test(k)).map(k=>k+'='+String(localStorage.getItem(k)).length+':'+String(localStorage.getItem(k)).slice(0,80)))`).catch((e) => e.message));
    await step('Моя музыка: трек 3', myRow(3));
    await step('Моя музыка → трек 6', myRow(6));
    if (process.env.VKP_FIRST) { console.log('T37 FIRST', results.join(' || ')); quitting = true; app.quit(); return; }
    await step('Следующий', `$('nextBtn').click(); 'change'`, 'change');
    await step('Предыдущий', `$('prevBtn').click(); 'change'`, 'change');
    await step('Моя музыка → Плейлист дня «Для вас»', daily(0), 'change', { src: 'Для вас' });
    await step('Следующий в плейлисте дня', `$('nextBtn').click(); 'change'`, 'change', { src: 'Для вас' });
    await step('Плейлист дня → Моя музыка', myRow(2));
    await step('Моя музыка → VK Микс', `(()=>{setTab('my'); $('mixCard').click(); return 'change'})()`, 'change', { src: 'mix' });
    await step('Следующий в VK Микс', `$('nextBtn').click(); 'change'`, 'change', { src: 'mix' });
    await step('VK Микс → Моя музыка', myRow(4));
    await step('Моя музыка → Чарт', `(()=>{setTab('search'); const r=document.querySelectorAll('#chartList .row')[2]; r.click(); return discoverData.chart[r.dataset.chart].title})()`, 'x', { src: 'chart' });
    await step('Чарт → Плейлист дня «Открытия»', daily(1), 'change', { src: 'Открытия' });
    await step('Плейлист дня → VK Микс', `(()=>{setTab('my'); $('mixCard').click(); return 'change'})()`, 'change', { src: 'mix' });
    await step('VK Микс → Плейлист дня «Для вас»', daily(0), 'change', { src: 'Для вас' });
    await step('Плейлист дня → Моя музыка (последний шаг)', myRow(1));
    // пауза / продолжить
    for (const want of [true, false]) {
      const t0 = Date.now(); await js(`$('playBtn').click()`);
      while (Date.now() - t0 < 5000 && lastState.paused !== want) await w(30);
      results.push(`${lastState.paused === want ? 'OK  ' : 'FAIL'} ${String(Date.now() - t0).padStart(5)} ms  ${want ? 'Пауза' : 'Продолжить'}`);
      await w(1500);
    }
    console.log('T37 RESULTS\n' + results.join('\n'));
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T36) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(22000); await js(`setTab('search')`); await w(3000);
    for (const n of [0, 1]) {
      const was = lastState.title;
      const t0 = Date.now();
      console.log('T36 click', await js(`(()=>{const c=document.querySelectorAll('#dailyCards .dcard, #dailyCards .card')[${n}]; if(!c) return 'none'; $('dailyCards').onclickCard({target:c}); return discoverData.daily[c.dataset.card].title})()`));
      while (Date.now() - t0 < 25000 && (lastState.title === was || lastState.paused)) await w(100);
      console.log('T36 started in', Date.now() - t0, 'ms:', lastState.title, '| src', lastState.sourceTitle);
      await w(3000);
    }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T35) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(20000);
    await js(`setTab('profile')`); await w(8000);
    await js(`renderRecap(); document.querySelector('#recap').scrollIntoView({block:'start'})`); await w(1500);
    console.log('T35 recap', await js(`document.querySelector('#recap').innerText.replace(/\s+/g,' ').slice(0,300)`));
    fs.writeFileSync(path.join(d, 'recap.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T34) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    const shot = async (n, sel) => {
      let rect;
      if (sel) { rect = JSON.parse(await js(`(()=>{const e=document.querySelector('${sel}');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return JSON.stringify({x:Math.round(r.x)-8,y:Math.round(r.y)-8,width:Math.round(r.width)+16,height:Math.round(r.height)+16})})()`)); await w(600);
        rect = JSON.parse(await js(`(()=>{const r=document.querySelector('${sel}').getBoundingClientRect();return JSON.stringify({x:Math.max(0,Math.round(r.x)-8),y:Math.round(r.y)-8,width:Math.round(r.width)+16,height:Math.round(r.height)+16})})()`)); }
      fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage(rect)).toPNG());
    };
    await w(25000);
    await js(`setTab('search')`); await w(1500);
    await js(`lib.input.value='Heronwater'; lib.input.dispatchEvent(new Event('input'))`); await w(10000); console.log('T34 discoverHidden', await js(`$('discover').hidden + ' rows=' + document.querySelectorAll('#list .row, .list .row').length`)); await shot('search');
    await js(`lib.input.value=''; lib.input.dispatchEvent(new Event('input'))`);
    await js(`setTab('my')`); await w(3000); await shot('my');
    await js(`setTab('profile')`); await w(8000);
    await js(`profile.name='Вы'; Object.assign(TG,{code:'K7Q2XM',host:true,peers:{a:{name:'Маша',host:false,seen:Date.now()+1e9},b:{name:'Дима',host:false,seen:Date.now()+1e9}},chat:[{name:'Маша',text:'Это что за трек? 🔥'},{name:'Вы',text:'nyway — WORKHARD PLAYHARD'},{name:'Дима',text:'Добавил себе'}]}); renderTg()`); await w(800);
    await shot('together', '#tg .tg-card');
    await shot('recap', '#recap');
    await js(`Object.assign(TG,{code:'',peers:{},chat:[]}); renderTg()`);
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T33) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const js = (c) => ui.webContents.executeJavaScript(c).catch((e) => 'ERR ' + e.message);
    await w(20000);
    await js(`openArtist('nyway')`); await w(10000);
    console.log('T33 sheet', await js(`$('arSub').textContent + ' | ' + $('arTracks').children.length + ' rows, albums ' + $('arAlbums').children.length`));
    fs.writeFileSync(path.join(d, 't33.png'), (await ui.webContents.capturePage()).toPNG());
    const want = await js(`artistOpen.tracks[2] && artistOpen.tracks[2].title`);
    await js(`$('artistSheet').scrollTop=0`); await w(500); fs.writeFileSync(path.join(d, 't33.png'), (await ui.webContents.capturePage()).toPNG());
    await js(`playArtistAt(2)`);
    const t0 = Date.now(); while (Date.now() - t0 < 20000 && lastState.title !== want) await w(300);
    console.log('T33 vk', await vk.webContents.executeJavaScript(`location.href + ' rows=' + document.querySelectorAll('[data-audio-id]').length + ' first=' + [...document.querySelectorAll('[data-audio-id]')].slice(0,4).map(e=>e.getAttribute('data-audio-id')).join(',')`).catch(e=>e.message), 'want id', await js(`artistOpen.tracks[2].id`));
    console.log('T33 play want', want, 'got', lastState.title, 'src', lastState.sourceTitle, 'in', Date.now() - t0);
    await js(`$('artistBack').click()`); await w(500);
    await js(`document.querySelector('[data-tab="search"]').click()`); await w(1500);
    await js(`lib.input.value='Heronwater'; lib.input.dispatchEvent(new Event('input'))`); await w(9000);
    console.log('T33 hint', await js(`$('artistHint').hidden + ' ' + $('artistHint').innerText.replace(/\s+/g,' ')`));
    fs.writeFileSync(path.join(d, 't33-hint.png'), (await ui.webContents.capturePage()).toPNG());
    quitting = true; app.quit();
  })();
  if (process.env.VKP_T29) (async () => {
    const w = (ms) => new Promise((r) => setTimeout(r, ms));
    const d = path.join(__dirname, 'test-shots'); fs.mkdirSync(d, { recursive: true });
    const shot = async (n) => fs.writeFileSync(path.join(d, n + '.png'), (await ui.webContents.capturePage()).toPNG());
    const js = (c) => ui.webContents.executeJavaScript(c);
    while (!ui || ui.webContents.isLoading()) await w(50);
    await w(1300); await shot('t29-splash');
    await w(9000);
    for (const i of [1, 6]) {
      await js(`document.querySelector('[data-tab=my]').click()`); await w(1500);
      await js(`document.querySelectorAll('#list .row')[${i}].click()`); await w(6000);
      await js(`document.querySelector('[data-tab=player]').click()`); await w(2500);
      console.log('T29 accent', i, lastState.title, await js(`getComputedStyle(document.documentElement).getPropertyValue('--accent')`));
      await shot('t29-player-' + i);
    }
    quitting = true; app.quit();
  })();
  if (process.env.VKP_PROBE) setTimeout(async () => {
    const js = (c) => ui.webContents.executeJavaScript(c);
    const vj = (c) => vk.webContents.executeJavaScript(c);
    await js(`document.querySelector('[data-tab=my]').click()`);
    await new Promise((r) => setTimeout(r, 4000));
    await js(`document.querySelectorAll('.row')[5].click()`);
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 2500));
      if (i === 12) { sendCmd('toggle'); console.log('PROBE >>> pause'); }
      if (i === 18) { sendCmd('toggle'); console.log('PROBE >>> play'); }
      console.log('PROBE', i, JSON.stringify(await vj('window.__volnaDebug()')), 'ui:', JSON.stringify({ p: lastState.position, d: lastState.duration, paused: lastState.paused }));
    }
    quitting = true; app.quit();
  }, 9000);
  if (process.env.VKP_SHOT) setTimeout(async () => {
    const d = path.join(__dirname, 'test-shots'); require('fs').mkdirSync(d, { recursive: true });
    require('fs').writeFileSync(path.join(d, 'login-vk.png'), (await vk.webContents.capturePage()).toPNG());
    require('fs').writeFileSync(path.join(d, 'login-ui.png'), (await ui.webContents.capturePage()).toPNG());
    await ui.webContents.executeJavaScript(`document.getElementById('setBtn').click()`);
    loginMode = false; layout();
    await new Promise((r) => setTimeout(r, 800));
    require('fs').writeFileSync(path.join(d, 'settings.png'), (await ui.webContents.capturePage()).toPNG());
    console.log('SHOTS done'); quitting = true; app.quit();
  }, 25000);
  if (process.env.VKP_TEST) selfTest().catch((e) => console.log('TEST error', e));
});

app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('before-quit', () => { quitting = true; tgLeave(); flushCookies(); });
