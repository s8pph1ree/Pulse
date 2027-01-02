// ---------- Восстановление данных из резервной копии (до любого чтения localStorage) ----------
// Статистику объединяем с копией (по дням/трекам — большее значение), остальное возвращаем, если пропало.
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
(function restoreFromBackup() {
  try {
    const b = player.storeBackup();
    if (!b) return;
    for (const [k, v] of Object.entries(b)) {
      const cur = localStorage.getItem(k);
      if (cur == null) { localStorage.setItem(k, v); continue; }
      if (k === 'stats' && v !== cur) localStorage.setItem(k, JSON.stringify(mergeStats(JSON.parse(cur), JSON.parse(v))));
    }
  } catch (e) { console.warn('restore failed', e && e.message); }
})();
const $ = (id) => document.getElementById(id);
// Обложка по умолчанию — для треков без своей обложки (или если она не загрузилась)
const DEFAULT_COVER = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20viewBox%3D%220%200%2064%2064%22%3E%3Cdefs%3E%3CradialGradient%20id%3D%22b%22%20cx%3D%22.3%22%20cy%3D%22.2%22%20r%3D%221.1%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%233a1b2a%22/%3E%3Cstop%20offset%3D%22.65%22%20stop-color%3D%22%231c1c1e%22/%3E%3C/radialGradient%3E%3ClinearGradient%20id%3D%22n%22%20x1%3D%220%22%20y1%3D%220%22%20x2%3D%221%22%20y2%3D%221%22%3E%3Cstop%20offset%3D%220%22%20stop-color%3D%22%23ff9f43%22/%3E%3Cstop%20offset%3D%22.5%22%20stop-color%3D%22%23fa2d48%22/%3E%3Cstop%20offset%3D%221%22%20stop-color%3D%22%23c86bff%22/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect%20width%3D%2264%22%20height%3D%2264%22%20fill%3D%22url%28%23b%29%22/%3E%3Cg%20transform%3D%22translate%2813.5%2013.5%29%20scale%28.58%29%22%3E%3Cpath%20fill%3D%22url%28%23n%29%22%20d%3D%22M25%2046.5V17.4c0-1.6%201.1-3%202.7-3.3l20-4.1c2-.4%203.8%201.1%203.8%203.1V41a7.5%206.5%200%201%201-4-5.7V22.6l-18.5%203.8v20.1a7.5%206.5%200%201%201-4-5.7%22/%3E%3C/g%3E%3C/svg%3E';

const els = {
  bg: $('bg'), art: $('art'), artWrap: $('artWrap'),
  title: $('title'), artist: $('artist'),
  seek: $('seek'), cur: $('cur'), rem: $('rem'),
  vol: $('vol'), icPlay: $('icPlay'), icPause: $('icPause'),
  pinBtn: $('pinBtn'), tbTitle: $('tbTitle'),
};

// Громкость, которую выставил человек, — помним между запусками и показываем сразу
let savedVolume = null;
try { let v = player.volumeGet(); if (v == null) v = parseFloat(localStorage.getItem('volume')); if (v >= 0 && v <= 1) savedVolume = v; } catch {}
function saveVolume(v) {
  // ВК присылает громкость 4 раза в секунду — пишем, только когда она реально изменилась
  if (savedVolume != null && Math.abs(savedVolume - v) < 0.005) return;
  savedVolume = v;
  try { localStorage.setItem('volume', String(v)); } catch {}
  player.volumeSave(v);
}
let state = { duration: 0, position: 0, paused: true, volume: savedVolume ?? 1 };
let lastSavedTrackAt = 0, lastSavedTrackKey = '';
function saveLastTrack(force) {
  if (!state || !state.title) return;
  const k = `${state.id || ''}|${state.title}|${state.paused}`;
  if (!force && k === lastSavedTrackKey && Date.now() - lastSavedTrackAt < 5000) return;
  lastSavedTrackKey = k;
  lastSavedTrackAt = Date.now();
  try {
    localStorage.setItem('lastTrack', JSON.stringify({
      id: state.id || '', key: state.key || '', title: state.title, artist: state.artist || '',
      artwork: /^https?:/.test(state.artwork || '') ? state.artwork : '',
      position: state.position || 0, duration: state.duration || 0,
      source: state.source || 'list', sourceTitle: state.sourceTitle || '',
    }));
  } catch {}
}
window.addEventListener('beforeunload', () => saveLastTrack(true));
let seeking = false;
let volDragging = false;
let lastArt = '';
let hiRes = { key: '', url: '' };

const fmt = (t) => {
  t = Math.max(0, Math.floor(t || 0));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

// Громкость по «кубической» кривой, как в хороших плеерах: положение ползунка 0..1000 → громкость (p)^3.
// Внизу шкалы шаги очень мелкие — можно сделать почти неслышно; 50% ползунка ≈ 12% громкости.
const posToVol = (p) => Math.round(Math.pow(Math.max(0, Math.min(1000, +p)) / 1000, 3) * 100000) / 100000;
const volToPos = (v) => Math.round(Math.cbrt(Math.max(0, Math.min(1, +v || 0))) * 1000);
function paint(slider) {
  const p = (slider.value - slider.min) / (slider.max - slider.min) * 100;
  slider.style.setProperty('--p', `${p}%`);
}

// После нажатия ▶/⏸ ВК ещё ~1 с плавно затухает и шлёт старое состояние —
// в это время доверяем нажатию, чтобы обложка не дёргалась
let pending = null;
let pendingSrc = null; // { source, title, until }
const holdSource = (source, title) => { pendingSrc = { source, title: title || '', until: Date.now() + 8000 }; showLoader(source === 'mix' ? 'VK Микс' : title); };
function resumeNative() {
  if (typeof myPreloaded === 'undefined') return false;
  // последним играл Микс — продолжаем Микс своим плеером (ВК подберёт новые треки)
  if (state.title && state.source === 'mix') {
    holdSource('mix', 'VK Микс');
    NP.playMix().then((ok) => {
      if (!ok) { pending = null; pendingSrc = null; hideLoader(); toast('Не удалось запустить VK Микс'); }
    });
    return true;
  }
  if (state.title) {
    const i = myPreloaded.findIndex((x) => (state.id && x.id === state.id) || normKey(x) === normKey(state));
    // трека нет в «Моей музыке» (играл из Микса или подборки) — находим его по ID/названию, дальше — «Моя музыка»
    const list = i >= 0 ? myPreloaded : [{ id: state.id || ('name:' + normKey(state)), key: state.key || '', title: state.title, artist: state.artist, cover: state.artwork }, ...myPreloaded];
    if (!NP.play(list, Math.max(0, i), { shuffle: shuffleOn, at: state.position || 0 })) return false;
    pending = { paused: false, until: Date.now() + 1500 }; render({ ...state });
    return true;
  }
  if (myPreloaded.length) {
    const idx = shuffleOn ? Math.floor(Math.random() * myPreloaded.length) : 0;
    if (!NP.play(myPreloaded, idx, { shuffle: shuffleOn, source: shuffleOn ? 'shuffle' : 'list' })) return false;
    pending = { paused: false, until: Date.now() + 1500 }; render({ ...state });
    return true;
  }
  return false;
}
function optimisticToggle() {
  // после запуска на экране трек прошлого раза — продолжаем его своим плеером с того же места
  if (!NP.active && resumeNative()) return;
  pending = { paused: !state.paused, until: Date.now() + 1500 };
  render({ ...state });
  player.cmd('toggle');
}

function render(s, fromVk = false) {
  if (pending) {
    // Держим показанный трек, пока ВК не подтвердит его (или не выйдет время)
    const confirmed = pending.track && tkey(s.title) && (tkey(s.title).startsWith(tkey(pending.track.title).slice(0, 12)) ||
      tkey(pending.track.title).startsWith(tkey(s.title).slice(0, 12)));
    // подтверждением считаем только свежие данные от ВК, а не нашу же перерисовку
    if (Date.now() > pending.until || (fromVk && confirmed)) pending = null;
    else {
      s = { ...s, paused: pending.paused };
      if (pending.track) s = { ...s, ...pending.track, position: 0, duration: 0 };
    }
  }
  // выбранный источник (подборка, чарт, VK Микс) держим, пока ВК не подтвердит, что играет именно он
  if (pendingSrc) {
    if (Date.now() > pendingSrc.until || (fromVk && s.source === pendingSrc.source && (s.sourceTitle || '') === pendingSrc.title)) pendingSrc = null;
    else s = { ...s, source: pendingSrc.source, sourceTitle: pendingSrc.title };
  }
  state = s;

  const setText = (el, v) => { if (el.textContent !== v) el.textContent = v; };
  setText(els.title, s.title || 'Ничего не играет');
  setText(els.artist, s.artist || 'Выберите трек в «Моей музыке»');
  const dt = s.title ? `${s.title} — ${s.artist}` : 'Пульс';
  if (document.title !== dt) document.title = dt;

  // Подменяем мелкую обложку ВК на большую из iTunes, когда она найдётся
  const hk = `${s.artist}|${s.title}`;
  if (s.title && hiRes.key !== hk) {
    hiRes = { key: hk, url: '' };
    player.hiResArt({ title: s.title, artist: s.artist }).then((url) => {
      if (hiRes.key === hk && url) { hiRes.url = url; render(state); }
    });
  }
  if (hiRes.key === hk && hiRes.url) s = { ...s, artwork: hiRes.url };

  if (s.artwork !== lastArt) {
    lastArt = s.artwork;
    swapArtwork(s.artwork);
  }

  els.artWrap.classList.toggle('paused', s.paused);
  els.artWrap.parentElement.classList.toggle('paused', s.paused);
  $('brand').classList.toggle('playing', !s.paused);
  // у SVG нет свойства .hidden — переключаем сам атрибут
  els.icPlay.toggleAttribute('hidden', !s.paused);
  els.icPause.toggleAttribute('hidden', s.paused);

  if (!seeking) {
    els.seek.value = s.duration ? (s.position / s.duration) * 1000 : 0;
    paint(els.seek);
    setText(els.cur, fmt(s.position));
    setText(els.rem, '-' + fmt((s.duration || 0) - (s.position || 0)));
  }
  if (!volDragging && s.volume != null) {
    els.vol.value = volToPos(s.volume);
    paint(els.vol);
    saveVolume(s.volume);
  }
}

els.art.addEventListener('load', () => els.art.classList.add('loaded'));
els.art.addEventListener('error', () => els.art.classList.remove('loaded'));

// Кнопки
$('playBtn').onclick = optimisticToggle;
$('nextBtn').onclick = () => player.cmd('next');
$('prevBtn').onclick = () => player.cmd('prev');
$('minBtn').onclick = () => player.win('minimize');
$('closeBtn').onclick = () => player.win('close');
$('pinBtn').onclick = () => player.win('pin');

// Перемотка
els.seek.addEventListener('input', () => {
  seeking = true;
  paint(els.seek);
  const t = (els.seek.value / 1000) * (state.duration || 0);
  els.cur.textContent = fmt(t);
  els.rem.textContent = '-' + fmt((state.duration || 0) - t);
});
els.seek.addEventListener('change', () => {
  const t = (els.seek.value / 1000) * (state.duration || 0);
  player.cmd('seek', t);
  setTimeout(() => { seeking = false; }, 300);
});

// Громкость
els.vol.addEventListener('input', () => {
  volDragging = true;
  paint(els.vol);
  player.cmd('volume', posToVol(els.vol.value));
  saveVolume(posToVol(els.vol.value));
});
els.vol.addEventListener('change', () => setTimeout(() => { volDragging = false; }, 300));


// Пробел, стрелки внутри окна
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space') { e.preventDefault(); $('playBtn').click(); }
  if (e.code === 'ArrowRight') player.cmd('next');
  if (e.code === 'ArrowLeft') player.cmd('prev');
  if (e.code === 'ArrowUp') player.cmd('volDelta', 0.05);
  if (e.code === 'ArrowDown') player.cmd('volDelta', -0.05);
});

// ---------- Вкладки, списки, поиск ----------
const lib = {
  view: $('library'), list: $('list'), empty: $('empty'), title: $('listTitle'),
  searchBox: $('searchBox'), input: $('searchInput'),
  mini: $('mini'), miniArt: $('miniArt'), miniTitle: $('miniTitle'), miniArtist: $('miniArtist'),
};
let tab = 'player';
let staggerNext = false;
// Перезапуск анимации появления у элемента
function animateIn(el) {
  if (!el) return;
  el.classList.remove('view-in');
  void el.offsetWidth;
  el.classList.add('view-in');
}
let tracks = [];
let lastQuery = '';

function setTab(name) {
  tab = name;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $('playerView').hidden = name !== 'player';
  lib.view.hidden = name === 'player' || name === 'profile';
  $('profileView').hidden = name !== 'profile';
  animateIn(name === 'player' ? $('playerView') : name === 'profile' ? $('profileView') : lib.view);
  if (name === 'profile') { renderProfile(); renderSub(); player.cmd('profile'); loadFullMyInBackground(); refreshFriends(); }
  if (name !== 'player' && name !== 'profile') { lib.title.classList.remove('swap'); void lib.title.offsetWidth; lib.title.classList.add('swap'); }
  staggerNext = true;
  updateMini();
  try { renderRecent(); } catch { $('recentBox').hidden = true; } // список объявлен ниже — при самом первом вызове ещё пуст
  if (name === 'my') {
    lib.title.textContent = 'Моя музыка';
    lib.searchBox.hidden = true;
    $('sortBar').hidden = false;
    $('playActions').hidden = true;
    $('mixCard').hidden = false;
    showList(myPreloaded, 'Загрузка…');
    player.cmd('view', 'my');
    // Если кэш пуст и API ещё грузится после старта — мягко перезапросим пару раз
    let tries = 0;
    clearInterval(window.__myRetry);
    window.__myRetry = setInterval(() => {
      if (tab !== 'my' || apiListSeen || tracks.length || ++tries > 5) return clearInterval(window.__myRetry);
      player.cmd('view', 'my');
    }, 1500);
  }
  if (name === 'search') {
    lib.title.textContent = 'Поиск';
    lib.searchBox.hidden = false;
    $('sortBar').hidden = true;
    $('playActions').hidden = true;
    $('mixCard').hidden = true;
    showList([], lastQuery ? 'Загрузка…' : 'Найдите любимую музыку');
    lib.input.focus();
    if (lastQuery) player.cmd('search', lastQuery);
  }
  lib.view.scrollTop = 0;
  updateDiscover(); // подборки — после того как вкладка настроена
}
document.querySelectorAll('.tab').forEach((b) => (b.onclick = () => setTab(b.dataset.tab)));

const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const tkey = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
function isPlaying(t) {
  // свой плеер знает точный трек — отмечаем только его, а не все копии с тем же названием
  const c = NP.active && NP.current();
  if (c && /^aid:/.test(t.id || '') && (/^aid:/.test(c.id) || c.vkId)) return t.id === c.id || t.id === c.vkId;
  const a = tkey(state.title), b = tkey(t.title);
  return !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a));
}

