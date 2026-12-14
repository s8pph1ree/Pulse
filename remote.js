// Пульт с телефона: маленький веб-сервер в домашней сети. Телефон сканирует QR-код и управляет «Пульсом» из браузера.
// Защита: сервер работает, только пока пульт включён; каждый запрос должен нести секретный ключ из QR-кода.
const http = require('http');
const os = require('os');
const crypto = require('crypto');

// что можно делать с пульта (удалять треки и менять аккаунт — нельзя)
const ALLOWED = new Set(['toggle', 'next', 'prev', 'seek', 'seekRel', 'volume', 'shuffle', 'add', 'mix', 'card']);

function lanAddress() {
  const all = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) all.push(a.address);
  }
  // домашние сети в приоритете: 192.168.*, затем 10.*, затем 172.16–31.*
  return all.find((a) => a.startsWith('192.168.')) || all.find((a) => a.startsWith('10.'))
    || all.find((a) => /^172\.(1[6-9]|2\d|3[01])\./.test(a)) || all[0] || '127.0.0.1';
}

class Remote {
  constructor({ getState, sendCmd, search, play, log }) {
    Object.assign(this, { getState, sendCmd, search, play, log: log || (() => {}) });
    this.extra = {}; // то, что знает только интерфейс: перемешивание, «в моей музыке», подборки, обложка в хорошем качестве
    this.server = null; this.key = ''; this.port = 0;
  }

  get url() { return this.server ? `http://${lanAddress()}:${this.port}/?k=${this.key}` : ''; }

  start(newKey = false) {
    if (newKey || !this.key) this.key = crypto.randomBytes(12).toString('hex');
    if (this.server) return Promise.resolve(this.url);
    return new Promise((resolve) => {
      const srv = http.createServer((req, res) => this.handle(req, res).catch((e) => { this.log('remote error', e.message); this.send(res, 500, { error: 'fail' }); }));
      const tryListen = (port) => {
        srv.once('error', (e) => { if (e.code === 'EADDRINUSE' && port < 47790) tryListen(port + 1); else { this.log('remote listen failed', e.message); resolve(''); } });
        srv.listen(port, '0.0.0.0', () => { this.server = srv; this.port = port; resolve(this.url); });
      };
      tryListen(47777);
    });
  }

  stop() { if (this.server) { try { this.server.close(); } catch {} this.server = null; } }

  send(res, code, body, type = 'application/json; charset=utf-8') {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(typeof body === 'string' ? body : JSON.stringify(body));
  }

  async handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const k = u.searchParams.get('k') || '';
    // ключ сравниваем без утечки по времени
    const ok = k.length === this.key.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(this.key));
    if (!ok) return this.send(res, 403, 'Нет доступа. Отсканируйте QR-код в настройках «Пульса» ещё раз.', 'text/plain; charset=utf-8');
    if (u.pathname === '/') return this.send(res, 200, PAGE, 'text/html; charset=utf-8');
    if (u.pathname === '/api/state') {
      const s = this.getState() || {};
      const x = this.extra || {};
      const art = /^https:/.test(x.artwork || '') ? x.artwork : /^https:/.test(s.artwork || '') ? s.artwork : '';
      return this.send(res, 200, { title: s.title || '', artist: s.artist || '', artwork: art,
        paused: !!s.paused, position: s.position || 0, duration: s.duration || 0, volume: x.volume ?? s.volume ?? 1, source: s.sourceTitle || '',
        shuffle: !!x.shuffle, owned: !!x.owned, cards: Array.isArray(x.cards) ? x.cards.slice(0, 6) : [], mix: !!x.mix });
    }
    if (req.method !== 'POST') return this.send(res, 405, { error: 'method' });
    let raw = '';
    for await (const chunk of req) { raw += chunk; if (raw.length > 2048) return this.send(res, 413, { error: 'big' }); }
    let body = {}; try { body = JSON.parse(raw || '{}'); } catch { return this.send(res, 400, { error: 'json' }); }
    if (u.pathname === '/api/cmd') {
      if (!ALLOWED.has(body.type)) return this.send(res, 400, { error: 'cmd' });
      let v = body.value;
      if (body.type === 'seek') v = Math.max(0, Math.min(36000, Number(v) || 0));
      if (body.type === 'volume') v = Math.max(0, Math.min(1, Number(v) || 0));
      if (body.type === 'seekRel') v = Math.max(-60, Math.min(60, Number(v) || 0));
      if (body.type === 'card') v = String(v || '').slice(0, 100);
      this.sendCmd(body.type, v);
      return this.send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/search') {
      const q = String(body.q || '').trim().slice(0, 100);
      if (!q) return this.send(res, 200, { items: [] });
      return this.send(res, 200, { items: await this.search(q) });
    }
    if (u.pathname === '/api/play') {
      const t = { artist: String(body.artist || '').slice(0, 200), title: String(body.title || '').slice(0, 200) };
      if (!t.title) return this.send(res, 400, { error: 'title' });
      this.play(t);
      return this.send(res, 200, { ok: true });
    }
    return this.send(res, 404, { error: 'nf' });
  }
}

// страница пульта — отдельный файл remote.html
const PAGE = require('fs').readFileSync(require('path').join(__dirname, 'remote.html'), 'utf8');

module.exports = { Remote };
