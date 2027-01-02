// Чистый слой работы с API VK Музыки без DOM-скрапинга и скрытых кликов.
// Все запросы идут через переданный callApi(method, params) с веб-сессией пользователя.

const DAILY_TITLES = new Set(['Для вас', 'Открытия', 'Новинки']);
const isTrackChart = (block) => /^чарт\s+(?:vk|вк)\s+музыки$/iu.test(block?.title?.trim() || '');
const fmtDur = (s) => `${Math.floor((s || 0) / 60)}:${String(Math.floor((s || 0) % 60)).padStart(2, '0')}`;
const tk = (x) => String(x || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const vkName = (user) => [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim();
const vkAvatar = (user) => [user?.photo_200, user?.photo_100].find((url) => /^https:\/\//.test(url || '')) || '';
const audioItems = (r) => (Array.isArray(r) ? r : Array.isArray(r?.items) ? r.items : []);

function apiTrack(a) {
  return {
    id: `aid:${a.owner_id}_${a.id}`,
    aid: a.id,
    owner: a.owner_id,
    key: a.access_key || '',
    title: a.title + (a.subtitle ? ` (${a.subtitle})` : ''),
    artist: a.artist || '',
    dur: a.duration || 0,
    url: a.url || '',
    cover: (a.album?.thumb && (a.album.thumb.photo_600 || a.album.thumb.photo_300 || a.album.thumb.photo_135 || a.album.thumb.photo_68)) || '',
  };
}

function trackForList(a) {
  const { url, ...track } = apiTrack(a);
  return {
    ...track,
    duration: fmtDur(track.dur),
    added: a.date || 0,
    artists: (a.main_artists || []).map((m) => ({ name: m.name, id: m.id })),
  };
}

function tracksInChart(response, block) {
  const byId = new Map((response.audios || []).map((a) => [`${a.owner_id}_${a.id}`, a]));
  return block.audios_ids.slice(0, 100).map((id) => byId.get(id)).filter(Boolean).map(trackForList);
}

class VkApi {
  constructor({ callApi, log = () => {} }) {
    this.callApi = callApi;
    this.log = log;
    this.reset();
  }

  reset() {
    this.myOwnerId = 0;
    this.myTracks = [];
    this.recentlyDeleted = new Map();
    this.artistIdCache = new Map();
    this.inFlightMy = null;
  }

  async getProfile() {
    const res = await this.callApi('users.get', { fields: 'photo_200,photo_100' });
    const user = Array.isArray(res) ? res[0] : null;
    const name = user && vkName(user);
    if (!(Number(user?.id) > 0) || !name) throw new Error('ВК не вернул профиль');
    this.myOwnerId = Number(user.id);
    return { id: String(user.id), name, avatar: vkAvatar(user) };
  }

  async getMyOwnerId() {
    if (this.myOwnerId > 0) return this.myOwnerId;
    try {
      const p = await this.getProfile();
      return Number(p.id) || 0;
    } catch {
      return this.myOwnerId || 0;
    }
  }

  // Все аудиозаписи владельца (по 500 за запрос, до 3 параллельно — большие библиотеки не обрезаются)
  async getAllAudio(ownerId, onFirst) {
    const P = 500;
    const base = ownerId ? { owner_id: ownerId } : {};
    const first = await this.callApi('audio.get', { ...base, count: P });
    const firstItems = audioItems(first);
    const total = Number(first?.count) || firstItems.length;
    if (!ownerId && firstItems[0]?.owner_id > 0 && !this.myOwnerId) {
      this.myOwnerId = Number(firstItems[0].owner_id);
    }
    if (onFirst && total > P) onFirst({ count: total, items: firstItems });
    const pages = [];
    for (let off = P; off < total; off += P) pages.push(off);
    const rest = [];
    for (let i = 0; i < pages.length; i += 3) {
      const batch = pages.slice(i, i + 3);
      const got = await Promise.all(
        batch.map((off) => this.callApi('audio.get', { ...base, count: P, offset: off }).catch(() => ({ items: [] })))
      );
      rest.push(...got);
      if (got.some((r) => !audioItems(r).length)) break;
    }
    const items = [...firstItems, ...rest.flatMap((r) => audioItems(r))];
    return { count: total, items };
  }

  async getMyAudio() {
    if (this.inFlightMy) return this.inFlightMy;
    this.inFlightMy = (async () => {
      const r = await this.getAllAudio(0);
      const tracks = r.items.map(trackForList);
      this.myTracks = tracks;
      const seconds = r.items.reduce((s, a) => s + (a.duration || 0), 0);
      return { tracks, count: r.count || tracks.length, seconds };
    })().finally(() => { this.inFlightMy = null; });
    return this.inFlightMy;
  }

  async getFriends() {
    const friends = [];
    const count = 500;
    let offset = 0;
    let total;
    do {
      const page = await this.callApi('friends.get', { fields: 'photo_100,can_see_audio', order: 'hints', count, offset });
      if (!Array.isArray(page?.items) || !Number.isInteger(page.count)) throw new Error('ВК не вернул список друзей');
      for (const user of page.items) {
        if (!(Number(user.id) > 0) || !(Number(user.can_see_audio) > 0) || user.deactivated) continue;
        const name = vkName(user);
        if (name) friends.push({ id: String(user.id), name, avatar: vkAvatar(user), sub: '' });
      }
      offset += page.items.length;
      total = page.items.length ? page.count : offset;
    } while (offset < total);
    return friends;
  }

  async getFriendAudio(fid, onProgress) {
    const owner = Number(fid);
    if (!Number.isSafeInteger(owner) || owner <= 0) {
      return { fid: String(fid), tracks: [], done: true, error: 'bad-id' };
    }
    try {
      const r = await this.getAllAudio(owner, (first) => {
        if (onProgress) onProgress({ fid: String(fid), tracks: first.items.map(trackForList), done: false, total: first.count });
      });
      return { fid: String(fid), tracks: r.items.map(trackForList), done: true, total: r.count };
    } catch (e) {
      if (/(?:^|:\s*)(?:15|201|30)\b|Access denied|private/i.test(e.message)) {
        return { fid: String(fid), tracks: [], done: true, error: 'closed' };
      }
      throw e;
    }
  }

  async getChart(explore) {
    if (!explore?.id) return [];
    let cursor = '';
    for (let page = 0; page < 5; page++) {
      const data = await this.callApi('catalog.getSection', { section_id: explore.id, ...(cursor ? { start_from: cursor } : {}) });
      const blocks = data.section?.blocks || [];
      const chart = blocks.find((block) => isTrackChart(block) && Array.isArray(block.audios_ids));
      if (chart) {
        const preview = tracksInChart(data, chart);
        const full = blocks.filter(isTrackChart).flatMap((b) => b.actions || [])
          .find((a) => a.action?.type === 'open_section' && a.section_id);
        if (!full) return preview;
        try {
          const response = await this.callApi('catalog.getSection', { section_id: full.section_id });
          const list = response.section?.blocks?.find((block) => isTrackChart(block) && Array.isArray(block.audios_ids));
          const tracks = list ? tracksInChart(response, list) : [];
          return tracks.length > preview.length ? tracks : preview;
        } catch (e) {
          if (!preview.length) throw e;
          this.log('vk full chart', e.message);
          return preview;
        }
      }
      const next = data.section?.next_from;
      if (!next || next === cursor) break;
      cursor = next;
    }
    return [];
  }

  async getDiscover() {
    const home = await this.callApi('catalog.getAudio', { need_blocks: 1 });
    const sections = home?.catalog?.sections;
    if (!Array.isArray(sections)) throw new Error('ВК не вернул каталог музыки');
    const daily = (home.playlists || [])
      .filter((p) => DAILY_TITLES.has(p.title) && p.type === 'generated')
      .map((p) => ({
        title: p.title,
        cover: p.photo?.photo_600 || p.photo?.photo_300 || '',
        playlist: { owner: p.owner_id, id: p.id, key: p.access_key || '' },
      }));
    const explore = sections.find((s) => /[?&]section=explore(?:&|$)/.test(s.url || ''));
    const chart = await this.getChart(explore).catch((e) => { this.log('vk chart', e.message); return null; });
    return { daily, chart };
  }

  async search(q, count = 100) {
    const query = String(q || '').trim().slice(0, 200);
    if (!query) return [];
    const r = await this.callApi('audio.search', { q: query, count });
    return audioItems(r).map(trackForList);
  }

  async searchPlayable(q, count = 20) {
    const query = String(q || '').trim().slice(0, 200);
    if (!query) return [];
    const r = await this.callApi('audio.search', { q: query, count });
    return audioItems(r).map(apiTrack);
  }

  async resolveTracks(list) {
    const ids = (Array.isArray(list) ? list : [])
      .slice(0, 50)
      .map((t) => String(t?.id || '').replace(/^aid:/, '') + (t?.key ? '_' + t.key : ''))
      .filter((x) => /^-?\d+_\d+(_[\w-]+)?$/.test(x));
    if (!ids.length) return [];
    const r = await this.callApi('audio.getById', { audios: ids.join(',') });
    return audioItems(r).map(apiTrack);
  }

  async getMix(count = 20) {
    const r = await this.callApi('audio.getStreamMixAudios', { mix_id: 'common', count: [40, 80].includes(count) ? count : 20 });
    return audioItems(r).map(apiTrack);
  }

  async getPlaylist(playlist) {
    const ownerId = Number(playlist?.owner);
    const playlistId = Number(playlist?.id);
    if (!Number.isSafeInteger(ownerId) || !ownerId || !Number.isSafeInteger(playlistId) || !playlistId) return [];
    const key = String(playlist?.key || '').slice(0, 128);
    const params = { owner_id: ownerId, playlist_id: playlistId, count: 100 };
    if (key) params.access_key = key;
    const r = await this.callApi('audio.get', params);
    return audioItems(r).map(apiTrack);
  }

  async findArtistId(name) {
    const k = tk(name);
    if (!k) return '';
    for (const t of this.myTracks) {
      for (const a of t.artists || []) {
        if (tk(a.name) === k && a.id) return String(a.id);
      }
    }
    const r = await this.callApi('audio.search', { q: String(name || '').slice(0, 120), count: 30 });
    for (const a of audioItems(r)) {
      for (const m of a.main_artists || []) {
        if (tk(m.name) === k && m.id) return String(m.id);
      }
    }
    return '';
  }

  async getArtistHint(q) {
    const query = String(q || '').trim().slice(0, 120);
    if (!query) return { q };
    const r = await this.callApi('audio.search', { q: query, count: 20 });
    const kq = tk(query);
    const score = {};
    const info = {};
    for (const [i, a] of audioItems(r).entries()) {
      for (const m of a.main_artists || []) {
        if (!m.id) continue;
        const kn = tk(m.name);
        info[m.id] = m.name;
        score[m.id] = (score[m.id] || 0) + (20 - i) + (kn === kq ? 1000 : kn && (kq.includes(kn) || kn.includes(kq)) ? 200 : 0);
      }
    }
    const best = Object.entries(score).sort((a, b) => b[1] - a[1])[0];
    if (!best) return { q };
    const id = best[0];
    const cat = await this.callApi('catalog.getAudioArtist', { artist_id: id, need_blocks: 1 }).catch(() => null);
    const artist = (cat?.artists || []).find((x) => String(x.id) === String(id)) || {};
    const photo = (artist.photo || [])[0];
    const cover = cat?.playlists?.[0]?.photo?.photo_135 || '';
    return {
      q,
      id,
      name: artist.name || info[id],
      photo: photo ? photo.url : '',
      cover,
      releases: (cat?.playlists || []).length,
    };
  }

  async getArtist({ name, id }, onUpdate) {
    const key = tk(name);
    let artistId = id || this.artistIdCache.get(key) || await this.findArtistId(name);
    if (!artistId) return { error: true, name };
    artistId = String(artistId);
    if (key) this.artistIdCache.set(key, artistId);

    const [cat, first] = await Promise.all([
      this.callApi('catalog.getAudioArtist', { artist_id: artistId, need_blocks: 1 }).catch(() => null),
      this.callApi('audio.getAudiosByArtist', { artist_id: artistId, count: 100, offset: 0 }).catch(() => ({ items: [], count: 0 })),
    ]);

    const info = (cat?.artists || []).find((a) => String(a.id) === artistId) || {};
    const photo = (info.photo || []).slice(-1)[0];
    const albums = (cat?.playlists || []).map((p) => ({
      title: p.title,
      year: p.year || '',
      type: p.album?.type || p.type,
      count: p.count,
      cover: p.photo?.photo_300 || p.photo?.photo_270 || p.thumbs?.[0]?.photo_300 || '',
    }));
    const base = { id: artistId, name: info.name || name, photo: photo ? photo.url : '', bio: info.bio || '', albums };
    const firstItems = audioItems(first);
    const tracks = firstItems.map(trackForList);
    const initial = { ...base, tracks: tracks.slice() };
    if (onUpdate) onUpdate(initial);

    const total = Number(first?.count) || tracks.length;
    if (firstItems.length === 100 && tracks.length < total) {
      for (let off = 100; off < 1000; off += 100) {
        const r = await this.callApi('audio.getAudiosByArtist', { artist_id: artistId, count: 100, offset: off }).catch(() => null);
        const batch = audioItems(r);
        if (!batch.length) break;
        tracks.push(...batch.map(trackForList));
        if (batch.length < 100 || tracks.length >= (Number(r?.count) || Infinity)) break;
      }
      const full = { ...base, tracks };
      if (onUpdate) onUpdate(full);
      return full;
    }
    return initial;
  }

  async addOrRemove(info, remove) {
    const owner = await this.getMyOwnerId();
    if (!owner) throw new Error('Нет действующей авторизации ВК');

    const obj = info && typeof info === 'object' ? info : { id: info };
    const aidMatch = /^aid:(-?\d+)_(\d+)$/.exec(String(obj.id || ''));
    let t = {
      ...(this.myTracks.find((x) => x.id === obj.id) || {}),
      ...(aidMatch ? { owner: Number(aidMatch[1]), aid: Number(aidMatch[2]) } : {}),
      ...(obj.owner ? { owner: Number(obj.owner) } : {}),
      ...(obj.aid ? { aid: Number(obj.aid) } : {}),
      ...(obj.title ? { title: obj.title } : {}),
      ...(obj.artist ? { artist: obj.artist } : {}),
      ...(obj.key ? { key: obj.key } : {}),
    };

    if (remove) {
      const same = (x) => {
        const a = tk(x.title), b = tk(t.title), ar = tk(x.artist), br = tk(t.artist);
        return a && b && (a === b || a.startsWith(b) || b.startsWith(a)) && (!br || ar === br || ar.startsWith(br) || br.startsWith(ar));
      };
      let mine = t.owner === owner && t.aid ? t : this.myTracks.find(same);
      if (!mine) {
        await this.getMyAudio();
        mine = this.myTracks.find(same);
      }
      if (!mine || !mine.aid) return 'not-owned';
      await this.callApi('audio.delete', { audio_id: mine.aid, owner_id: owner });
      this.recentlyDeleted.set(tk(mine.title), { ...mine, owner, at: Date.now() });
      this.myTracks = this.myTracks.filter((x) => x.aid !== mine.aid);
      return 'removed';
    }

    // Восстанавливаем только что удалённую свою запись вместо создания дубликата
    const del = t.owner === owner && t.aid ? t : this.recentlyDeleted.get(tk(t.title));
    if (del && del.aid) {
      try {
        await this.callApi('audio.restore', { audio_id: del.aid, owner_id: owner });
        this.recentlyDeleted.delete(tk(del.title));
        return 'added';
      } catch (e) {
        this.log('vk restore failed', e.message);
        if (t.owner === owner || /действующей авторизации|(?:^|:\s*)(?:5|1114|1116):/.test(e.message)) throw e;
      }
    }

    // Если трек без VK ID (например, восстановленный по названию) — находим его поиском
    if (!t.aid || !t.owner) {
      if (!t.title) throw new Error('Нет данных трека');
      const hits = await this.searchPlayable(`${t.artist || ''} ${t.title}`, 10);
      const want = tk(t.title);
      const hit = hits.find((x) => tk(x.title) === want) || hits[0];
      if (!hit) throw new Error('Трек не найден в ВК');
      t = { ...t, owner: hit.owner, aid: hit.aid, key: hit.key || t.key };
    }

    const params = { audio_id: t.aid, owner_id: t.owner };
    if (t.key) params.access_key = t.key;
    await this.callApi('audio.add', params);
    return 'added';
  }
}

module.exports = { VkApi, apiTrack, trackForList, audioItems, tk };