// ---------- Сортировка «Моей музыки» ----------
// ВК отдаёт треки в порядке добавления (новые сверху) — это и есть исходный порядок.
const SORTS = [
  { id: 'new', label: 'По дате добавления (новые)' },
  { id: 'old', label: 'По дате добавления (старые)' },
  null,
  { id: 'title', label: 'По названию' },
  { id: 'artist', label: 'По исполнителю' },
  { id: 'dur', label: 'По длительности' },
];
let sortId = 'new';
try { sortId = localStorage.getItem('sort') || 'new'; } catch {}
const secs = (d) => { const p = String(d || '').split(':').map(Number); return p.reduce((a, x) => a * 60 + (x || 0), 0); };
const coll = new Intl.Collator('ru', { sensitivity: 'base', numeric: true });

function sorted(list) {
  const l = list.map((t, i) => ({ ...t, _i: i }));
  switch (sortId) {
    case 'old': return l.sort((a, b) => (a.aid || 0) - (b.aid || 0) || b._i - a._i);
    case 'title': return l.sort((a, b) => coll.compare(a.title, b.title));
    case 'artist': return l.sort((a, b) => coll.compare(a.artist, b.artist) || coll.compare(a.title, b.title));
    case 'dur': return l.sort((a, b) => secs(b.duration) - secs(a.duration));
    default: return l.sort((a, b) => (b.aid || 0) - (a.aid || 0) || a._i - b._i); // новые сверху
  }
}

function renderSortMenu() {
  $('sortLabel').textContent = SORTS.find((s) => s && s.id === sortId).label;
  $('sortMenu').innerHTML = SORTS.map((s) => s
    ? `<button class="sort-opt${s.id === sortId ? ' on' : ''}" data-sort="${s.id}">${s.label}<span class="check">✓</span></button>`
    : '<div class="sort-sep"></div>').join('');
}
function toggleSortMenu(open) {
  const bar = $('sortBar'), menu = $('sortMenu');
  open = open ?? !bar.classList.contains('open');
  if (!open && menu.hidden) return;
  bar.classList.toggle('open', open);
  if (open) { menu.classList.remove('closing'); menu.hidden = false; return; }
  menu.classList.add('closing');
  setTimeout(() => { menu.hidden = true; menu.classList.remove('closing'); }, 160);
}
$('sortBtn').onclick = (e) => { e.stopPropagation(); renderSortMenu(); toggleSortMenu(); };
$('sortMenu').onclick = (e) => {
  const b = e.target.closest('[data-sort]');
  if (!b) return;
  sortId = b.dataset.sort;
  try { localStorage.setItem('sort', sortId); } catch {}
  renderSortMenu();
  toggleSortMenu(false);
  showList(rawTracks);
  lib.view.scrollTop = 0;
};
document.addEventListener('click', () => toggleSortMenu(false));
renderSortMenu();

let rawTracks = [];
function showList(list, emptyText) {
  rawTracks = list;
  if (tab === 'my') list = sorted(list);
  tracks = list;
  lib.list.classList.toggle('stagger', staggerNext && list.length > 0);
  if (list.length) staggerNext = false;
  lib.empty.textContent = emptyText || 'Ничего не найдено';
  lib.empty.hidden = list.length > 0;
  lib.list.innerHTML = list.map((t, i) => `
    <div class="row${isPlaying(t) ? ' playing' : ''}${state.paused ? ' paused' : ''}" data-i="${i}" style="--d:${Math.min(i, 14)}">
      <div class="row-art"><img src="${esc(t.cover || DEFAULT_COVER)}" loading="lazy" decoding="async" alt=""><div class="eq"><i></i><i></i><i></i></div></div>
      <div class="row-text"><div class="row-title">${esc(t.title)}</div><div class="row-artist">${esc(t.artist)}</div></div>
      ${tab === 'search' ? `<button class="add-btn${addedIds.has(t.id) ? ' done' : ''}" data-add="${i}" title="Добавить в мою музыку">${addedIds.has(t.id) ? CHECK_SVG : PLUS_SVG}</button>`
        : `<div class="row-dur">${esc(t.duration)}</div>${tab === 'my' && !t.temp ? `<button class="add-btn done mine" data-add="${i}" title="Убрать из моей музыки"><span class="ic-check">${CHECK_SVG}</span><span class="ic-minus">${MINUS_SVG}</span></button>` : ''}`}
    </div>`).join('');
}

function refreshPlayingMarks() {
  lib.list.querySelectorAll('.row').forEach((r) => {
    const t = tracks[r.dataset.i];
    r.classList.toggle('playing', !!t && isPlaying(t));
    r.classList.toggle('paused', state.paused);
  });
}

// ---------- Добавление в «Мою музыку» ----------
const MINUS_SVG = '<svg viewBox="0 0 24 24"><path d="M6 12h12" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"/></svg>';
const PLUS_SVG = '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>';
const CHECK_SVG = '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const addedIds = new Set();
lib.list.addEventListener('click', (e) => {
  const b = e.target.closest('.add-btn');
  if (!b) return;
  e.stopPropagation();
  const t = tracks[b.dataset.add];
  if (!t || b.classList.contains('busy')) return;
  b.classList.add('busy');
  // удаление: сразу прячем строку (вернём, если ВК откажет); передаём номер записи и название
  if (b.classList.contains('done')) {
    if (tab === 'my') {
      const k = normKey(t);
      myOverlay.removes.set(k, Date.now());
      const row = b.closest('.row');
      if (row) { row.style.transition = 'opacity .2s, transform .2s'; row.style.opacity = '0'; row.style.transform = 'translateX(30px)'; }
      setTimeout(() => { myPreloaded = (myPreloaded || []).filter((x) => normKey(x) !== k); if (tab === 'my') showList(myPreloaded); }, 200);
      pendingRemove.set(t.id, t);
    }
    // у временной записи (ещё не подтверждённой ВК) номер ненастоящий — не передаём его
    player.cmd('remove', { id: t.id, aid: t.temp ? 0 : t.aid, title: t.title, artist: t.artist });
  } else player.cmd('add', { id: t.id, key: t.key, title: t.title, artist: t.artist });
}, true);
player.onAdded(({ id, status }) => {
  if (id === '__current') return;
  const i = tracks.findIndex((t) => t.id === id);
  const b = i >= 0 ? lib.list.querySelector(`.add-btn[data-add="${i}"]`) : null;
  if (status === 'added' || status === 'already') {
    addedIds.add(id);
    if (b) { b.classList.remove('busy', 'pop'); void b.offsetWidth; b.classList.add('done', 'pop'); b.innerHTML = CHECK_SVG; b.title = 'Убрать из моей музыки'; }
    toast(status === 'added' ? 'Добавлено в «Мою музыку»' : 'Уже в «Моей музыке»');
  } else if (status === 'removed' || status === 'not-owned') {
    addedIds.delete(id);
    if (b) { b.classList.remove('busy', 'done', 'pop'); void b.offsetWidth; b.classList.add('pop'); b.innerHTML = PLUS_SVG; b.title = 'Добавить в мою музыку'; }
    toast('Убрано из «Моей музыки»');
  } else {
    if (b) b.classList.remove('busy');
    toast(status === 'login' ? 'Войдите в ВК, чтобы сохранить трек' : 'Не получилось изменить список — попробуйте ещё раз');
  }
});

// Всплывающая подсказка в стиле iOS
function toast(text) {
  let el = document.getElementById('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; el.className = 'toast'; document.body.appendChild(el); }
  el.textContent = text;
  el.classList.remove('show'); void el.offsetWidth; el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show'), 1800);
}

lib.list.addEventListener('click', (e) => {
  const row = e.target.closest('.row');
  if (!row) return;
  const t = tracks[row.dataset.i];
  if (!t) return;
  // Трек «текущий», но плеер ВК ещё не создан (после перезапуска) — запускаем его как новый
  if (isPlaying(t) && state.hasMedia) { optimisticToggle(); return; }
  // Сразу показываем выбранный трек, не дожидаясь, пока ВК его загрузит
  pending = { paused: false, until: Date.now() + 8000, track: { title: t.title, artist: t.artist, artwork: t.cover || state.artwork } };
  render({ ...state });
  updateMini();
  refreshPlayingMarks();
  NP.play(tracks, +row.dataset.i, { shuffle: shuffleOn, source: shuffleOn ? 'shuffle' : 'list', sourceTitle: '' });
});

// «Моя музыка» с прошлого запуска — показываем сразу, свежая подгружается в фоне
let myPreloaded = [];
try { myPreloaded = JSON.parse(localStorage.getItem('myCache') || '[]'); } catch {}
let cacheSaveTimer = null;
let apiListSeen = false, lastShownKey = '';
player.onList(({ view, tracks: list, api, query, error }) => {
  if (api) apiListSeen = true;
  if (view === 'my' && list.length) {
    // ВК может прислать ещё не обновлённый список — накладываем твои изменения поверх
    lastRawMy = list;
    list = applyMyOverlay(list);
    myPreloaded = list;
    clearTimeout(cacheSaveTimer);
    cacheSaveTimer = setTimeout(() => { try { localStorage.setItem('myCache', JSON.stringify(list.slice(0, 1000))); } catch {} }, 2000);
  }
  if (tab === 'player') return;
  if (tab === 'search' && (!lastQuery || (query != null && query !== lib.input.value.trim()))) return;
  if (view !== tab) return;
  // не перерисовываем, если список не изменился — иначе кнопки пересоздаются под курсором и клики теряются
  const key = JSON.stringify([query, error, list.map((t) => t.id)]);
  if (key === lastShownKey) return;
  lastShownKey = key;
  showList(list, error === 'login' ? 'Войдите в ВК, чтобы искать треки' : error === 'search' ? 'Поиск ВК недоступен. Попробуйте ещё раз.' : undefined);
});

// Изменения «Моей музыки», которые ВК ещё не подтвердил свежим списком
let lastRawMy = [];
const myOverlay = { adds: [], removes: new Map() }; // adds: треки; removes: key -> время
function applyMyOverlay(list) {
  const now = Date.now();
  // устаревшие (5 минут) — забываем
  myOverlay.adds = myOverlay.adds.filter((t) => now - t.temp < 300000);
  for (const [k, at] of myOverlay.removes) if (now - at > 300000) myOverlay.removes.delete(k);
  const keys = new Set(list.map(normKey));
  // добавленные: если ВК уже вернул трек — подтверждено, иначе показываем сверху
  myOverlay.adds = myOverlay.adds.filter((t) => !keys.has(normKey(t)));
  const out = list.filter((t) => !myOverlay.removes.has(normKey(t)));
  return [...myOverlay.adds, ...out];
}
// полный свежий список после перезагрузки страницы ВК: убранных в нём уже нет — снимаем пометки
function confirmRemovals(list) {
  const keys = new Set(list.map(normKey));
  for (const k of [...myOverlay.removes.keys()]) if (!keys.has(k)) myOverlay.removes.delete(k);
}

let searchTimer = null;
lib.input.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    lastQuery = lib.input.value.trim();
    lastShownKey = '';
    if (lastQuery) { showList([], 'Поиск…'); player.cmd('search', lastQuery); player.cmd('artistHint', lastQuery); }
    else showList([], 'Найдите любимую музыку');
    if (!lastQuery) $('artistHint').hidden = true;
    updateDiscover();
  }, 220);
});
lib.input.addEventListener('keydown', (e) => e.stopPropagation()); // пробел/стрелки — для текста

// Колёсико в списке прокручивает список, а не меняет громкость
lib.view.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });

function updateMini() {
  const show = tab !== 'player' && !!state.title;
  if (show && lib.mini.hidden) { lib.mini.classList.remove('show'); void lib.mini.offsetWidth; lib.mini.classList.add('show'); }
  lib.mini.hidden = !show;
  lib.view.style.paddingBottom = show ? '80px' : '20px';
  if (!show) return;
  lib.miniTitle.textContent = state.title;
  lib.miniArtist.textContent = (state.title && state.source === 'mix' ? 'VK Микс · ' : '') + (state.artist || '');
  const mini = state.artwork || DEFAULT_COVER;
  if (lib.miniArt.getAttribute('src') !== mini) lib.miniArt.src = mini;
  $('miniIcPlay').toggleAttribute('hidden', !state.paused);
  $('miniIcPause').toggleAttribute('hidden', state.paused);
}
lib.mini.onclick = () => setTab('player');
$('miniPlay').onclick = (e) => { e.stopPropagation(); optimisticToggle(); updateMini(); };
$('miniNext').onclick = (e) => { e.stopPropagation(); player.cmd('next'); };
$('miniPrev').onclick = (e) => { e.stopPropagation(); player.cmd('prev'); };

let marksKey = '';
player.onState((s) => {
  render(s, true);
  saveLastTrack(false);
  updateMini();
  const k = state.title + '|' + state.paused;
  if (k !== marksKey) { marksKey = k; refreshPlayingMarks(); }
});
player.onPageStatus((message,canRetry,review)=>{
  $('retryPage').hidden=!canRetry;
  $('retryPage').textContent=review?'Войти заново':'Повторить';
  $('pageIssueText').textContent=message;
  $('pageIssue').hidden=!message;
  if(message) document.getElementById('splash')?.remove();
});
$('dismissPageIssue').onclick=()=>$('pageIssue').hidden=true;
$('retryPage').onclick=()=>player.retryPage();
player.onVkVisible(({ shown, loginMode }) => {
  document.body.classList.toggle('vk-shown', shown);
  $('backApp').hidden = !shown; // из сайта ВК всегда можно вернуться в приложение
  els.tbTitle.textContent = '';
});
player.onPinned((on) => els.pinBtn.classList.toggle('on', on));
player.getState().then((s) => {
  if (s && s.title) { render(s); return; }
  try {
    const saved = JSON.parse(localStorage.getItem('lastTrack') || 'null');
    if (saved && saved.title) {
      render({ ...saved, paused: true, hasMedia: false, volume: savedVolume ?? 1 });
      updateMini();
    }
  } catch {}
});

paint(els.seek);
paint(els.vol);

// ---------- Настройка горячих клавиш ----------
const HK_NAMES = { toggle: 'Пауза / Играть', next: 'Следующий трек', prev: 'Предыдущий трек', volUp: 'Громче', volDown: 'Тише' };
const KEY_NAMES = { CommandOrControl: 'Ctrl', Alt: 'Alt', Shift: 'Shift', Super: 'Win', Space: 'Пробел',
  Left: '←', Right: '→', Up: '↑', Down: '↓', MediaPlayPause: '⏯', MediaNextTrack: '⏭', MediaPreviousTrack: '⏮',
  Mouse1: 'ЛКМ', Mouse2: 'ПКМ', Mouse3: 'Колёсико', Mouse4: 'Мышь «назад»', Mouse5: 'Мышь «вперёд»', CapsLock: 'Caps Lock',
  numadd: 'Num +', numsub: 'Num −', nummult: 'Num *', numdiv: 'Num /', numdec: 'Num .' };
const pretty = (acc) => (acc ? acc.split('+').map((k) => KEY_NAMES[k] || k).join(' + ') : 'Выкл');
let hk = null;
let recording = null;

function renderHotkeys() {
  $('hkList').innerHTML = Object.keys(HK_NAMES).map((a) => {
    const st = hk.status[a];
    const warn = st === 'busy' ? '<small>Занято другой программой</small>' : st === 'bad' ? '<small>Недопустимое сочетание</small>' : '';
    const rec = recording === a;
    return `<div class="hk-row"><div class="hk-label">${HK_NAMES[a]}${warn}</div>
      <button class="hk-key${rec ? ' rec' : ''}${!hk.keys[a] && !rec ? ' off' : ''}" data-a="${a}">${rec ? 'Нажмите…' : pretty(hk.keys[a])}</button></div>`;
  }).join('');
}

