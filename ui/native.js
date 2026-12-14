// Собственный плеер «Пульса»: единый <audio> по прямым ссылкам из API ВК.
// Играет все списки: «Моя музыка», поиск, исполнитель, чарт, подборки дня, VK Микс, друг, «Слушать вместе».
(function () {
  const audio = new Audio();
  audio.preload = 'auto';
  const NP = window.NP = {
    active: false,
    hooks: { owned: () => false, volume: () => 1, toast: () => {}, onVolume: () => {} },
  };
  let list = [], order = [], pos = 0, shuffle = false, source = 'list', sourceTitle = '';
  let cur = null;
  let startAt = 0;         // продолжить трек с этого места (после перезапуска)          // текущий трек (с url, cover, dur)
  let token = 0;           // защита от гонок: каждая загрузка — новый номер
  let fails = 0;           // подряд неудачных треков — чтобы не крутиться по кругу
  const cache = new Map(); // id → { url, cover, dur, at }

  const urlFresh = (c) => {
    if (!c || !c.url) return false;
    const m = /[?&]expires=(\d+)/.exec(c.url);
    const exp = m ? +m[1] : c.at + 3 * 3600e3;
    return exp - Date.now() > 120e3 && Date.now() - c.at < 6 * 3600e3;
  };
  async function resolve(ts) {
    const need = ts.filter((t) => t && /^aid:-?\d+_\d+$/.test(t.id) && !urlFresh(cache.get(t.id)));
    if (need.length) {
      const got = await window.player.nativeResolve(need.map((t) => ({ id: t.id, key: t.key || '' })));
      for (const g of got) cache.set(g.id, { url: g.url, cover: g.cover, dur: g.dur, title: g.title, artist: g.artist, at: Date.now() });
    }
    return ts.map((t) => t && cache.get(t.id));
  }
  const norm = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-zа-я0-9]+/g, '');
  // тот же трек другой загрузкой (если эта не играет или недоступна)
  async function alternative(t, exclude) {
    const items = await window.player.nativeSearch(`${t.artist} ${t.title}`);
    const k = norm(t.title), a = norm(t.artist);
    const candidates = items.filter((x) => x.id !== exclude && norm(x.title).startsWith(k.slice(0, 14)) &&
      (norm(x.artist).includes(a.slice(0, 6)) || norm(x.title) === k));
    const exact = candidates.filter((x) => norm(x.title) === k && norm(x.artist).includes(a.slice(0, 6)));
    const tracks = [...exact, ...candidates.filter((x) => !exact.includes(x))].slice(0, 5);
    const missing = tracks.filter((x) => !x.url);
    const resolved = await resolve(missing).catch(() => []);
    const urls = new Map(missing.map((x, i) => [x.id, resolved[i]]));
    for (const x of tracks) {
      if (x.url) return x;
      const link = urls.get(x.id);
      if (link?.url) return { ...x, url: link.url, dur: link.dur || x.dur, cover: x.cover || link.cover };
    }
    return null;
  }

  let lastSent = '', lastSentAt = 0;
  function emit(force) {
    if (!NP.active || !cur) return;
    const st = {
      id: cur.vkId || (/^aid:/.test(cur.id || '') ? cur.id : ''), key: cur.key || '',
      source, sourceTitle, owned: !!NP.hooks.owned(cur), title: cur.title, artist: cur.artist, artwork: cur.cover || '',
      position: audio.currentTime || 0, duration: audio.duration && isFinite(audio.duration) ? audio.duration : (cur.dur || 0),
      paused: audio.paused, volume: audio.volume, hasMedia: true, native: true,
    };
    const k = JSON.stringify(st);
    if (!force && k === lastSent) return;
    // позиция меняется постоянно — чаще 4 раз в секунду не шлём
    if (!force && Date.now() - lastSentAt < 240 && st.paused === JSON.parse(lastSent || '{}').paused && st.title === cur.title) return;
    lastSent = k; lastSentAt = Date.now();
    window.player.nativeState(st);
  }
  for (const ev of ['play', 'pause', 'loadedmetadata', 'seeked', 'volumechange']) audio.addEventListener(ev, () => emit(true));
  audio.addEventListener('timeupdate', () => emit(false));
  audio.addEventListener('ended', () => step(1, true));
  audio.addEventListener('error', () => onError());

  async function load(p, autoplay = true) {
    const my = ++token;
    pos = p;
    const t = list[order[pos]];
    if (!t) return;
    cur = { ...t, url: '', cover: t.cover || '', dur: 0 };
    emit(true);
    let [c] = await resolve([t]).catch(() => [null]);
    if (my !== token) return;
    if (!c || !c.url) {
      // трек недоступен (нет прав, удалён) — ищем другую загрузку, иначе следующий
      const byName = !/^aid:/.test(t.id);
      if (!byName) { skipBroken(); return; }
      const alt = await alternative(t, t.id).catch(() => null);
      if (my !== token) return;
      if (alt) { c = { url: alt.url, cover: alt.cover, dur: alt.dur, at: Date.now(), vkId: alt.id, key: alt.key }; if (byName) cache.set(t.id, c); else NP.hooks.toast('Этот трек недоступен — включаю другую загрузку'); }
      else { if (++fails > 6) { fails = 0; return; } return step(1, true); }
    }
    // vkId — настоящий трек ВК (для треков, найденных по названию): нужен, чтобы добавить его в «Мою музыку»
    cur = { ...t, url: c.url, cover: t.cover || c.cover || '', dur: c.dur || 0, retried: false, vkId: c.vkId || (/^aid:/.test(t.id) ? t.id : ''), key: c.key || t.key };
    audio.src = c.url;
    audio.volume = NP.hooks.volume();
    if (startAt) { const at = startAt; startAt = 0; audio.addEventListener('loadedmetadata', () => { if (my === token) audio.currentTime = at; }, { once: true }); }
    wantPlay = !!autoplay; lastProgressAt = loadAt = Date.now();
    if (autoplay) audio.play().catch(() => {});
    // заранее берём ссылки на следующие треки — переключение без задержки
    if (source === 'mix' && order.length - pos <= 3) moreMix();
    const next = [1, 2].map((d) => list[order[(pos + d) % order.length]]);
    setTimeout(() => { if (my === token) resolve(next).catch(() => {}); }, 1500);
  }
  // Трек заглючил (ошибка, не грузится, завис) — просто следующий
  let wantPlay = false, lastProgressAt = 0, lastTime = -1, loadAt = 0;
  // пауза пришла не от нас (наушники, система) — это не зависание
  audio.addEventListener('pause', () => { if (!audio.ended && Date.now() - loadAt > 1500) wantPlay = false; });
  audio.addEventListener('play', () => { wantPlay = true; lastProgressAt = Date.now(); });
  function skipBroken() {
    if (!NP.active) return;
    if (++fails > 6) { fails = 0; wantPlay = false; audio.pause(); NP.hooks.toast('Треки не загружаются — проверьте интернет'); return; }
    NP.hooks.toast('Трек не загрузился — включаю следующий');
    step(1, true);
  }
  audio.addEventListener('timeupdate', () => { if (audio.currentTime !== lastTime) { lastTime = audio.currentTime; lastProgressAt = Date.now(); if (audio.currentTime > 2) fails = 0; } });
  audio.addEventListener('seeking', () => { lastProgressAt = Date.now(); });
  setInterval(() => {
    if (!NP.active || !wantPlay || !cur || !cur.url) return;
    if (Date.now() - lastProgressAt > 10000) { lastProgressAt = Date.now(); skipBroken(); }
  }, 1000);
  async function onError() {
    if (!cur || !NP.active) return;
    const my = token, t = list[order[pos]];
    if (!t) return;
    // ссылка устарела — берём свежую и продолжаем с того же места
    if (!cur.retried) {
      cur.retried = true;
      const at = audio.currentTime || 0;
      cache.delete(t.id);
      const [c] = await resolve([t]).catch(() => [null]);
      if (my !== token) return;
      if (c && c.url) { audio.src = c.url; audio.currentTime = at; audio.play().catch(() => {}); return; }
    }
    skipBroken();
  }
  function makeOrder(startIdx) {
    order = list.map((_, i) => i);
    if (shuffle) {
      order.splice(startIdx, 1);
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      order.unshift(startIdx);
      return 0;
    }
    return startIdx;
  }
  let mixLoading = null;
  async function moreMix() {
    if (!mixLoading) {
      const queue = list;
      mixLoading = window.player.nativeMix().then((got) => {
        if (!NP.active || source !== 'mix' || list !== queue) return;
        const have = new Set(list.map((t) => t.id));
        for (const g of got) {
          if (have.has(g.id)) continue;
          have.add(g.id);
          if (g.url) cache.set(g.id, { url: g.url, cover: g.cover, dur: g.dur, at: Date.now() });
          list.push(g);
          order.push(list.length - 1);
        }
      }).catch(() => {}).finally(() => { mixLoading = null; });
    }
    return mixLoading;
  }
  async function step(d, auto) {
    if (!order.length) return;
    if (!auto) fails = 0;
    if (source === 'mix') {
      // Микс не повторяется по кругу: в конце подгружаем следующую пачку
      if (pos + d >= order.length) { const my = token; await moreMix(); if (my !== token) return; }
      if (pos + d < 0) return load(0);
      if (pos + d < order.length) return load(pos + d);
    }
    load((pos + d + order.length) % order.length);
  }

  // Начать список: tracks — массив треков интерфейса ({ id, key?, title, artist, cover })
  NP.play = function (tracks, index, opts = {}) {
    // треки без id ВК (например, чарт со страницы) находим поиском по названию
    list = (tracks || []).filter((t) => t && t.title);
    if (!list.length) return false;
    for (const t of list) {
      if (t.url && !urlFresh(cache.get(t.id))) cache.set(t.id, { url: t.url, cover: t.cover, dur: t.dur, at: Date.now() });
    }
    const start = Math.max(0, list.findIndex((t) => t.id === (tracks[index] || {}).id));
    source = opts.source || (opts.shuffle ? 'shuffle' : 'list');
    sourceTitle = opts.sourceTitle || '';
    if (opts.shuffle != null) shuffle = !!opts.shuffle;
    fails = 0;
    if (!NP.active) { NP.active = true; window.player.setEngine('native'); }
    startAt = opts.at || 0;
    load(makeOrder(start), !opts.paused);
    return true;
  };
  // Один трек по названию (пульт, «Слушать вместе»)
  NP.playSearch = async function ({ artist, title }, opts = {}) {
    const alt = await alternative({ artist, title }, '').catch(() => null);
    if (opts.isCurrent && !opts.isCurrent()) return false;
    if (!alt) {
      if (!opts.quiet) NP.hooks.toast('Не нашёл этот трек');
      return false;
    }
    cache.set(alt.id, { url: alt.url, cover: alt.cover, dur: alt.dur, at: Date.now() });
    return NP.play([alt], 0, { source: 'list', sourceTitle: '', ...opts });
  };
  // VK Микс своим плеером
  NP.playMix = async function () {
    const got = await window.player.nativeMix().catch(() => []);
    if (!got.length) return false;
    for (const g of got) if (g.url) cache.set(g.id, { url: g.url, cover: g.cover, dur: g.dur, at: Date.now() });
    const first = (await resolve(got.slice(0, 5)).catch(() => [])).findIndex((g) => g?.url);
    if (first < 0) return false;
    return NP.play(got, first, { source: 'mix', sourceTitle: 'VK Микс', shuffle: false });
  };
  // Отдать звук плееру ВК (VK Микс, подборки)
  NP.stop = function () {
    if (!NP.active) return;
    NP.active = false; token++;
    wantPlay = false; audio.pause(); audio.removeAttribute('src'); audio.load();
  };
  NP.cmd = function ({ type, value }) {
    if (type === 'stop') return NP.stop();
    if (type === 'playSearch') return NP.playSearch(value || {});
    if (type === 'volume') {
      const v = Math.max(0, Math.min(1, +value || 0));
      audio.volume = v;
      NP.hooks.onVolume && NP.hooks.onVolume(v);
      return;
    }
    if (type === 'volDelta') {
      const base = NP.active ? audio.volume : (NP.hooks.volume ? NP.hooks.volume() : audio.volume);
      const p = Math.cbrt(base) + (+value || 0);
      const v = Math.max(0, Math.min(1, Math.pow(Math.max(0, Math.min(1, p)), 3)));
      audio.volume = v;
      NP.hooks.onVolume && NP.hooks.onVolume(v);
      return;
    }
    if (type === 'setShuffle') {
      shuffle = !!value;
      if (!NP.active) return;
      const now = order[pos];
      if (source === 'list' || source === 'shuffle') source = shuffle ? 'shuffle' : 'list';
      pos = makeOrder(now == null ? 0 : now);
      emit(true);
      return;
    }
    if (type === 'resume' || (!NP.active && (type === 'toggle' || type === 'next' || type === 'prev'))) {
      NP.hooks.resume && NP.hooks.resume();
      return;
    }
    if (!NP.active) return;
    if (type === 'toggle') { if (audio.paused) { wantPlay = true; lastProgressAt = Date.now(); audio.play().catch(() => {}); } else { wantPlay = false; audio.pause(); } }
    else if (type === 'next') step(1);
    else if (type === 'prev') { if ((audio.currentTime || 0) > 3) audio.currentTime = 0; else step(-1); }
    else if (type === 'seek') { const v = Math.max(0, +value || 0); if (isFinite(v)) audio.currentTime = v; }
  };
  NP.setShuffle = (v) => { shuffle = !!v; };
  NP.refreshOwned = () => emit(true);
  NP.current = () => cur;
  window.player.onNativeCmd((c) => NP.cmd(c));
})();
