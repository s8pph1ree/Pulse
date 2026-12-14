// Статус «Слушает» в Discord через локальный канал Discord (Rich Presence), без сторонних библиотек.
const net = require('net');

class DiscordPresence {
  constructor(clientId, log = () => {}) {
    this.clientId = clientId;
    this.log = log;
    this.sock = null;
    this.ready = false;
    this.enabled = true;
    this.last = '';
    this.pending = null;
    this.retry = null;
  }

  connect(i = 0) {
    if (!this.clientId || !this.enabled || this.sock) return;
    if (i > 9) { this.scheduleRetry(); return; }
    const sock = net.createConnection(`\\\\?\\pipe\\discord-ipc-${i}`);
    sock.once('error', () => { sock.destroy(); this.connect(i + 1); });
    sock.once('connect', () => {
      this.sock = sock;
      sock.removeAllListeners('error');
      sock.on('error', () => this.drop());
      sock.on('close', () => this.drop());
      let buf = Buffer.alloc(0);
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        while (buf.length >= 8) {
          const len = buf.readInt32LE(4);
          if (buf.length < 8 + len) break;
          let msg = {};
          try { msg = JSON.parse(buf.slice(8, 8 + len).toString()); } catch {}
          buf = buf.slice(8 + len);
          if (msg.evt === 'READY') { this.ready = true; this.log('discord ready'); if (this.pending) this.send(this.pending); }
        }
      });
      this.frame(0, { v: 1, client_id: this.clientId });
    });
  }

  scheduleRetry() {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.connect(), 30000); // Discord ещё не запущен — попробуем позже
  }

  drop() {
    if (this.sock) { try { this.sock.destroy(); } catch {} }
    this.sock = null; this.ready = false; this.last = '';
    if (this.enabled) this.scheduleRetry();
  }

  frame(op, data) {
    if (!this.sock) return;
    const json = Buffer.from(JSON.stringify(data));
    const head = Buffer.alloc(8);
    head.writeInt32LE(op, 0);
    head.writeInt32LE(json.length, 4);
    this.sock.write(Buffer.concat([head, json]));
  }

  send(activity) {
    this.pending = activity;
    if (!this.ready) { this.connect(); return; }
    const key = JSON.stringify(activity);
    if (key === this.last) return;
    this.last = key;
    this.frame(1, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity }, nonce: String(Date.now()) });
  }

  // Состояние плеера → статус. На паузе и без трека — статус убираем.
  update(s) {
    if (!this.enabled) return;
    // без трека или на паузе — всё равно показываем «Пульс», просто без таймера
    if (!s || !s.title || s.paused) {
      const idle = { type: 2, details: s && s.title ? String(s.title).slice(0, 120) : 'Выбирает музыку',
        state: s && s.title ? 'На паузе' : 'Пульс — плеер для ВК Музыки',
        assets: { large_image: 'logo', large_text: 'Пульс — плеер для ВК Музыки' } };
      this.send(idle); return;
    }
    const now = Date.now();
    const start = now - Math.round((s.position || 0) * 1000);
    const act = {
      type: 2, // «Слушает»
      details: String(s.title).slice(0, 120),
      state: String(s.artist || 'ВКонтакте').slice(0, 120),
      timestamps: s.duration ? { start, end: start + Math.round(s.duration * 1000) } : { start },
      assets: {
        // всегда логотип «Пульса» (картинка «logo» из Art Assets приложения в Discord)
        large_image: 'logo',
        large_text: s.sourceTitle || 'Пульс — плеер для ВК Музыки',
      },
    };
    // время не дёргаем каждые 250 мс: обновляем, только если сдвиг больше 3 с
    if (this.pending && this.pending.timestamps && this.pending.details === act.details && this.pending.timestamps && Math.abs(this.pending.timestamps.start - start) < 3000) return;
    this.send(act);
  }

  setEnabled(on) {
    this.enabled = on;
    if (!on) { this.send(null); setTimeout(() => this.drop(), 300); clearTimeout(this.retry); }
    else this.connect();
  }
}

module.exports = { DiscordPresence };