function stopRecording() {
  if (!recording) return;
  recording = null;
  player.hotkeysPause(false);
  renderHotkeys();
}

// Нажатие -> формат Electron (Accelerator). Подходит почти любая клавиша, модификаторы не обязательны.
const CODE_KEYS = { ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', Space: 'Space', Tab: 'Tab',
  Enter: 'Return', NumpadEnter: 'Return', CapsLock: 'Capslock', NumLock: 'Numlock', ScrollLock: 'Scrolllock', PrintScreen: 'PrintScreen',
  Insert: 'Insert', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  Semicolon: ';', Equal: '=', Comma: ',', Minus: '-', Period: '.', Slash: '/', Backquote: '`', BracketLeft: '[', Backslash: '\\', BracketRight: ']', Quote: "'",
  NumpadAdd: 'numadd', NumpadSubtract: 'numsub', NumpadMultiply: 'nummult', NumpadDivide: 'numdiv', NumpadDecimal: 'numdec',
  MediaPlayPause: 'MediaPlayPause', MediaTrackNext: 'MediaNextTrack', MediaTrackPrevious: 'MediaPreviousTrack', MediaStop: 'MediaStop',
  AudioVolumeUp: 'VolumeUp', AudioVolumeDown: 'VolumeDown', AudioVolumeMute: 'VolumeMute' };
function mods(e) {
  const m = [];
  if (e.ctrlKey) m.push('CommandOrControl');
  if (e.altKey) m.push('Alt');
  if (e.shiftKey) m.push('Shift');
  if (e.metaKey) m.push('Super');
  return m;
}
function toAccel(e) {
  let key = CODE_KEYS[e.code] || CODE_KEYS[e.key];
  if (!key) {
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
    else if (/^F\d{1,2}$/.test(e.code)) key = e.code;
    else if (/^Numpad\d$/.test(e.code)) key = 'num' + e.code.slice(6);
    else return null; // пока нажат только модификатор
  }
  return [...mods(e), key].join('+');
}
async function saveRecorded(acc) {
  const action = recording;
  recording = null;
  hk = await player.hotkeysSet(action, acc);
  player.hotkeysPause(false);
  renderHotkeys();
}
window.addEventListener('keydown', (e) => {
  if (!recording) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const plain = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
  if (plain && e.key === 'Escape') return stopRecording();
  if (plain && (e.key === 'Backspace' || e.key === 'Delete')) return saveRecorded('');
  const acc = toAccel(e);
  if (acc) saveRecorded(acc);
}, true);
// Кнопки мыши: колёсико (1), «назад» (3), «вперёд» (4); левая/правая — только с модификатором
const MOUSE_N = { 0: 1, 2: 2, 1: 3, 3: 4, 4: 5 };
window.addEventListener('mousedown', (e) => {
  if (!recording || e.target.closest('.hk-key.rec')) return;
  const m = mods(e);
  if ((e.button === 0 || e.button === 2) && !m.length) return stopRecording();
  if (!(e.button in MOUSE_N)) return;
  e.preventDefault(); e.stopImmediatePropagation();
  saveRecorded([...m, 'Mouse' + MOUSE_N[e.button]].join('+'));
}, true);
window.addEventListener('mouseup', (e) => { if (e.button === 3 || e.button === 4) e.preventDefault(); }, true);

$('hkList').addEventListener('click', (e) => {
  const b = e.target.closest('.hk-key');
  if (!b || recording) return;
  recording = b.dataset.a;
  player.hotkeysPause(true);
  renderHotkeys();
});
$('hkReset').onclick = async () => { stopRecording(); hk = await player.hotkeysSet('*reset'); renderHotkeys(); };

let openSettings = async function () {
  hk = await player.hotkeysGet();
  renderHotkeys();
  $('settings').hidden = false;
}
function closeSettings() {
  stopRecording();
  const sh = $('settings');
  if (sh.hidden) return;
  sh.classList.add('closing');
  setTimeout(() => { sh.hidden = true; sh.classList.remove('closing'); }, 240);
}
$('setBtn').onclick = () => ($('settings').hidden ? openSettings() : closeSettings());
$('setDone').onclick = closeSettings;

// ---------- Случайный порядок: переключатель + «Перемешать» ----------
let shuffleOn = false;
try { shuffleOn = localStorage.getItem('shuffle') === '1'; } catch {}
function setShuffle(on) {
  shuffleOn = on;
  try { localStorage.setItem('shuffle', on ? '1' : '0'); } catch {}
  $('shufBtn2').classList.toggle('on', on);
  $('shufBtn2').title = on ? 'Случайный порядок: включён' : 'Случайный порядок: выключен';
  player.cmd('setShuffle', on);
}
setShuffle(shuffleOn);
// Кнопка на плеере — только включает/выключает режим
$('shufBtn2').onclick = () => setShuffle(!shuffleOn);
// «Перемешать» в «Моей музыке» — включает режим и сразу ставит случайный трек
$('shufBtn').onclick = () => {
  setShuffle(true);
  pending = { paused: false, until: Date.now() + 3000 };
  render({ ...state });
  const all = myPreloaded.length ? myPreloaded : tracks;
  if (!all.length) { pending = null; toast('Сначала дождитесь загрузки «Моей музыки»'); return; }
  NP.play(all, Math.floor(Math.random() * all.length), { shuffle: true, source: 'shuffle' });
};
$('playAllBtn').onclick = () => {
  setShuffle(false);
  const first = lib.list.querySelector('.row[data-i="0"]');
  if (first) first.click();
};

// ---------- Версия ----------
player.getVersion().then((v) => { $('appVersion').textContent = 'Версия ' + v; });

// ---------- Экран загрузки ----------
const splash = $('splash');
player.onBoot(({ p, text }) => {
  if (!document.getElementById('splash')) return; // заставка уже закрыта
  $('splashFill').style.width = p + '%';
  if (text) $('splashText').textContent = text;
  // Есть сохранённая «Моя музыка» — открываем интерфейс, как только страница ВК загрузилась
  if (p >= 45 && p < 100 && myPreloaded.length) { p = 100; $('splashFill').style.width = '100%'; }
  if (p >= 100) player.cmd('setShuffle', shuffleOn);
  // Передаём сохранённую громкость в ВК сразу, как страница готова
  if (p >= 100 && savedVolume != null) player.cmd('volume', savedVolume);
  if (p >= 100) setTimeout(() => {
    splash.classList.add('done');
    setTimeout(() => splash.remove(), 600);
  }, 450);
});
setTimeout(() => { if (document.body.contains(splash)) $('splashFill').style.width = '8%'; }, 50);

// ---------- VK Микс ----------
$('mixCard').onclick = () => {
  // Микс уже играет — карточка работает как пауза/продолжить
  if (state.source === 'mix' && state.title) { optimisticToggle(); renderSource(); return; }
  setShuffle(false);
  pending = { paused: false, until: Date.now() + 4000 };
  render({ ...state });
  holdSource('mix', 'VK Микс');
  NP.playMix().then((ok) => {
    if (!ok) {
      pending = null; pendingSrc = null; hideLoader();
      toast('Не удалось включить VK Микс — попробуйте ещё раз');
    }
  });
};

// ---------- Источник воспроизведения: VK Микс / случайный порядок ----------
let renderSource = function () {
  const b = $('srcBadge');
  const src = state.title ? state.source : null;
  const show = src === 'mix' || src === 'shuffle';
  b.hidden = !show;
  b.classList.toggle('shuffle', src === 'shuffle');
  $('srcText').textContent = src === 'mix' ? 'VK Микс' : 'Случайный порядок';
  const mixOn = src === 'mix';
  $('mixCard').classList.toggle('active', mixOn);
  $('mixCard').classList.toggle('paused', mixOn && state.paused);
  // ▶ когда Микс выключен или на паузе, ⏸ когда играет
  const playing = mixOn && !state.paused;
  $('mixIcPlay').toggleAttribute('hidden', playing);
  $('mixIcPause').toggleAttribute('hidden', !playing);
  $('mixPlay').title = playing ? 'Пауза' : mixOn ? 'Продолжить' : 'Включить VK Микс';
  $('mixSub').textContent = src === 'mix' ? (state.paused ? 'На паузе' : 'Сейчас играет') : 'Бесконечный поток под ваш вкус';
  const ma = $('miniArtist');
  const want = (src === 'mix' ? 'VK Микс · ' : '') + (state.artist || '');
  if (ma.textContent !== want) ma.textContent = want;
}

// ---------- «+» на экране плеера: текущий трек в «Мою музыку» ----------
// после нажатия «+»/«✓» держим результат 3 с — запоздавшие сообщения от ВК (отправленные ещё до
// добавления) больше не переключают кнопку туда-обратно
let ownedHold = null;
function renderOwned() {
  const b = $('addBtn2');
  b.hidden = !state.title;
  const on = ownedHold && Date.now() < ownedHold.until ? ownedHold.value : state.owned === true;
  if (b.classList.contains('done') !== on) {
    b.classList.toggle('done', on);
    b.innerHTML = on ? CHECK_SVG : PLUS_SVG;
    b.title = on ? 'Убрать из моей музыки' : 'Добавить в мою музыку';
  }
}
$('addBtn2').onclick = () => {
  const b = $('addBtn2');
  if (b.classList.contains('busy')) return;
  b.classList.add('busy');
  const rm = b.classList.contains('done');
  const c = (NP.active && NP.current()) || (state.title ? { vkId: state.id || '', id: state.id || '', key: state.key || '', title: state.title, artist: state.artist } : null);
  if (!c) { b.classList.remove('busy'); return; }
  const mine = (myPreloaded || []).find((x) => normKey(x) === normKey(c));
  const id = (rm && mine ? mine.id : (c.vkId || c.id || ''));
  player.cmd(rm ? 'remove' : 'add', { id, title: c.title, artist: c.artist, key: c.key || '', aid: rm && mine ? mine.aid : undefined, current: true });
};
player.onAdded(({ id, status }) => {
  if (id !== '__current') return;
  if (status === 'added' || status === 'already') ownedHold = { value: true, until: Date.now() + 3000 };
  else if (status === 'removed' || status === 'not-owned') ownedHold = { value: false, until: Date.now() + 3000 };
  const b = $('addBtn2');
  b.classList.remove('busy');
  if (status === 'added' || status === 'already') {
    b.classList.add('done', 'pop'); b.innerHTML = CHECK_SVG; b.title = 'Убрать из моей музыки';
    toast(status === 'added' ? 'Добавлено в «Мою музыку»' : 'Уже в «Моей музыке»');
  } else if (status === 'removed' || status === 'not-owned') {
    b.classList.remove('done'); b.innerHTML = PLUS_SVG; b.title = 'Добавить в мою музыку';
    toast('Убрано из «Моей музыки»');
  } else toast(status === 'login' ? 'Войдите в ВК, чтобы сохранить трек' : 'Не получилось — попробуйте ещё раз');
});
player.onState(() => { renderSource(); renderOwned(); });

// ---------- Мгновенный показ следующего трека (до ответа ВК) ----------
player.onOptimistic((t) => {
  pending = { paused: false, until: Date.now() + 6000, track: { title: t.title, artist: t.artist, artwork: t.artwork || state.artwork } };
  render({ ...state });
  updateMini();
  refreshPlayingMarks();
});
// VK Микс: решение «запустить или пауза» принимаем ДО мгновенной подсветки карточки
const _mixClick = $('mixCard').onclick;
$('mixCard').onclick = () => {
  const alreadyMix = state.source === 'mix' && state.title;
  _mixClick();
  if (!alreadyMix) { holdSource('mix', 'VK Микс'); render({ ...state }); renderSource(); }
};

// Ползунок сразу показывает сохранённую громкость, а не «полную»
if (savedVolume != null) { els.vol.value = volToPos(savedVolume); paint(els.vol); }

// Обложка не загрузилась — подставляем обложку с нотой (в списках и мини-плеере)
document.addEventListener('error', (e) => {
  const img = e.target;
  if (img.tagName === 'IMG' && img.id !== 'art' && img.getAttribute('src') !== DEFAULT_COVER) img.src = DEFAULT_COVER;
}, true);

