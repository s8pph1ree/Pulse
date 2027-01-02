const {
  app, BrowserWindow, WebContentsView, ipcMain, globalShortcut,
  Tray, Menu, nativeImage, Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const ICON = path.join(__dirname, 'assets', 'icon.png');

// Сохраняем настройки плеера. Раздел браузера VK не открываем.
app.setName('SONAR');
// для съёмки роликов: интерфейс в высоком разрешении (кадры ×N)
if (process.env.VKP_SCALE) app.commandLine.appendSwitch('force-device-scale-factor', process.env.VKP_SCALE);
app.setPath('userData', path.join(app.getPath('appData'), 'SONAR'));
// У рабочей версии свой ID в Windows, у тестовой (electron.exe) — другой,
// чтобы иконка на панели задач всегда вела на Волна.exe
const APP_ID = app.isPackaged ? 'ru.volna.player.sonar.beta' : 'ru.volna.player.dev';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);

// Медиа-клавиши обрабатываем сами через globalShortcut, чтобы не было двойных нажатий.
app.commandLine.appendSwitch('disable-features', [
  'HardwareMediaKeyHandling',
  'SpareRendererForSitePerProcess', // не держать запасной процесс «на всякий случай»
  // звук — в основном процессе: иначе служебный аудиопроцесс перезапускается и Windows
  // сбрасывает громкость «SONAR» в микшере громкости
  'AudioServiceOutOfProcess',
  'MediaRouter', 'DialMediaRouteProvider', 'Translate', 'OptimizationHints', 'AutofillServerCommunication',
  'BackForwardCache',
  // с этим расчётом окно после сворачивания/перекрытия оставалось чёрным (интерфейс не перерисовывался)
  'CalculateNativeWinOcclusion',
].join(','));
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win, ui, tray;
require('./radio')(ipcMain, () => ui?.webContents);
let miniPrev = null, wasMax = false;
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