// ===================== Поиск: плейлисты дня и чарт =====================
let discoverData = { chart: [], daily: [], at: 0 };
try { discoverData = JSON.parse(localStorage.getItem('discover') || 'null') || discoverData; } catch {}
let discoverAsked = 0, discoverLoading = false;
let discoverFailed = { daily: false, chart: false };
const PAUSE_ICON = '<svg viewBox="0 0 32 32"><rect x="8" y="6" width="5.5" height="20" rx="1.6" fill="currentColor"/><rect x="18.5" y="6" width="5.5" height="20" rx="1.6" fill="currentColor"/></svg>';
const PLAY_ICON = '<svg viewBox="0 0 32 32"><path d="M11 7.3v17.4c0 1 1.1 1.6 2 1.1l12.6-8.7c.7-.5.7-1.6 0-2.1L13 6.2c-.9-.6-2 .1-2 1.1z" fill="currentColor"/></svg>';
function updateDiscover() {
  const show = tab === 'search' && !lastQuery;
  $('discover').hidden = !show;
  if (!show) return;
  lib.empty.hidden = true;

  const hasPlaylists = Array.isArray(discoverData.daily) && discoverData.daily.length > 0 && discoverData.daily.every((c) => c.playlist);
  const stale = !discoverData.fromCatalog || !hasPlaylists || Date.now() - discoverData.at > 6 * 3600e3;
  if ((stale || discoverFailed.daily || discoverFailed.chart) && !discoverLoading && Date.now() - discoverAsked > 30000) {
    discoverAsked = Date.now();
    discoverLoading = true;
    player.cmd('discover');
  }
  renderDiscover();
}
function renderDiscover() {
  const d = discoverData;
  const empty = (id, items, failed, loading, error, unavailable) => {
    const el = $(id);
    el.hidden = items.length > 0;
    el.textContent = discoverLoading ? loading : failed ? error : unavailable;
  };
  empty('dailyEmpty', d.daily, discoverFailed.daily, 'Загружаем плейлисты дня…', 'Не удалось загрузить плейлисты дня', 'Плейлисты дня пока недоступны');
  empty('discoverEmpty', d.chart, discoverFailed.chart, 'Загружаем чарт VK Музыки…', 'Не удалось загрузить чарт VK Музыки', 'Чарт VK Музыки пока недоступен');
  // свои, ровные карточки подборок: тема, иконка, подпись
  const THEME = {
    'Для вас': ['t-foryou', 'Персональная подборка', '<path transform="translate(0 -1)" d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"/>'],
    'Открытия': ['t-disc', 'Новое под ваш вкус', '<circle cx="12" cy="12" r="8.5"/><path d="m15.5 8.5-2 5-5 2 2-5z"/>'],
    'Новинки': ['t-new', 'Свежие релизы недели', '<path transform="translate(0 1.2)" d="M12 3.5l1.9 5.3 5.6.3-4.4 3.5 1.5 5.4L12 15l-4.6 3 1.5-5.4-4.4-3.5 5.6-.3z"/>'],
  };
  const pick = (c) => Object.keys(THEME).find((k) => c.title.startsWith(k));
  const dcard = (c, i) => {
    const th = THEME[pick(c)] || ['t-foryou', '', ''];
    const on = state.sourceTitle === c.title && state.title, playing = on && !state.paused;
    return `<button class="dcard ${th[0]}${on ? ' on' : ''}" data-card="${i}">
      <i class="blob b1"></i><i class="blob b2"></i><i class="deco"></i>
      <span class="dc-ic"><svg viewBox="0 0 24 24">${th[2]}</svg></span>
      <span class="dc-text"><b>${esc(c.title)}</b><small>${th[1]}</small></span>
      <span class="card-play">${playing ? PAUSE_ICON : PLAY_ICON}</span>
    </button>`;
  };
  const order = ['Для вас', 'Открытия', 'Новинки'];
  $('dailyCards').innerHTML = order.map((k) => { const i = d.daily.findIndex((c) => c.title.startsWith(k)); return i >= 0 ? dcard(d.daily[i], i) : ''; }).join('');
  $('chartList').innerHTML = d.chart.slice(0, 100).map((t, i) => `
    <div class="row${isPlaying(t) ? ' playing' : ''}" data-chart="${i}">
      <div class="rank">${i + 1}</div>
      <div class="row-art"><img src="${esc(t.cover || DEFAULT_COVER)}" loading="lazy" decoding="async" alt=""><div class="eq"><i></i><i></i><i></i></div></div>
      <div class="row-text"><div class="row-title">${esc(t.title)}</div><div class="row-artist">${esc(t.artist)}</div></div>
      <div class="row-dur">${esc(t.duration)}</div>
    </div>`).join('');
}
player.onDiscover((d) => {
  discoverLoading = false;
  discoverFailed = { chart: !Array.isArray(d?.chart), daily: !Array.isArray(d?.daily) };
  discoverData = {
    chart: discoverFailed.chart ? discoverData.chart : d.chart,
    daily: discoverFailed.daily ? discoverData.daily : d.daily,
    at: discoverFailed.chart || discoverFailed.daily ? discoverData.at : Date.now(),
    fromCatalog: !discoverFailed.chart && !discoverFailed.daily,
  };
  try { localStorage.setItem('discover', JSON.stringify(discoverData)); } catch {}
  if (tab === 'search' && !lastQuery) renderDiscover();
});
$('dailyCards').onclickCard = async (e) => {
  const b = e.target.closest('.card, .dcard'); if (!b) return;
  const c = discoverData.daily[b.dataset.card]; if (!c) return;
  // эта подборка уже играет — кнопка работает как пауза/продолжить
  if (state.sourceTitle === c.title && state.title) { optimisticToggle(); renderDiscover(); return; }
  setShuffle(false);
  holdSource('card', c.title);
  if (c.playlist) {
    const request = pendingSrc;
    const currentTrack = NP.current();
    const tracks = await player.nativePlaylist(c.playlist).catch(() => []);
    if (pendingSrc !== request || NP.current() !== currentTrack) return;
    if (NP.play(tracks, 0, { shuffle: false, source: 'card', sourceTitle: c.title })) return;
    pendingSrc = null;
    hideLoader();
    toast('Не удалось загрузить плейлист');
    return;
  }
  pendingSrc = null;
  hideLoader();
  player.cmd('discover');
  toast('Обновляем плейлисты дня — попробуйте ещё раз');
};
$('dailyCards').addEventListener('click', (e) => $('dailyCards').onclickCard(e));
$('chartList').addEventListener('click', (e) => {
  const r = e.target.closest('.row'); if (!r) return;
  const t = discoverData.chart[r.dataset.chart]; if (!t) return;
  console.log('chart click', t.title);
  if (isPlaying(t) && state.hasMedia) return optimisticToggle();
  setShuffle(false);
  pending = { paused: false, until: Date.now() + 8000, track: { title: t.title, artist: t.artist, artwork: t.cover || state.artwork } };
  holdSource('chart', 'Чарт VK Музыки');
  render({ ...state }); renderSource(); updateMini();
  NP.play(discoverData.chart, +r.dataset.chart, { shuffle: false, source: 'chart', sourceTitle: 'Чарт VK Музыки' });
});
lib.input.addEventListener('input', () => setTimeout(updateDiscover, 0));
player.onState(() => { if (tab === 'search' && !lastQuery) { const k = state.title + state.sourceTitle + state.paused; if (k !== renderDiscover.k) { renderDiscover.k = k; renderDiscover(); } } });

// Значок источника: плейлист дня / чарт
const _renderSource = renderSource;
renderSource = function () {
  _renderSource();
  const src = state.title ? state.source : null;
  if (src === 'card' || src === 'chart') {
    const b = $('srcBadge');
    b.hidden = false;
    b.classList.remove('shuffle');
    $('srcText').textContent = state.sourceTitle || (src === 'chart' ? 'Чарт VK Музыки' : 'Плейлист');
    const ma = $('miniArtist'); const want = (state.sourceTitle ? state.sourceTitle + ' · ' : '') + (state.artist || '');
    if (ma.textContent !== want) ma.textContent = want;
  }
};

// ===================== Профиль и статистика =====================
let profile = { name: '', avatar: '' };
try { profile = JSON.parse(localStorage.getItem('profile') || 'null') || profile; } catch {}
player.onProfile((p) => {
  if (!p.name && !p.avatar) return;
  profile = p;
  try { localStorage.setItem('profile', JSON.stringify(p)); } catch {}
  if (tab === 'profile') renderProfile();
  renderAccount();
});

// Статистика прослушивания: секунды по дням, трекам и исполнителям
let stats = { days: {}, tracks: {}, artists: {}, plays: 0 };
try { stats = Object.assign(stats, JSON.parse(localStorage.getItem('stats') || '{}')); } catch {}
const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
let lastTick = 0, curKey = '', curSec = 0, statsDirty = false;
player.onState(() => {
  const now = Date.now();
  const playing = state.title && !state.paused && state.hasMedia;
  const key = `${state.artist}|${state.title}`;
  if (key !== curKey) { curKey = key; curSec = 0; }
  if (playing && lastTick) {
    const dt = Math.min(2, (now - lastTick) / 1000);
    const day = dayKey();
    stats.days[day] = (stats.days[day] || 0) + dt;
    const t = stats.tracks[key] || (stats.tracks[key] = { t: state.title, a: state.artist, sec: 0, plays: 0, cover: '' });
    t.sec += dt;
    if (state.artwork && !/^data:/.test(state.artwork)) t.cover = state.artwork;
    splitArtists(state.artist).forEach((a) => { stats.artists[a] = (stats.artists[a] || 0) + dt; });
    curSec += dt;
    if (curSec >= 30 && curSec - dt < 30) { t.plays++; stats.plays++; } // засчитываем прослушивание после 30 с
    // итоги месяца
    const mk = day.slice(0, 7);
    stats.months = stats.months || {};
    const M = stats.months[mk] || (stats.months[mk] = { sec: 0, tracks: {}, artists: {} });
    M.sec += dt;
    const mt = M.tracks[key] || (M.tracks[key] = { t: state.title, a: state.artist, c: '', sec: 0, plays: 0 });
    mt.sec += dt; if (state.artwork && !/^data:/.test(state.artwork)) mt.c = state.artwork;
    if (curSec >= 30 && curSec - dt < 30) mt.plays++;
    splitArtists(state.artist).forEach((a) => { M.artists[a] = (M.artists[a] || 0) + dt; });
    statsDirty = true;
  }
  lastTick = now;
});
setInterval(() => { if (statsDirty) { statsDirty = false; try { localStorage.setItem('stats', JSON.stringify(stats)); } catch {} } if (tab === 'profile') renderProfile(true); }, 5000);

const fmtMin = (s) => { const m = Math.round(s / 60); return m >= 60 ? `${Math.floor(m / 60)} ч ${m % 60} мин` : `${m} мин`; };
let renderProfile = function (soft) {
  $('pfName').textContent = profile.name || 'Профиль';
  $('pfAva').style.backgroundImage = profile.avatar ? `url("${profile.avatar.replace(/"/g, '%22')}")` : '';
  // уникальные записи (по номеру записи ВК) — без дублей играющей строки
  const seenA = new Set();
  const lib = (myPreloaded || []).filter((t) => { const k = t.aid ? 'a' + t.aid : t.id; if (seenA.has(k)) return false; seenA.add(k); return true; });
  renderProfileLib();
  const today = stats.days[dayKey()] || 0;
  let week = 0, streak = 0;
  const days = [];
  for (let i = 6; i >= 0; i--) { const d = new Date(Date.now() - i * 86400000); const v = stats.days[dayKey(d)] || 0; week += v; days.push({ d, v }); }
  for (let i = 0; i < 365; i++) { const v = stats.days[dayKey(new Date(Date.now() - i * 86400000))] || 0; if (v >= 60) streak++; else if (i > 0) break; }
  $('stToday').textContent = fmtMin(today);
  $('stWeek').textContent = fmtMin(week);
  $('stStreak').textContent = streak;
  $('stPlays').textContent = stats.plays;
  const max = Math.max(60, ...days.map((x) => x.v));
  const wd = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'];
  $('pfWeek').innerHTML = days.map((x, i) => `<div class="pf-day${i === 6 ? ' today' : ''}" title="${fmtMin(x.v)}"><i style="height:${Math.max(3, x.v / max * 100)}%"></i><span>${wd[x.d.getDay()]}</span></div>`).join('');
  if (soft) return;
  const bars = (pairs, unit) => {
    if (!pairs.length) return '<div class="empty">Пока пусто — послушайте музыку, и здесь появится статистика</div>';
    const m = pairs[0][1];
    return pairs.map(([n, v]) => `<div class="pf-bar"><span>${esc(n)}</span><em>${unit(v)}</em><i style="--w:${Math.max(4, v / m * 100)}%"></i></div>`).join('');
  };
}

// Соавторы: «A, B», «A feat. B», «A & B», «A x B», «A ft B» — каждый отдельно
function splitArtists(s) {
  return String(s || '').split(/\s*,\s*|\s+(?:feat\.?|ft\.?|при уч\.?|&|x|×)\s+/i).map((a) => a.trim()).filter(Boolean);
}
// свой плеер (native.js): громкость, «в моей музыке», продолжение и подсказки
setTimeout(() => {
  NP.hooks.toast = (m) => toast(m);
  NP.hooks.resume = () => resumeNative();
  NP.hooks.volume = () => posToVol(els.vol.value);
  NP.hooks.onVolume = (v) => { els.vol.value = volToPos(v); paint(els.vol); saveVolume(v); };
  NP.hooks.owned = (t) => { const k = normKey(t); return (myPreloaded || []).some((x) => x.id === t.id || normKey(x) === k); };
}, 0);
const normKey = (t) => tkey(String(t.title || '').replace(/\(.*?\)|\[.*?\]/g, '')) + '|' + tkey(splitArtists(t.artist)[0] || '');

// ===================== Друзья =====================
let friends = [], friendsAt = 0, friendOpen = null;
let friendsLoading = false, friendsFailed = false;
try { friends = JSON.parse(localStorage.getItem('friends') || '[]'); } catch {}
function refreshFriends() {
  if (friendsLoading || (friendsAt && Date.now() - friendsAt < 10 * 60000)) return;
  friendsLoading = true;
  renderFriends();
  player.cmd('friends');
}
function renderFriends() {
  const empty = friendsLoading ? 'Загружаем друзей…' : friendsFailed ? 'Не удалось загрузить друзей ВК' : 'Нет друзей с доступной музыкой';
  $('pfFriends').innerHTML = friends.length ? friends.map((f, i) => `
    <button class="fr-row" data-fr="${i}">
      <div class="fr-ava" style="${f.avatar ? `background-image:url('${esc(f.avatar).replace(/'/g, '%27')}')` : ''}"></div>
      <div class="fr-text"><div class="fr-name">${esc(f.name)}</div><div class="fr-sub">${esc(f.sub)}</div></div>
      <svg class="chev" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
    </button>`).join('') : '<div class="empty">' + empty + '</div>';
}
player.onFriends((f) => {
  friendsLoading = false;
  friendsFailed = !Array.isArray(f);
  if (!friendsFailed) {
    friends = f;
    friendsAt = Date.now();
    try { localStorage.setItem('friends', JSON.stringify(friends)); } catch {}
  }
  if (tab === 'profile') renderFriends();
});
const _renderProfile = renderProfile;
renderProfile = function (soft) { _renderProfile(soft); if (!soft) renderFriends(); };

$('pfFriends').addEventListener('click', (e) => {
  const b = e.target.closest('.fr-row'); if (!b) return;
  const f = friends[b.dataset.fr]; if (!f) return;
  friendOpen = f;
  $('frName').textContent = f.name;
  $('frSub').textContent = f.sub;
  $('frAva').style.backgroundImage = f.avatar ? `url("${f.avatar.replace(/"/g, '%22')}")` : '';
  ['frTotal', 'frCommon', 'frCommonA', 'frDur'].forEach((id) => { $(id).textContent = '…'; });
  $('frTotal').textContent = (f.sub.match(/\d[\d\s]*/) || ['—'])[0].replace(/\s/g, '');
  $('frPct').textContent = '…';
  $('frRing').style.strokeDashoffset = 97.4;
  $('frMatchSub').textContent = 'Анализируем музыку…';
  $('frArtists').innerHTML = ''; $('frRecap').innerHTML = '';
  const sh = $('friendSheet'); sh.classList.remove('closing'); sh.hidden = false;
  player.cmd('friend', f.id);
});
$('friendBack').onclick = () => {
  const sh = $('friendSheet'); sh.classList.add('closing');
  setTimeout(() => { sh.hidden = true; sh.classList.remove('closing'); }, 240);
  friendOpen = null;
};
player.onFriend(({ fid, tracks, done, error, total }) => {
  if (total) $('frTotal').textContent = total;
  if (!friendOpen || friendOpen.id !== fid) return;
  if (error) {
    $('frMatchSub').textContent = error === 'closed' ? 'Друг скрыл свою музыку' : 'ВК не ответил — попробуйте ещё раз';
    $('frPct').textContent = '—';
    return;
  }
  // мои треки и исполнители
  const mineT = new Set((myPreloaded || []).map(normKey));
  const mineA = new Set(); (myPreloaded || []).forEach((t) => splitArtists(t.artist).forEach((a) => mineA.add(a.toLowerCase())));
  const common = tracks.filter((t) => mineT.has(normKey(t)));
  const fa = {}; tracks.forEach((t) => splitArtists(t.artist).forEach((a) => { fa[a] = (fa[a] || 0) + 1; }));
  const commonA = Object.keys(fa).filter((a) => mineA.has(a.toLowerCase()));
  // совпадение: доля общих исполнителей среди любимых у обоих (по коэффициенту Жаккара на топах)
  const topF = Object.entries(fa).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([a]) => a.toLowerCase());
  const myA = {}; (myPreloaded || []).forEach((t) => splitArtists(t.artist).forEach((a) => { const k = a.toLowerCase(); myA[k] = (myA[k] || 0) + 1; }));
  const topM = Object.entries(myA).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([a]) => a);
  const inter = topF.filter((a) => topM.includes(a)).length;
  const union = new Set([...topF, ...topM]).size || 1;
  const pct = Math.round(Math.min(100, (inter / union) * 100 * 1.6 + Math.min(20, common.length * 2)));
  $('frPct').textContent = pct + '%';
  $('frRing').style.strokeDashoffset = 97.4 * (1 - pct / 100);
  $('frMatchSub').textContent = (done ? 'Проанализировано ' : 'Анализируем… ') + tracks.length + ' треков';
  $('frCommon').textContent = common.length;
  $('frCommonA').textContent = commonA.length;
  $('frDur').textContent = fmtMin(tracks.reduce((a, t) => a + secs(t.duration), 0));
  const top = Object.entries(fa).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const m = top.length ? top[0][1] : 1;
  $('frArtists').innerHTML = top.length ? top.map(([n, v]) => `<div class="pf-bar"><span>${esc(n)}${mineA.has(n.toLowerCase()) ? ' <em style="color:#fa2d48">• общий</em>' : ''}</span><em>${v}</em><i style="--w:${Math.max(4, v / m * 100)}%"></i></div>`).join('') : '<div class="empty">Пусто</div>';
  renderFriendRecap(tracks, done);
});

// Полная «Моя музыка» в фоне (для точной статистики профиля) — задачей в очереди скрытой страницы
let fullMyAt = 0;
function loadFullMyInBackground() {
  if (Date.now() - fullMyAt < 5 * 60000) return;
  fullMyAt = Date.now();
  player.cmd('fullMy');
}


function renderProfileLib() {
  $('stTracks').textContent = myCount.count || '—';
  $('stLib').textContent = myCount.seconds ? fmtMin(myCount.seconds) : '—';
}
// Итог полной загрузки «Моей музыки» — показываем только его (без промежуточных 100/103)
let myCount = { count: 0, seconds: 0 };
try { myCount = JSON.parse(localStorage.getItem('myCount') || 'null') || myCount; } catch {}
player.onMyCount((c) => {
  if (!c || !c.count) return;
  myCount = c;
  try { localStorage.setItem('myCount', JSON.stringify(c)); } catch {}
  if (tab === 'profile') renderProfileLib();
});

// ---------- Развернуть / полный экран ----------
$('maxBtn').onclick = () => player.win('maximize');
document.querySelector('.titlebar').addEventListener('dblclick', (e) => { if (!e.target.closest('button')) player.win('maximize'); });
window.addEventListener('keydown', (e) => { if (e.key === 'F11') { e.preventDefault(); player.win('fullscreen'); } });
player.onMaximized((on) => {
  document.body.classList.toggle('maxed', on);
  $('icMax').toggleAttribute('hidden', on);
  $('icRestore').toggleAttribute('hidden', !on);
  $('maxBtn').title = on ? 'Свернуть в окно' : 'Развернуть (F11 — полный экран)';
});

// ---------- Подписка VK Музыки (страница id.vk.ru/account/#/subs) ----------
let sub = null;
try { sub = JSON.parse(localStorage.getItem('sub') || 'null'); } catch {}
let subChecking = false;
function renderSub() {
  const card = $('subCard'), title = $('subTitle'), txt = $('subSub');
  card.className = 'sub-card' + (sub ? ' ' + sub.status : '');
  if (!sub) { title.textContent = 'VK Музыка'; txt.textContent = 'Статус по запросу'; return; }
  const via = sub.via === 'VK Combo' ? 'VK Combo' : 'VK Музыка';
  if (sub.status === 'active') {
    title.textContent = via + ' · Подписка активна';
    txt.textContent = sub.date ? (sub.renew ? 'Следующее списание ' : 'Действует до ') + sub.date : 'Музыка без рекламы и ограничений';
  } else if (sub.status === 'suspended') {
    title.textContent = 'Подписка приостановлена'; txt.textContent = 'Продлите её в настройках ВК';
  } else if (sub.status === 'ended') {
    title.textContent = 'Подписка закончилась'; txt.textContent = sub.date ? 'Действовала до ' + sub.date : 'Можно продлить в настройках ВК';
  } else if (sub.status === 'none') {
    title.textContent = 'Без подписки'; txt.textContent = 'VK Музыка с рекламой и ограничениями';
  } else {
    title.textContent = 'VK Музыка'; txt.textContent = 'Статус подписки пока не удалось проверить';
  }
}
async function checkSub(force) {
  if (subChecking || (!force && sub && Date.now() - sub.at < 6 * 3600000)) return;
  subChecking = true;
  $('checkSubscription').disabled = true;
  $('checkSubscription').textContent = 'Проверяем…';
  try {
    const r = await player.subscription();
    if (r && r.status !== 'unknown') { sub = { ...r, at: Date.now() }; try { localStorage.setItem('sub', JSON.stringify(sub)); } catch {} }
    else if (!sub) sub = { status: 'unknown', at: 0 };
  } finally {
    subChecking = false;
    $('checkSubscription').disabled = false;
    $('checkSubscription').textContent = 'Проверить подписку';
    renderSub();
  }
}

// ---------- Аккаунт ВК: выход ----------
function renderAccount() {
  $('accName').textContent = profile.name || 'ВКонтакте';
  $('accAva').style.backgroundImage = profile.avatar ? `url("${profile.avatar.replace(/"/g, '%22')}")` : '';
}
function renderSafety(info) {
  const account=info.connected?'Вход выполнен':'Вход не подтверждён';
  document.querySelector('.acc-sub').textContent=account;
  $('safeStatus').textContent=info.connected?'Сеанс ВК активен':'Нет активного сеанса ВК';
  $('safeLight').classList.toggle('active',info.connected);
  $('safeStorage').textContent=info.storageFailed?'Ошибка сохранения медиатеки':info.remember?'Вход сохранён. Локальная копия медиатеки зашифрована.':'Временный сеанс. Вход и статистика не сохранятся после закрытия приложения.';
  const reasons={warning:'Предупреждение ВК о возможном взломе',network:'Изменилась сеть', sleep:'Спящий режим',vk:'ВК отклонил запрос или запросил проверку',page:'Страница недоступна',monitor:'Сбой проверки сети'};
  const last=info.last;
  $('safeLast').textContent=last && reasons[last.reason]?'Последнее событие · '+new Date(last.at).toLocaleString('ru-RU')+' · '+reasons[last.reason]:'Предупреждений пока не было';
  $('rememberOption').hidden=info.remember;
  $('rememberNext').classList.toggle('on',info.rememberNext);
  $('rememberNext').setAttribute('aria-checked',String(info.rememberNext));
  $('rememberHelp').textContent=info.rememberNext?'Включено со следующего запуска. Потребуется войти заново.':'Со следующего запуска. Потребуется войти заново.';
  $('safeIdle').classList.toggle('on',info.limited);
  $('safeIdle').setAttribute('aria-checked',String(info.limited));
}
$('rememberNext').onclick=async()=>{
  const btn=$('rememberNext');
  btn.disabled=true;
  try {
    const info=await player.rememberNext(!btn.classList.contains('on'));
    if(info) renderSafety(info);
    else toast('Не удалось сохранить настройку');
  } finally { btn.disabled=false; }
};
$('safeIdle').onclick=async()=>renderSafety(await player.setIdle(!$('safeIdle').classList.contains('on')));
const _openSettings = openSettings;
openSettings = async function () {
  renderAccount();
  const info=await player.securityInfo();
  renderSafety(info);
  if(info.connected) player.cmd('profile');
  return _openSettings();
};
$('logoutBtn').onclick = () => { $('confirm').hidden = false; };
$('confirmNo').onclick = () => { $('confirm').hidden = true; };
$('confirmYes').onclick = async () => {
  $('confirm').hidden = true;
  $('logoutBtn').disabled=true;
  NP.stop();
  await player.logout();
};

// ---------- Добавленный трек сразу виден в «Моей музыке» ----------
// ВК не перерисовывает уже открытый список, поэтому показываем трек сами (временная запись),
// а скрытая страница перечитывает список — и временная запись заменяется настоящей.
function addToMyNow(t) {
  if (!t || !t.title) return;
  const k = normKey(t);
  if ((myPreloaded || []).some((x) => normKey(x) === k) && !myOverlay.removes.has(k)) return;
  const tmp = { ...t, id: t.id || 'tmp:' + k, aid: 9e15 + Date.now() % 1e6, temp: Date.now() };
  myOverlay.removes.delete(k);
  myOverlay.adds = [tmp, ...myOverlay.adds.filter((x) => normKey(x) !== k)];
  myPreloaded = [tmp, ...(myPreloaded || [])];
  try { localStorage.setItem('myCache', JSON.stringify(myPreloaded.slice(0, 1000))); } catch {}
  if (myCount.count) { myCount = { ...myCount, count: myCount.count + 1, seconds: myCount.seconds + secs(t.duration) }; try { localStorage.setItem('myCount', JSON.stringify(myCount)); } catch {} }
  if (tab === 'my') showList(myPreloaded);
  if (tab === 'profile') renderProfileLib();
  NP.refreshOwned && NP.refreshOwned();
}
player.onAdded(({ id, status }) => {
  if (status !== 'added') return;
  const t = id === '__current' ? { title: state.title, artist: state.artist, cover: state.artwork, duration: fmt(state.duration) } : (tracks.find((x) => x.id === id) || null);
  addToMyNow(t);
});
// пришёл настоящий список — временные записи, которые в нём уже есть, убираем


player.onAdded(({ id, status }) => {
  if (status !== 'removed') return;
  const t = id === '__current' ? { title: state.title, artist: state.artist } : (tracks.find((x) => x.id === id) || null);
  if (!t) return;
  const k = normKey(t);
  myOverlay.adds = myOverlay.adds.filter((x) => normKey(x) !== k);
  myOverlay.removes.set(k, Date.now());
  const before = (myPreloaded || []).length;
  myPreloaded = (myPreloaded || []).filter((x) => normKey(x) !== k);
  if (myPreloaded.length !== before) {
    try { localStorage.setItem('myCache', JSON.stringify(myPreloaded.slice(0, 1000))); } catch {}
    if (myCount.count) { myCount = { ...myCount, count: myCount.count - 1 }; try { localStorage.setItem('myCount', JSON.stringify(myCount)); } catch {} }
    if (tab === 'my') showList(myPreloaded);
  }
  NP.refreshOwned && NP.refreshOwned();
});

// Размытая копия обложки в маленьком холсте: новый холст плавно проявляется поверх старого.
// pad — доля холста вокруг картинки, куда «растекается» свечение.
function paintBlur(box, img, size, pad, filter) {
  const old = [...box.querySelectorAll('canvas')];
  if (!img) { old.forEach((c) => c.remove()); return; }
  const c = document.createElement('canvas'); c.width = c.height = size;
  const ctx = c.getContext('2d');
  ctx.filter = filter;
  const p = Math.round(size * pad / 1.5);
  ctx.drawImage(img, p, p, size - 2 * p, size - 2 * p);
  c.style.opacity = '0'; box.appendChild(c);
  requestAnimationFrame(() => requestAnimationFrame(() => { c.style.opacity = '1'; }));
  setTimeout(() => old.forEach((o) => o.remove()), 900);
}
// Смена обложки без мерцания: грузим картинку в фоне и только потом подменяем (старая остаётся до готовности новой)
let artToken = 0;
function swapArtwork(url) {
  const my = ++artToken;
  if (!url) {
    setTimeout(() => { if (my !== artToken) return; els.art.classList.remove('loaded'); els.art.removeAttribute('src'); paintBlur(els.bg, null); paintBlur($('artGlow'), null); }, 1500);
    return;
  }
  const img = new Image();
  img.onload = () => {
    if (my !== artToken) return;
    els.art.src = url;
    els.art.classList.add('loaded');
    paintBlur(els.bg, img, 32, 0, 'blur(1.2px) saturate(1.6)');
    paintBlur($('artGlow'), img, 48, 0.25, 'blur(4px) saturate(2.2) brightness(1.15)');
  };
  img.src = url;
}

// В «Моей музыке» кнопка ✓ убирает трек; при наведении показывает «−»

player.onMyCount(() => { confirmRemovals(lastRawMy); }); // по «сырому» списку от ВК, а не по отфильтрованному

// ВК отказал в удалении — возвращаем трек на место
const pendingRemove = new Map();
player.onAdded(({ id, status }) => {
  const t = pendingRemove.get(id);
  if (!t) return;
  pendingRemove.delete(id);
  if (status === 'removed' || status === 'not-owned') return;
  myOverlay.removes.delete(normKey(t));
  myPreloaded = [t, ...(myPreloaded || []).filter((x) => normKey(x) !== normKey(t))];
  if (tab === 'my') showList(myPreloaded);
  toast('ВК не дал убрать трек — попробуйте ещё раз');
});

// ---------- Профиль: любимые исполнители по «Моей музыке» (как у друзей) ----------
function renderMyArtists() {
  const fa = {};
  (myPreloaded || []).forEach((t) => splitArtists(t.artist).forEach((a) => { fa[a] = (fa[a] || 0) + 1; }));
  const top = Object.entries(fa).sort((a, b) => b[1] - a[1]).slice(0, 6);
  const m = top.length ? top[0][1] : 1;
  const word = (v) => v % 10 === 1 && v % 100 !== 11 ? 'трек' : v % 10 >= 2 && v % 10 <= 4 && (v % 100 < 10 || v % 100 >= 20) ? 'трека' : 'треков';
  $('pfArtists').innerHTML = top.length ? top.map(([n, v]) => `<div class="pf-bar"><span>${esc(n)}</span><em>${v} ${word(v)}</em><i style="--w:${Math.max(4, v / m * 100)}%"></i></div>`).join('') : '<div class="empty">Загружаем «Мою музыку»…</div>';
}
const _rp2 = renderProfile;
renderProfile = function (soft) { _rp2(soft); if (!soft) renderMyArtists(); };
player.onList(({ view }) => { if (view === 'my' && tab === 'profile') renderMyArtists(); });