// Local build: no VK WebContents, account partition or authenticated API.
function layout() {
  if (!win || !ui) return;
  const [width, height] = win.getContentSize();
  ui.setBounds({ x: 0, y: 0, width, height });
}
const TRANSPORT = new Set(['toggle', 'next', 'prev', 'seek', 'volume', 'volDelta', 'setShuffle', 'playSearch', 'stop']);
let library = [];
function sendCmd(type, value) {
  if (TRANSPORT.has(type)) ui?.webContents.send('native-cmd', { type, value });
}
ipcMain.on('local-index', (e, rows) => {
  if (e.sender !== ui?.webContents || !Array.isArray(rows)) return;
  library = rows.map(({artist, title}) => ({artist: String(artist), title: String(title)}));
});
require('./catalog')(()=>ui?.webContents,()=>{tgLeave();library=[];onState({paused:true,hasMedia:false})});
ipcMain.handle('hires-art', () => '');
ipcMain.handle('genres-get', () => ({}));
ipcMain.on('engine', () => {});
ipcMain.on('native-state', (_e, st) => { if (st && typeof st === 'object') onState(st); });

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
    title: 'SONAR',
  });
  if (process.platform === 'win32' && app.isPackaged) {
    win.setAppDetails({
      appId: APP_ID,
      appIconPath: process.execPath,
      appIconIndex: 0,
      relaunchCommand: `"${process.execPath}"`,
      relaunchDisplayName: 'SONAR',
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
  ui.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const uiPermissions = ['clipboard-sanitized-write', 'fullscreen'];
  ui.webContents.session.setPermissionRequestHandler((_wc, perm, cb) => cb(uiPermissions.includes(perm)));
  if (process.env.VKP_SHOT || process.env.VKP_TEST || process.env.VKP_T10) ui.webContents.on('console-message', (_e, l, m, line) => console.log('UI:', m, line));
  ui.webContents.on('console-message', e => { if (e.level === 'error') vlog('ui:', e.message?.slice(0,300), e.lineNumber); });
  ui.webContents.session.webRequest.onBeforeRequest({urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']}, (_e, cb) => cb({cancel:!_e.url.startsWith('https:')||!['image','media'].includes(_e.resourceType)}));
  ui.webContents.loadFile(path.join(__dirname, 'ui', 'index.html'));
  // всегда открываемся в базовом размере (400×740) по центру — без самопроизвольного расширения
  ui.webContents.on('did-finish-load', () => ui.webContents.send('boot',{p:100,text:'SONAR'}));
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
  win.contentView.addChildView(ui);
  // Восстановление интерфейса после сбоя.
  let uiHung = null;
  const reviveUi = (why) => {
    library = [];
    vlog('ui revive:', why);

    ui.webContents.once('did-finish-load', () => { layout(); ui.webContents.send('boot', { p:100, text:'Локальный режим' }); });
    ui.webContents.reload();
  };
  ui.webContents.on('render-process-gone', (_e, d) => { if (!quitting) reviveUi('gone ' + d.reason); });
  ui.webContents.on('unresponsive', () => { clearTimeout(uiHung); uiHung = setTimeout(() => reviveUi('unresponsive'), 8000); });
  ui.webContents.on('responsive', () => clearTimeout(uiHung));
  // Звук играет в главном процессе и декодируется в UI-процессе: повышенный приоритет убирает треск под нагрузкой.
  const boost = (pid) => { try { if (pid) require('os').setPriority(pid, require('os').constants.priority.PRIORITY_ABOVE_NORMAL); } catch (e) { vlog('priority', e.message); } };
  boost(process.pid);
  ui.webContents.on('did-finish-load', () => boost(ui.webContents.getOSProcessId()));
  layout();
}

// ---------- Статус в Discord ----------
const { DiscordPresence } = require('./discord');
const DISCORD_ID = (() => { try { return require('./package.json').volnaDiscord || ''; } catch { return ''; } })();
const discord = new DiscordPresence(DISCORD_ID, (m) => vlog(m));
function discordEnabled() { try { return JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).discord === true; } catch { return false; } }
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
  tray.setToolTip('SONAR');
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

// ---------- Журнал для разбора проблем: %APPDATA%\SONAR\volna.log (только на этом компьютере) ----------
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
  const topic = 'sonar/v2/room/' + roomCode;
  const ntfyTopic = 'sonar_v2_room_' + roomCode;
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
  search: q => library.filter(t => (t.artist + ' ' + t.title).toLowerCase().includes(q.toLowerCase())).slice(0, 20),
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

ipcMain.handle('save-card', (_e, dataUrl) => {
  const { nativeImage, clipboard } = require('electron');
  const img = nativeImage.createFromDataURL(dataUrl);
  const d = new Date();
  const file = path.join(app.getPath('pictures'), `SONAR — итоги ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}.png`);
  fs.writeFileSync(file, img.toPNG());
  clipboard.writeImage(img);
  return file;
});
ipcMain.on('open-path', (_e, p) => require('electron').shell.showItemInFolder(p));
ipcMain.on('open-boosty', () => require('electron').shell.openExternal('https://boosty.to/s8pph1re'));
ipcMain.on('account-reload', e=>{if(e.sender===ui?.webContents)e.sender.reload()});
ipcMain.on('cmd', (_e, { type, value }) => {
  if (/add|remove|Current/.test(type)) vlog('cmd', type, value?.id ?? value ?? '');
  sendCmd(type, value);
});
ipcMain.on('win', (_e, action) => {
  if (action === 'minimize') win.minimize();
  if (action === 'maximize') (win.isMaximized() ? win.unmaximize() : win.maximize());
  if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
  if (action === 'close') win.hide();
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
ipcMain.handle('get-version', () => app.getVersion());
ipcMain.handle('get-state', () => lastState);
app.whenReady().then(() => {
  createWindow();
  createTray();
  registerHotkeys();
});
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('before-quit', () => { quitting = true; tgLeave(); });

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
  const url = new URL('download/' + tag + '/SONAR-Setup-' + version + '.exe', base);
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
      if (!/^v\d+\.\d+\.\d+$/.test(j.tag_name)||!newer(j.tag_name, app.getVersion())) return null;
      const asset = (j.assets || []).find((a) => a.name==='SONAR-Setup-'+j.tag_name.slice(1)+'.exe');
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
  const file = path.join(app.getPath('temp'), 'SONAR-Setup-' + info.version + '.exe');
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
// Обновления: проверяем сразу, как интерфейс открылся, и дальше каждые 10 минут — плашка появится без перезапуска
app.whenReady().then(() => {
  const hook = () => { if (!ui) return setTimeout(hook, 300); ui.webContents.on('did-finish-load', () => { if (updateInfo) ui.webContents.send('update', updateInfo); else checkUpdate(); }); };
  hook();
  setTimeout(checkUpdate, 1500); // на случай, если интерфейс загрузился раньше подписки
  setInterval(checkUpdate, 10 * 60000);
});