// ---------- Друг: понятное совпадение, все треки, просмотр и включение ----------
let frTracksAll = [], frShown = 100;
function renderFriendTracks() {
  const q = tkey($('frSearch').value);
  const list = q ? frTracksAll.filter((t) => tkey(t.title + t.artist).includes(q)) : frTracksAll;
  $('frTracksCount').textContent = frTracksAll.length ? frTracksAll.length : '';
  $('frTracks').innerHTML = list.slice(0, frShown).map((t, i) => `
    <div class="row${isPlaying(t) ? ' playing' : ''}" data-fr="${frTracksAll.indexOf(t)}">
      <div class="row-art"><img src="${esc(t.cover || DEFAULT_COVER)}" loading="lazy" alt=""><div class="eq"><i></i><i></i><i></i></div></div>
      <div class="row-text"><div class="row-title">${esc(t.title)}</div><div class="row-artist">${esc(t.artist)}</div></div>
      <div class="row-dur">${esc(t.duration)}</div></div>`).join('') || '<div class="empty">Ничего не найдено</div>';
  $('frMore').hidden = list.length <= frShown;
}
$('frSearch').addEventListener('input', () => { frShown = 100; renderFriendTracks(); });
$('frSearch').addEventListener('keydown', (e) => e.stopPropagation());
$('frMore').onclick = () => { frShown += 200; renderFriendTracks(); };
$('frTracks').addEventListener('click', (e) => {
  const r = e.target.closest('.row'); if (!r) return;
  const t = frTracksAll[r.dataset.fr]; if (!t) return;
  if (isPlaying(t) && state.hasMedia) return optimisticToggle();
  setShuffle(false);
  pending = { paused: false, until: Date.now() + 8000, track: { title: t.title, artist: t.artist, artwork: t.cover || state.artwork } };
  render({ ...state }); updateMini();
  NP.play(frTracksAll, +r.dataset.fr, { shuffle: false, source: 'list', sourceTitle: friendOpen ? 'Музыка: ' + friendOpen.name : '' });
});
player.onFriend(({ tracks, done, error }) => {
  if (error || !done) return;
  frTracksAll = tracks; frShown = 100; $('frSearch').value = '';
  renderFriendTracks();
  // совпадение: какая доля МОИХ треков — от исполнителей, которые есть у друга
  const friendA = new Set(); tracks.forEach((t) => splitArtists(t.artist).forEach((a) => friendA.add(a.toLowerCase())));
  const mine = (myPreloaded || []).filter((t) => !t.temp);
  const hit = mine.filter((t) => splitArtists(t.artist).some((a) => friendA.has(a.toLowerCase()))).length;
  const pct = mine.length ? Math.round(hit / mine.length * 100) : 0;
  $('frPct').textContent = pct + '%';
  $('frRing').style.strokeDashoffset = 97.4 * (1 - pct / 100);
  $('frMatchSub').textContent = `${pct}% ваших треков — от исполнителей, которых слушает и друг · проанализировано ${tracks.length}`;
});
player.onState(() => { if (!$('friendSheet').hidden && frTracksAll.length) { const k = state.title + state.paused; if (k !== renderFriendTracks.k) { renderFriendTracks.k = k; renderFriendTracks(); } } });



// ===================== Мини-режим =====================
$('miniModeBtn').onclick = () => player.win('mini');
$('mmExpand').onclick = () => player.win('unmini');
$('mmPrev').onclick = () => player.cmd('prev');
$('mmNext').onclick = () => player.cmd('next');
$('mmPlay').onclick = () => optimisticToggle();
player.onMiniMode((on) => { document.body.classList.toggle('mini-mode', on); $('miniMode').hidden = !on; renderMiniMode(); });
function renderMiniMode() {
  if ($('miniMode').hidden) return;
  $('mmTitle').textContent = state.title || 'Ничего не играет';
  $('mmArtist').textContent = state.artist || '';
  const art = state.artwork || DEFAULT_COVER;
  if ($('mmArt').getAttribute('src') !== art) $('mmArt').src = art;
  $('mmPlay').innerHTML = state.paused ? PLAY_ICON : PAUSE_ICON;
  $('mmBar').style.width = state.duration ? (state.position / state.duration * 100) + '%' : '0%';
}
player.onState(renderMiniMode);

// ===================== Общий микс с другом =====================
$('mixWithBtn').onclick = () => {
  if (!friendOpen || !frTracksAll.length) return toast('Подождите — музыка друга ещё загружается');
  const friendA = new Set(); frTracksAll.forEach((t) => splitArtists(t.artist).forEach((a) => friendA.add(a.toLowerCase())));
  const mine = (myPreloaded || []).filter((t) => !t.temp && String(t.id).startsWith('aid:'));
  const myA = new Set(); mine.forEach((t) => splitArtists(t.artist).forEach((a) => myA.add(a.toLowerCase())));
  const common = (t) => splitArtists(t.artist).some((a) => friendA.has(a.toLowerCase()) && myA.has(a.toLowerCase()));
  const seen = new Set(), pool = [];
  for (const t of [...mine.filter(common), ...frTracksAll.filter(common)]) { const k = normKey(t); if (!seen.has(k)) { seen.add(k); pool.push(t); } }
  if (pool.length < 3) return toast('Слишком мало общих исполнителей для микса');
  for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const list = pool.slice(0, 100);
  const title = 'Микс с ' + friendOpen.name.split(' ')[0];
  setShuffle(false);
  holdSource('card', title);
  pending = { paused: false, until: Date.now() + 8000, track: { title: list[0].title, artist: list[0].artist, artwork: list[0].cover || state.artwork } };
  render({ ...state }); renderSource(); updateMini();
  toast(`${title}: ${list.length} треков`);
  NP.play(list, 0, { shuffle: false, source: 'card', sourceTitle: title });
};
player.onFriend(({ tracks, done }) => {
  if (!done || !tracks.length) return;
  const friendA = new Set(); tracks.forEach((t) => splitArtists(t.artist).forEach((a) => friendA.add(a.toLowerCase())));
  const n = new Set(); (myPreloaded || []).forEach((t) => splitArtists(t.artist).forEach((a) => { if (friendA.has(a.toLowerCase())) n.add(a.toLowerCase()); }));
  $('mixWithSub').textContent = n.size ? `${n.size} общих исполнителей вперемешку` : 'Общих исполнителей пока нет';
});

// ===================== Итоги месяца =====================
const MONTHS = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
function monthRecap() {
  const d = new Date(), mk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  // Время за месяц — всегда сумма всех дней месяца (подробный счётчик месяца появился позже и знает не всё,
  // из-за этого раньше итоги выглядели «сброшенными»)
  const daysSec = Object.entries(stats.days || {}).filter(([k]) => k.startsWith(mk)).reduce((a, [, v]) => a + v, 0);
  let M = (stats.months || {})[mk];
  // треки и исполнители месяца: если подробных данных за месяц пока мало — берём общую статистику
  if (!M || M.sec < 600) {
    const tracksAll = {}; Object.entries(stats.tracks || {}).forEach(([k, t]) => { tracksAll[k] = { t: t.t, a: t.a, c: t.cover, sec: t.sec, plays: t.plays }; });
    M = { sec: 0, tracks: tracksAll, artists: { ...(stats.artists || {}) } };
  }
  M = { ...M, sec: Math.max(M.sec || 0, daysSec) };
  const tracks = Object.values(M.tracks).sort((a, b) => b.plays - a.plays || b.sec - a.sec).slice(0, 5);
  const artists = Object.entries(M.artists).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([a]) => a);
  needGenres(Object.entries(M.artists).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([a]) => a));
  return { month: MONTHS[d.getMonth()], year: d.getFullYear(), sec: M.sec, tracks, artists, genres: genreShares(M.artists) };
}
function renderRecap() {
  const r = monthRecap();
  $('recapMonth').textContent = r.month;
  if (r.sec < 60) { $('recap').innerHTML = '<div class="empty" style="margin:6px 0">Послушайте музыку — здесь появятся ваши итоги за ' + r.month + '</div>'; return; }
  const g = r.genres[0], t = r.tracks[0], ar = r.artists[0];
  $('recap').innerHTML = `
    <div class="rc-label">Всего за месяц</div>
    <div class="rc-big">${fmtMin(r.sec)}</div><div class="rc-sub">музыки в ${r.month === 'май' ? 'мае' : r.month.replace(/ь$/, 'е').replace(/й$/, 'е').replace(/т$/, 'те')}</div>
    <div class="rc-tiles">
      <div class="rc-tile"><div class="rc-label">Главный жанр</div><b>${g ? esc(g.n) : 'Определяем…'}</b>${g ? `<small>${g.p}% времени</small>` : ''}</div>
      <div class="rc-tile"><div class="rc-label">Любимый исполнитель</div><b>${ar ? esc(ar) : '—'}</b></div>
    </div>
    ${t ? `<div class="rc-label" style="margin-top:12px">Любимый трек</div>
    <div class="rc-fav"><img src="${esc(t.c || DEFAULT_COVER)}" alt=""><div class="rc-t"><div>${esc(t.t)}</div><div>${esc(t.a)}</div></div><span class="rc-plays">${t.plays || 1} ${plural(t.plays || 1, 'раз', 'раза', 'раз')}</span></div>` : ''}
    <button class="rc-share" id="rcShare">Поделиться карточкой</button>`;
  $('rcShare').onclick = shareRecap;
}
const _rp3 = renderProfile;
renderProfile = function (soft) { _rp3(soft); if (!soft) renderRecap(); };

// карточка 1080×1350 на canvas
async function shareRecap() {
  const r = monthRecap();
  const c = document.createElement('canvas'); c.width = 1080; c.height = 1350;
  const g = c.getContext('2d');
  const bg = g.createLinearGradient(0, 0, 1080, 1350);
  bg.addColorStop(0, '#3a0f22'); bg.addColorStop(0.55, '#140d1a'); bg.addColorStop(1, '#0b0b0d');
  g.fillStyle = bg; g.fillRect(0, 0, 1080, 1350);
  const glow = g.createRadialGradient(900, 160, 0, 900, 160, 520); glow.addColorStop(0, 'rgba(250,45,72,.55)'); glow.addColorStop(1, 'rgba(250,45,72,0)');
  g.fillStyle = glow; g.fillRect(0, 0, 1080, 1350);
  const font = (w, s) => `${w} ${s}px "Segoe UI", -apple-system, sans-serif`;
  // лого
  const bars = [16, 30, 44, 26]; bars.forEach((h, i) => { const gr = g.createLinearGradient(0, 120 - h, 0, 120); gr.addColorStop(0, '#ff9f43'); gr.addColorStop(1, '#fa2d48'); g.fillStyle = gr; g.fillRect(80 + i * 16, 120 - h, 9, h); });
  g.fillStyle = '#fff'; g.font = font(800, 54); g.fillText('Пульс', 160, 118);
  g.fillStyle = 'rgba(255,255,255,.6)'; g.font = font(600, 34); g.fillText(`Итоги: ${r.month} ${r.year}`, 80, 210);
  const tg = g.createLinearGradient(80, 0, 900, 0); tg.addColorStop(0, '#ffffff'); tg.addColorStop(1, '#ffb3c0');
  g.fillStyle = tg; g.font = font(800, 120); g.fillText(fmtMin(r.sec), 80, 350);
  g.fillStyle = 'rgba(255,255,255,.6)'; g.font = font(600, 32); g.fillText('музыки за месяц', 84, 400);
  const load = (src) => new Promise((res) => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => res(im); im.onerror = () => res(null); im.src = src; });
  const fit = (txt, w) => { let v = String(txt); while (g.measureText(v).width > w && v.length > 3) v = v.slice(0, -2) + '…'; return v; };
  const tile = (x, y, w, h, label, value, sub) => {
    g.fillStyle = 'rgba(255,255,255,.07)'; g.beginPath(); g.roundRect(x, y, w, h, 28); g.fill();
    g.fillStyle = 'rgba(255,255,255,.55)'; g.font = font(600, 28); g.fillText(label, x + 32, y + 56);
    g.fillStyle = '#fff'; g.font = font(800, 46); g.fillText(fit(value, w - 64), x + 32, y + 118);
    if (sub) { g.fillStyle = '#ffb3c0'; g.font = font(700, 28); g.fillText(sub, x + 32, y + 160); }
  };
  const G = r.genres[0];
  tile(80, 470, 450, 190, 'Главный жанр', G ? G.n : '—', G ? G.p + '% времени' : '');
  tile(550, 470, 450, 190, 'Любимый исполнитель', r.artists[0] || '—', '');
  const T = r.tracks[0];
  if (T) {
    g.fillStyle = 'rgba(255,255,255,.55)'; g.font = font(600, 30); g.fillText('Любимый трек', 80, 740);
    const im = T.c ? await load(T.c) : null;
    g.save(); g.beginPath(); g.roundRect(80, 780, 360, 360, 36); g.clip();
    if (im) g.drawImage(im, 80, 780, 360, 360); else { g.fillStyle = '#2c2c2e'; g.fillRect(80, 780, 360, 360); }
    g.restore();
    g.fillStyle = '#fff'; g.font = font(800, 52); g.fillText(fit(T.t, 540), 480, 900);
    g.fillStyle = 'rgba(255,255,255,.65)'; g.font = font(600, 36); g.fillText(fit(T.a, 540), 480, 955);
    g.fillStyle = '#ffb3c0'; g.font = font(700, 32); g.fillText(`${T.plays || 1} ${plural(T.plays || 1, 'прослушивание', 'прослушивания', 'прослушиваний')}`, 480, 1030);
  }
  let url;
  try { url = c.toDataURL('image/png'); } catch { toast('Не удалось нарисовать карточку'); return; }
  const file = await player.saveCard(url);
  toast('Карточка скопирована и сохранена в «Изображения»');
  player.openPath(file);
}

// ---------- Автообновление ----------
// плашку, закрытую крестиком, для этой версии больше не показываем (до следующей версии)
let updDismissed = ''; try { updDismissed = localStorage.getItem('updDismissed') || ''; } catch {}
player.onUpdate((u) => {
  if (u.version === updDismissed || !$('updBar').hidden && $('updVer').textContent === u.version) return;
  $('updVer').textContent = u.version; $('updBar').hidden = false;
});
$('updX').onclick = () => { $('updBar').hidden = true; updDismissed = $('updVer').textContent; try { localStorage.setItem('updDismissed', updDismissed); } catch {} };
$('updBtn').onclick = async () => {
  const b = $('updBtn'); b.disabled = true; b.textContent = 'Скачиваем…';
  const ok = await player.installUpdate();
  if (!ok) { b.disabled = false; b.textContent = 'Обновить'; toast('Не удалось скачать обновление'); }
};

// ---------- Статус в Discord: переключатель в настройках ----------
async function renderDiscord(st) {
  st = st || await player.discordGet();
  const sw = $('dcSwitch');
  sw.classList.toggle('on', st.enabled && st.available);
  sw.disabled = !st.available;
  $('dcNote').textContent = st.available ? 'Показывает трек, который играет сейчас' : 'Ещё не настроено';
}
$('dcSwitch').onclick = async () => renderDiscord(await player.discordSet(!$('dcSwitch').classList.contains('on')));
const _os = openSettings;
openSettings = async function () { renderDiscord(); return _os(); };

// ===================== 8) Волна вместо полосы прогресса =====================
// Форма волны своя для каждого трека и отмечает текущую позицию.
const WAVE_N = 64;
let waveFor = '';
function buildWave(key) {
  let h = 2166136261; for (const ch of key) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  const rnd = () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 1000) / 1000; };
  let prev = 0.5;
  $('waveSeek').innerHTML = Array.from({ length: WAVE_N }, (_, i) => {
    const env = 0.55 + 0.45 * Math.sin(Math.PI * (i + 1) / (WAVE_N + 1)); // тише в начале и в конце
    prev = prev * 0.45 + rnd() * 0.55;
    return `<i style="--h:${Math.round(18 + 82 * prev * env)}%"></i>`;
  }).join('');
}
function renderWave() {
  const key = (state.title || '') + '|' + (state.artist || '');
  if (key !== waveFor) { waveFor = key; buildWave(key); }
  const p = seeking ? els.seek.value / 1000 : (state.duration ? state.position / state.duration : 0);
  const cut = Math.round(p * WAVE_N);
  const bars = $('waveSeek').children;
  for (let i = 0; i < bars.length; i++) {
    bars[i].classList.toggle('done', i < cut);
  }
}
player.onState(renderWave);
els.seek.addEventListener('input', renderWave);
renderWave();

// ===================== Виниловый режим (тест) =====================
(() => {
  const stage = document.querySelector('.art-stage');
  let on = false; try { on = localStorage.getItem('vinyl') === '1'; } catch {}
  const sw = $('vinylSwitch');
  stage.classList.toggle('vinyl', on); sw.classList.toggle('on', on);
  sw.onclick = () => {
    on = !on; stage.classList.toggle('vinyl', on); sw.classList.toggle('on', on);
    try { localStorage.setItem('vinyl', on ? '1' : '0'); } catch {}
  };
})();

// ===================== Жанры (iTunes, кэш) =====================
let genreMap = {};
try { genreMap = JSON.parse(localStorage.getItem('genres') || '{}'); } catch {}
let genreRender = null;
function genresChanged() {
  try { localStorage.setItem('genres', JSON.stringify(genreMap)); } catch {}
  clearTimeout(genreRender);
  genreRender = setTimeout(() => { if (tab === 'profile') renderRecap(); }, 800);
}
player.onGenres((g) => { Object.assign(genreMap, g); genresChanged(); });
async function needGenres(artists) {
  const miss = artists.filter((a) => a && !(a.toLowerCase() in genreMap));
  if (!miss.length) return;
  const got = await player.genresGet(miss);
  if (Object.keys(got).length) { Object.assign(genreMap, got); genresChanged(); }
}
function genreShares(weights) {
  const g = {}; let tot = 0;
  for (const [a, w] of Object.entries(weights || {})) {
    const k = genreMap[a.toLowerCase()];
    if (!k) continue;
    g[k] = (g[k] || 0) + w; tot += w;
  }
  return Object.entries(g).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, w]) => ({ n, p: Math.round(w / tot * 100) }));
}

// ===================== Слушать вместе =====================
const TG = { code: '', host: false, id: Math.random().toString(36).slice(2, 10), peers: {}, chat: [], busy: false, lastKey: '', lastAt: 0, now: null };
const tgName = () => (profile && profile.name ? profile.name.split(' ')[0] : 'Слушатель');
const CYR_CODE = { А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', Х: 'X' };
const cleanRoomCode = (v) => String(v || '').toUpperCase().replace(/[АВЕКМНОРСТХ]/g, (c) => CYR_CODE[c]).replace(/[^A-Z0-9]/g, '');
function tgSend(m) { player.tgSend({ ...m, from: TG.id, name: tgName(), host: TG.host }); }
function newCode() { const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 6; i++) s += A[Math.floor(Math.random() * A.length)]; return s; }
async function tgStart(code, host) {
  code = cleanRoomCode(code);
  if (TG.busy) return;
  if (code.length !== 6) return toast('Введите шестизначный код комнаты');
  // Ставим code/host ДО подключения, чтобы ранние сообщения и событие «joined» не терялись
  Object.assign(TG, { code, host, peers: {}, chat: [], lastKey: '', now: null, busy: true });
  tgOffline = false;
  tgReq = null;
  renderTg();
  const ok = await player.tgJoin(code).catch(() => false);
  TG.busy = false;
  if (!ok) {
    Object.assign(TG, { code: '', host: false, peers: {}, chat: [], now: null });
    toast('Не удалось подключиться — проверьте интернет');
    return renderTg();
  }
  tgSend({ k: 'hello' });
  if (host) tgBroadcast(true);
  renderTg();
}
function tgLeave() {
  if (!TG.code) return;
  tgSend({ k: 'bye' }); player.tgLeave();
  Object.assign(TG, { code: '', host: false, peers: {}, chat: [], now: null });
  tgReq = null;
  renderTg();
}
function tgBroadcast(force, hb = false) {
  if (!TG.code || !TG.host || !state.title) return;
  const key = `${state.title}|${state.artist}|${state.paused}`;
  const same = key === TG.lastKey;
  if (!force && same && Date.now() - TG.lastAt < 4000) return;
  TG.lastKey = key; TG.lastAt = Date.now();
  tgSend({ k: 'state', hb: hb && same, title: state.title, artist: state.artist, cover: state.artwork || '', pos: state.position || 0, paused: !!state.paused });
}
player.onState(() => tgBroadcast(false));
let tgReq = null;
function tgFollow(m) {
  TG.now = { title: m.title, artist: m.artist, cover: m.cover, paused: m.paused };
  const k = normKey(m);
  if (normKey(state) !== k || !state.hasMedia) {
    const previous = tgReq?.key === k ? tgReq : null;
    if (previous && (previous.pending || Date.now() - previous.at < (previous.failed ? 3500 : 15000))) return;
    const req = tgReq = { key: k, at: Date.now(), pending: true, attempts: (previous?.attempts || 0) + 1 };
    const isCurrent = () => tgReq === req && TG.code && normKey(TG.now) === k;
    const track = { artist: m.artist, title: m.title };
    NP.playSearch(track, { at: Number(m.pos) || 0, paused: !!m.paused, source: 'card',
      sourceTitle: 'Слушаем вместе', quiet: true, isCurrent }).then((ok) => {
      req.pending = false;
      if (ok || !isCurrent()) return;
      req.failed = true;
      req.at = Date.now();
    });
    return;
  }
  if (tgReq?.key !== k) tgReq = null;
  const target = (Number(m.pos) || 0) + (m.paused ? 0 : 0.6);
  if (state.duration && Math.abs((state.position || 0) - target) > 3) player.cmd('seek', target);
  if (!!state.paused !== !!m.paused && Date.now() - (tgReq?.at || 0) > 2500) player.cmd('toggle');
}
player.onTg((m) => {
  if (!TG.code || !m || m.from === TG.id) return;
  const wasKnown = !!TG.peers[m.from];
  if (m.k === 'bye') {
    const wasHost = TG.peers[m.from]?.host;
    delete TG.peers[m.from];
    if (wasHost) TG.now = null;
  } else {
    TG.peers[m.from] = { name: m.name, host: !!m.host, seen: Date.now() };
  }
  if (m.k === 'hello' || (!wasKnown && m.k === 'ping')) {
    tgSend({ k: 'hi' });
    if (TG.host) tgBroadcast(true);
  }
  if (m.k === 'chat') {
    TG.chat.push({ name: m.name, text: String(m.text || '').slice(0, 300) });
    if (TG.chat.length > 60) TG.chat.shift();
    if (tab !== 'profile') toast(`${m.name}: ${String(m.text || '').slice(0, 60)}`);
  }
  if (m.k === 'state' && !TG.host && m.host) tgFollow(m);
  renderTg();
});
let tgOffline = false;
player.onTgStatus((s) => {
  if (!TG.code) return;
  if (s === 'offline' && !tgOffline) { tgOffline = true; toast('Связь с комнатой прервалась, переподключаемся…'); }
  if (s === 'online' && tgOffline) { tgOffline = false; toast('Снова на связи'); tgSend({ k: 'hello' }); if (TG.host) tgBroadcast(true); }
  // подключился ещё один канал связи (HTTPS/MQTT) — здороваемся заново, чтобы нас увидели и через него
  if (s === 'joined') { tgSend({ k: 'hello' }); if (TG.host) tgBroadcast(true); }
});
// ведущий раз в 5 с напоминает, где он — гости подстраиваются, если разошлись
setInterval(() => { if (TG.code && !TG.busy && TG.host) tgBroadcast(true, true); }, 5000);
// пока гость ждёт ведущего — повторяем приветствие каждые 4 с, чтобы точно встретиться
setInterval(() => {
  if (!TG.code || TG.busy || TG.host) return;
  if (!Object.values(TG.peers).some((p) => p.host)) tgSend({ k: 'hello', hb: true });
}, 4000);
// гости, которые давно молчат, уходят из списка
setInterval(() => { if (!TG.code) return; const t = Date.now(); let ch = false; for (const [id, p] of Object.entries(TG.peers)) if (t - p.seen > 45000) { delete TG.peers[id]; ch = true; } if (ch) renderTg(); }, 10000);
setInterval(() => { if (TG.code && !TG.busy) tgSend({ k: 'ping', hb: true }); }, 10000);
window.addEventListener('beforeunload', () => { if (TG.code) tgSend({ k: 'bye' }); });

const TG_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 14v-2a9 9 0 0 1 18 0v2"/><rect x="2.5" y="14" width="4.5" height="6.5" rx="2"/><rect x="17" y="14" width="4.5" height="6.5" rx="2"/></svg>';
const tgAva = (name, extra = '') => {
  let h = 0; for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `<span class="tg-ava ${extra}" style="--h:${h % 360}" title="${esc(name)}">${esc(String(name).trim().charAt(0).toUpperCase() || '?')}</span>`;
};
function renderTg() {
  const box = $('tg'); if (!box) return;
  if (TG.busy) { box.innerHTML = `<div class="tg-card"><div class="tg-head"><span class="tg-ic spin">${TG_ICON}</span><div><b>Подключаемся…</b><small>Это занимает пару секунд</small></div></div></div>`; return; }
  if (!TG.code) {
    box.innerHTML = `<div class="tg-card">
      <div class="tg-glow"></div>
      <div class="tg-head"><span class="tg-ic">${TG_ICON}</span><div><b>Слушайте музыку вместе</b><small>У всех в комнате играет одно и то же — секунда в секунду</small></div></div>
      <div class="tg-steps"><span><i>1</i>Создайте комнату</span><span><i>2</i>Отправьте код другу</span><span><i>3</i>Слушайте и общайтесь</span></div>
      <button class="tg-btn" id="tgCreate">${TG_ICON}Создать комнату</button>
      <div class="tg-or"><span>или войдите по коду</span></div>
      <div class="tg-join"><input id="tgCode" maxlength="6" placeholder="K7Q2XM" autocomplete="off" spellcheck="false"><button id="tgJoinBtn">Войти</button></div>
    </div>`;
    $('tgCreate').onclick = () => tgStart(newCode(), true);
    $('tgJoinBtn').onclick = () => tgStart($('tgCode').value, false);
    $('tgCode').addEventListener('input', (e) => { e.target.value = cleanRoomCode(e.target.value); });
    $('tgCode').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') tgStart(e.target.value, false); });
    return;
  }
  const peers = Object.values(TG.peers);
  const host = peers.find((p) => p.host);
  const who = TG.host ? 'Вы ведущий — включайте что угодно, у всех заиграет то же' : host ? `Слушаете вместе с ${esc(host.name)}` : 'Ждём ведущего…';
  const people = [{ name: tgName(), host: TG.host, me: true }, ...peers];
  const nowT = TG.host ? (state.title ? { title: state.title, artist: state.artist, cover: state.artwork } : null) : TG.now;
  const now = nowT ? `<div class="tg-now"><img src="${esc(nowT.cover || DEFAULT_COVER)}" alt=""><div><small>Сейчас играет у всех</small><b>${esc(nowT.title)}</b><span>${esc(nowT.artist || '')}</span></div><span class="tg-eq"><i></i><i></i><i></i></span></div>` : '';
  const me = tgName();
  box.innerHTML = `<div class="tg-card on">
    <div class="tg-glow"></div>
    <div class="tg-top">
      <div class="tg-live"><i></i>В эфире · ${people.length} ${plural(people.length, 'слушатель', 'слушателя', 'слушателей')}</div>
      <button class="tg-leave" id="tgLeave">Выйти</button>
    </div>
    <button class="tg-codebox" id="tgCopy" title="Скопировать код"><span class="tg-codel">Код комнаты</span><span class="tg-code">${TG.code.split('').map((c) => `<i>${c}</i>`).join('')}</span><span class="tg-copy">Скопировать</span></button>
    <div class="tg-sub">${who}</div>
    <div class="tg-people">${people.map((p) => `<div class="tg-person">${tgAva(p.name, p.host ? 'host' : '')}<span>${esc(p.me ? 'Вы' : p.name)}${p.host ? ' <em>ведущий</em>' : ''}</span></div>`).join('')}</div>
    ${now}
    <div class="tg-chat" id="tgChat">${TG.chat.length ? TG.chat.map((c) => { const mine = c.me || c.name === me; return `<div class="tg-msg${mine ? ' mine' : ''}">${mine ? '' : tgAva(c.name)}<div class="tg-bubble">${mine ? '' : `<b>${esc(c.name)}</b>`}${esc(c.text)}</div></div>`; }).join('') : '<div class="tg-empty">Напишите первым — сообщения видят все в комнате</div>'}</div>
    <div class="tg-join tg-send"><input id="tgMsg" maxlength="300" placeholder="Сообщение…" autocomplete="off"><button id="tgSendBtn" title="Отправить"><svg viewBox="0 0 24 24"><path d="M4 12 20 4l-6 16-2.5-6.5z" fill="currentColor"/></svg></button></div>
  </div>`;
  const chat = $('tgChat'); chat.scrollTop = chat.scrollHeight;
  const send = () => {
    const i = $('tgMsg'), text = i.value.trim(); if (!text) return;
    TG.chat.push({ name: tgName(), text, me: true }); tgSend({ k: 'chat', text }); i.value = ''; renderTg(); $('tgMsg').focus();
  };
  $('tgSendBtn').onclick = send;
  $('tgMsg').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') send(); });
  $('tgLeave').onclick = tgLeave;
  $('tgCopy').onclick = () => { navigator.clipboard.writeText(TG.code).then(() => toast('Код скопирован — отправьте его другу')); };
}
// ведущему — обновляем «Сейчас играет» при смене трека
let tgLastTitle = '';
player.onState(() => { if (TG.code && TG.host && state.title !== tgLastTitle && !document.activeElement?.closest?.('#tg')) { tgLastTitle = state.title; renderTg(); } });
const _rp5 = renderProfile;
renderProfile = function (soft) { _rp5(soft); if (!soft && !document.activeElement?.closest?.('#tg')) renderTg(); };
renderTg();

// ===================== Итоги месяца друга =====================
// Что друг слушает, ВК не говорит — итоги строим по трекам, которые он добавил за этот месяц
let frRecapTracks = [], frRecapDone = false;
function renderFriendRecap(tracks, done) {
  if (tracks) { frRecapTracks = tracks; frRecapDone = done; }
  const d = new Date(), from = new Date(d.getFullYear(), d.getMonth(), 1).getTime() / 1000;
  $('frRecapMonth').textContent = MONTHS[d.getMonth()];
  if (!frRecapDone) { $('frRecap').innerHTML = '<div class="rc-sub">Анализируем…</div>'; return; }
  const added = frRecapTracks.filter((t) => t.added >= from);
  if (!added.length) { $('frRecap').innerHTML = `<div class="empty" style="margin:6px 0">В ${MONTHS[d.getMonth()] === 'май' ? 'мае' : MONTHS[d.getMonth()].replace(/ь$/, 'е').replace(/й$/, 'е').replace(/т$/, 'те')} друг ещё ничего не добавил</div>`; return; }
  const w = {}; added.forEach((t) => splitArtists(t.artist).forEach((a) => { w[a] = (w[a] || 0) + 1; }));
  const artists = Object.entries(w).sort((a, b) => b[1] - a[1]);
  needGenres(artists.slice(0, 30).map(([a]) => a));
  const gs = genreShares(w);
  const g = gs[0], ar = artists[0] && artists[0][0];
  const last = [...added].sort((x, y) => y.added - x.added)[0];
  $('frRecap').innerHTML = `
    <div class="rc-label">Добавлено за месяц</div>
    <div class="rc-big">${added.length} ${plural(added.length, 'трек', 'трека', 'треков')}</div><div class="rc-sub">в «Мою музыку» друга</div>
    <div class="rc-tiles">
      <div class="rc-tile"><div class="rc-label">Главный жанр</div><b>${g ? esc(g.n) : 'Определяем…'}</b>${g ? `<small>${g.p}% треков</small>` : ''}</div>
      <div class="rc-tile"><div class="rc-label">Любимый исполнитель</div><b>${ar ? esc(ar) : '—'}</b>${ar ? `<small>${w[ar]} ${plural(w[ar], 'трек', 'трека', 'треков')}</small>` : ''}</div>
    </div>
    ${last ? `<div class="rc-label" style="margin-top:12px">Последний добавленный</div>
    <div class="rc-fav" style="margin-bottom:0"><img src="${esc(last.cover || DEFAULT_COVER)}" alt=""><div class="rc-t"><div>${esc(last.title)}</div><div>${esc(last.artist)}</div></div></div>` : ''}`;
}
function plural(n, one, few, many) { const m10 = n % 10, m100 = n % 100; return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? few : many; }
player.onGenres(() => { if (!$('friendSheet').hidden && frRecapDone) { clearTimeout(renderFriendRecap.t); renderFriendRecap.t = setTimeout(() => renderFriendRecap(), 800); } });

// ===================== Страница исполнителя =====================
let artistOpen = null;
function openArtist(name, id) {
  name = String(name || '').trim(); if (!name) return;
  artistOpen = { name, id: id || '', tracks: [] };
  $('arName').textContent = name; $('arSub').textContent = 'Загружаем…';
  $('arBanner').style.backgroundImage = '';
  $('arAlbumsWrap').hidden = true; $('arTracks').innerHTML = ''; $('arCount').textContent = '';
  const sh = $('artistSheet'); sh.classList.remove('closing'); sh.hidden = false; sh.scrollTop = 0;
  player.cmd('artist', { name, id });
}
$('artistBack').onclick = () => {
  const sh = $('artistSheet'); sh.classList.add('closing');
  setTimeout(() => { sh.hidden = true; sh.classList.remove('closing'); }, 240);
  artistOpen = null;
};
player.onArtist((a) => {
  if (!artistOpen || tkey(a.name || '') !== tkey(artistOpen.name) && a.id !== artistOpen.id) return;
  if (a.error) { $('arSub').textContent = 'Не удалось найти исполнителя в VK Музыке'; return; }
  Object.assign(artistOpen, a);
  $('arName').textContent = a.name;
  $('arBanner').style.backgroundImage = a.photo ? `linear-gradient(180deg, rgba(0,0,0,.1), #000), url("${a.photo.replace(/"/g, '%22')}")` : '';
  $('arSub').textContent = a.loading ? 'Загружаем треки…' : `${a.tracks.length} ${plural(a.tracks.length, 'трек', 'трека', 'треков')}` + (a.albums.length ? ` · ${a.albums.length} ${plural(a.albums.length, 'релиз', 'релиза', 'релизов')}` : '');
  $('arAlbumsWrap').hidden = !a.albums.length;
  $('arAlbums').innerHTML = a.albums.map((p) => `<div class="ar-alb"><img src="${esc(p.cover || DEFAULT_COVER)}" loading="lazy" alt=""><b>${esc(p.title)}</b><small>${p.year}${p.type === 'single' ? ' · сингл' : p.count > 1 ? ' · ' + p.count + ' тр.' : ''}</small></div>`).join('');
  $('arCount').textContent = a.tracks.length || '';
  $('arTracks').innerHTML = a.loading ? '<div class="empty">Загружаем…</div>' : a.tracks.length ? a.tracks.map((t, i) => `
    <div class="row ar-row" data-i="${i}"><div class="row-art"><img src="${esc(t.cover || DEFAULT_COVER)}" loading="lazy" alt=""></div>
      <div class="row-text"><div class="row-title">${esc(t.title)}</div><div class="row-artist">${esc(t.artist)}</div></div>
      <div class="row-dur">${esc(t.duration)}</div></div>`).join('') : '<div class="empty">Треков нет</div>';
});
function playArtistAt(i) {
  const a = artistOpen; if (!a || !a.tracks[i]) return;
  const t = a.tracks[i];
  holdSource('card', a.name);
  pending = { paused: false, until: Date.now() + 8000, track: { title: t.title, artist: t.artist, artwork: t.cover || state.artwork } };
  render({ ...state }); renderSource(); updateMini();
  NP.play(a.tracks, i, { shuffle: false, source: 'card', sourceTitle: a.name });
}
$('arTracks').addEventListener('click', (e) => { const r = e.target.closest('.ar-row'); if (r) playArtistAt(+r.dataset.i); });
$('arPlay').onclick = () => playArtistAt(0);
// Откуда открыть: имя исполнителя в плеере, «Любимые исполнители» в профиле и у друга
$('artist').addEventListener('click', () => { if (state.artist) openArtist(splitArtists(state.artist)[0]); });
['pfArtists', 'frArtists'].forEach((id) => $(id).addEventListener('click', (e) => {
  const b = e.target.closest('.pf-bar'); if (!b) return;
  const n = b.querySelector('span'); if (n) openArtist(n.childNodes[0].textContent);
}));

// ---------- Подсказка «исполнитель» в поиске ----------
let hintArtist = null;
player.onArtistHint((a) => {
  const box = $('artistHint');
  if (a.q !== lastQuery) return; // ответ на старый запрос
  if (!a.id || $('searchBox').hidden) { box.hidden = true; hintArtist = null; return; }
  hintArtist = a;
  const img = a.photo || a.cover;
  box.innerHTML = `<span class="arh-ava"${img ? ` style="background-image:url('${esc(img).replace(/'/g, '%27')}')"` : ''}></span>
    <span class="arh-text"><b>${esc(a.name)}</b><small>Исполнитель${a.releases ? ` · ${a.releases} ${plural(a.releases, 'релиз', 'релиза', 'релизов')}` : ''}</small></span>
    <span class="arh-go">Профиль ›</span>`;
  box.hidden = false;
});
$('artistHint').onclick = () => { if (hintArtist) openArtist(hintArtist.name, hintArtist.id); };

// ВК не смог загрузить трек — «Пульс» включает другую его копию
player.onSkip((a) => toast(`«${a.title}» не загрузился у ВК — ищем другую копию`));

// Профиль на больших экранах — карточки-блоки: заголовок раздела + его содержимое в одной обёртке
(() => {
  const pv = $('profileView'); if (!pv) return;
  for (const h of [...pv.querySelectorAll(':scope > h3.sec-title')]) {
    const block = document.createElement('div'); block.className = 'pf-block';
    pv.insertBefore(block, h);
    let n = h; const items = [];
    do { items.push(n); n = n.nextElementSibling; } while (n && !n.matches('h3.sec-title, .sheet-hint'));
    items.forEach((x) => block.appendChild(x));
  }
  // «Друзья» — на всю ширину, остальное раскладывается в две колонки
  const fr = $('pfFriends'); if (fr && fr.parentElement.classList.contains('pf-block')) fr.parentElement.classList.add('pf-wide');
})();

// Плашка подписки — кнопка: открывает управление подпиской VK в браузере
$('checkSubscription').onclick = () => checkSub(true);
$('subCard').addEventListener('click', () => player.openSubs());
$('boostyBtn')?.addEventListener('click', () => player.openBoosty());

// ---------- Пульт с телефона ----------
function renderRemote(r) {
  $('remoteSwitch').classList.toggle('on', !!r.enabled);
  $('remoteBox').hidden = !r.enabled;
  $('rmCard').classList.toggle('on', !!r.enabled);
  $('rmStatus').textContent = r.enabled ? 'Пульт включён — отсканируйте код' : 'Пауза, треки, громкость и поиск — прямо с дивана';
  if (r.enabled) { $('remoteQr').src = r.qr || ''; $('remoteUrl').textContent = r.url.replace(/^https?:\/\//, '').replace(/\/?\?k=.*/, ''); }
}
$('remoteSwitch').onclick = async () => {
  const on = !$('remoteSwitch').classList.contains('on');
  const r = await player.remoteSet({ enabled: on });
  renderRemote(r);
  if (on && !r.url) toast('Не получилось включить пульт');
};
$('remoteNew').onclick = async () => { renderRemote(await player.remoteSet({ enabled: true, newKey: true })); toast('Новый код готов — отсканируйте его заново'); };
const _os2 = openSettings;
openSettings = async function () { player.remoteGet().then(renderRemote); return _os2(); };

// ---------- Метки «новое»: красный кружок на шестерёнке и у новых разделов настроек — показываются всегда ----------
$('newDot').hidden = false;
document.getElementById('settings').classList.add('show-new');

// ---------- Команды с пульта: выполняем так же, как нажатия в окне ----------
player.onRemoteCmd(({ type, value }) => {
  const click = (id) => { const b = $(id); if (b && !b.hidden) b.click(); };
  if (type === 'toggle') click('playBtn');
  else if (type === 'next') click('nextBtn');
  else if (type === 'prev') click('prevBtn');
  else if (type === 'shuffle') click('shufBtn2');
  else if (type === 'add') { const b = $('addBtn2'); if (b && !b.hidden && !b.classList.contains('done')) b.click(); } // с пульта только добавляем — случайно удалить нельзя
  // кнопка Микса живёт на вкладке «Моя музыка» и может быть скрыта — вызываем её действие напрямую
  else if (type === 'mix') { if (!(state.source === 'mix' && state.title)) $('mixCard').onclick(); }
  else if (type === 'card') {
    const i = (discoverData.daily || []).findIndex((c) => c.title === value);
    if (i >= 0) $('dailyCards').onclickCard({ target: { closest: () => ({ dataset: { card: i } }) } });
  }
  else if (type === 'seek') player.cmd('seek', value);
  else if (type === 'seekRel') player.cmd('seek', Math.max(0, Math.min((state.duration || 0) - 1, (state.position || 0) + value)));
  else if (type === 'volume') { els.vol.value = Math.round(value * 1000); els.vol.dispatchEvent(new Event('input', { bubbles: true })); }
});
// пульту — то, что знает только интерфейс
setInterval(() => {
  if (!$('remoteSwitch') || !$('remoteSwitch').classList.contains('on')) return;
  const owned = $('addBtn2') && $('addBtn2').classList.contains('done');
  const cards = (discoverData.daily || []).filter((c) => /Для вас|Открытия|Новинки/.test(c.title)).map((c) => c.title);
  player.remoteExtra({ shuffle: shuffleOn, owned, cards, mix: state.source === 'mix', volume: els.vol.value / 1000, artwork: (hiRes && hiRes.url) || '' });
}, 700);
player.remoteGet().then(renderRemote).catch(() => {});

// ---------- Затемнение с кругом загрузки, пока включается подборка / Микс / трек ----------
let loader = null;
function showLoader(title) {
  loader = { was: state.title, at: Date.now() };
  $('lvText').textContent = title ? `Включаем «${title}»…` : 'Включаем…';
  $('loadVeil').classList.add('show');
  clearTimeout(showLoader.t); showLoader.t = setTimeout(hideLoader, 12000); // на всякий случай не висим вечно
}
function hideLoader() { loader = null; $('loadVeil').classList.remove('show'); }
player.onState(() => {
  if (!loader) return;
  // заиграл другой трек (или тот же заново, но прошло больше секунды) — загрузка закончилась
  if (state.title && !state.paused && (state.title !== loader.was || Date.now() - loader.at > 2500)) hideLoader();
});
$('loadVeil').addEventListener('click', hideLoader); // можно закрыть нажатием


$('backApp').onclick = () => player.win('back-to-app');

// ---------- «Недавно прослушанные» (в «Моей музыке») ----------
let recent = [];
try { recent = JSON.parse(localStorage.getItem('recent') || '[]'); } catch {}
let recentKey = '';
player.onState(() => {
  if (state.paused || !state.title) return;
  const k = normKey(state);
  if (k === recentKey) return;
  recentKey = k;
  const c = NP.active && NP.current();
  const id = c && (c.vkId || (/^aid:/.test(c.id) ? c.id : '')) || 'name:' + k;
  const cover = (hiRes && hiRes.key === `${state.artist}|${state.title}` && hiRes.url) || state.artwork || (c && c.cover) || '';
  recent = [{ id, title: state.title, artist: state.artist, cover }, ...recent.filter((x) => normKey(x) !== k)].slice(0, 20);
  try { localStorage.setItem('recent', JSON.stringify(recent)); } catch {}
  if (tab === 'my') renderRecent();
});
function renderRecent() {
  const box = $('recentBox');
  box.hidden = tab !== 'my' || !recent.length || !!lastQuery;
  if (box.hidden) return;
  const k = state.title ? normKey(state) : '';
  $('recentRow').innerHTML = recent.map((t, i) => `<button class="rc${normKey(t) === k ? ' on' : ''}" data-i="${i}" title="${esc(t.artist)} — ${esc(t.title)}">
    <i style="background-image:url('${String(t.cover || '').replace(/['"()]/g, encodeURIComponent)}')"></i><b>${esc(t.title)}</b><small>${esc(t.artist)}</small></button>`).join('');
}
// листание ленты: колёсико мыши (вертикальное → горизонтально, плавно) и перетаскивание
(() => {
  const row = $('recentRow');
  let target = 0, anim = 0;
  const edge = () => row.classList.toggle('at-end', row.scrollLeft + row.clientWidth >= row.scrollWidth - 4);
  row.addEventListener('scroll', edge, { passive: true });
  row.addEventListener('wheel', (e) => {
    if (row.scrollWidth <= row.clientWidth) return;
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const max = row.scrollWidth - row.clientWidth;
    if ((d < 0 && row.scrollLeft <= 0) || (d > 0 && row.scrollLeft >= max)) return; // у края — даём листать страницу
    e.preventDefault();
    if (!anim) target = row.scrollLeft;
    target = Math.max(0, Math.min(max, target + d * 1.2));
    if (!anim) { row.style.scrollSnapType = 'none'; const tick = () => { const dx = target - row.scrollLeft; if (Math.abs(dx) < 0.6) { row.scrollLeft = target; anim = 0; row.style.scrollSnapType = ''; return; } row.scrollLeft += dx * 0.22; anim = requestAnimationFrame(tick); }; anim = requestAnimationFrame(tick); }
  }, { passive: false });
  let down = null, moved = false;
  row.addEventListener('pointerdown', (e) => { if (e.button !== 0) return; down = { x: e.clientX, left: row.scrollLeft }; moved = false; });
  window.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.clientX - down.x;
    if (!moved && Math.abs(dx) > 5) { moved = true; row.classList.add('drag'); }
    if (moved) row.scrollLeft = down.left - dx;
  });
  window.addEventListener('pointerup', () => { if (!down) return; down = null; if (moved) setTimeout(() => row.classList.remove('drag'), 0); });
  new ResizeObserver(edge).observe(row);
})();
$('recentRow').addEventListener('click', (e) => {
  const b = e.target.closest('.rc'); if (!b) return;
  const t = recent[+b.dataset.i]; if (!t) return;
  if (isPlaying(t) && state.hasMedia) return optimisticToggle();
  setShuffle(false);
  pending = { paused: false, until: Date.now() + 8000, track: { title: t.title, artist: t.artist, artwork: t.cover || state.artwork } };
  render({ ...state }); updateMini();
  NP.play(recent.slice(), +b.dataset.i, { shuffle: false, source: 'list', sourceTitle: 'Недавно прослушанные' });
});
