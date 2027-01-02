// Local game audio only. Renderer cannot choose the host, port or path.
const fs = require('node:fs/promises');
const net = require('node:net');
const path = require('node:path');
module.exports = (ipc, view) => {
  let socket, timer, enabled = false, connecting = false, state = 0, blocked = false;
  let caption = '', sent = null, supportsCaption = false, stereoLink = false;
  ipc.on('native-state', (e, track) => {
    if (e.sender !== view()) return;
    const field = s => typeof s === 'string' ? s.replace(/\s+/gu, ' ').trim().slice(0, 110) : '';
    caption = track?.id?.startsWith('l:') && track.hasMedia && !track.paused && field(track.title)
      ? [field(track.artist), field(track.title)].join('\n') : '';
  });
  function notify(n) {
    if (state === n) return;
    state = n;
    if (!n) blocked = false;
    const ui = view();
    if (ui && !ui.isDestroyed()) {
      ui.setAudioMuted(n === 2 && !blocked);
      ui.send('radio-state', n);
    }
  }
  async function connect() {
    if (!enabled || socket || connecting || !process.env.LOCALAPPDATA) return;
    connecting = true;
    try {
      const file = path.join(process.env.LOCALAPPDATA, 'OffOrbit', 'PulseRadio2.json');
      const {port, token, trackText, stereo} = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!enabled || socket || !Number.isInteger(port) || port < 1024 || port > 65535 ||
          typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) return;
      const s = socket = net.createConnection({host:'127.0.0.1', port});
      supportsCaption = trackText === 1; stereoLink = stereo === 1; sent = null;
      let hello = Buffer.alloc(0), lastAck = Date.now();
      s.setNoDelay(true);
      const watch = setInterval(() => {
        if (Date.now() - lastAck > 2500) s.destroy();
        else if (blocked && socket === s && s.writable) s.write(Buffer.from([3]));
      }, 400);
      s.on('data', chunk => {
        if (socket !== s || !enabled) return;
        if (hello.length < 32) {
          hello = Buffer.concat([hello, chunk]);
          if (hello.length < 32) return;
          if (hello.length !== 32 || hello.toString() !== token) return s.destroy();
          s.write(token);
          return;
        }
        for (const n of chunk) {
          if (n !== 1 && n !== 2) return s.destroy();
          lastAck = Date.now();
          notify(n);
        }
      });
      s.on('error', () => s.destroy());
      s.on('close', () => {
        clearInterval(watch);
        if (s === socket) { socket = null; notify(0); }
      });
    } catch { /* No game session. Normal playback stays on. */ }
    finally { connecting = false; }
  }
  ipc.on('radio-set', (e, on) => {
    if (e.sender !== view()) return;
    enabled = on === true;
    clearInterval(timer);
    socket?.destroy(); socket = null; notify(0);
    if (enabled) { connect(); timer = setInterval(connect, 1200); }
  });
  ipc.on('radio-blocked', (e, unavailable) => {
    if (e.sender !== view() || !enabled || !state) return;
    blocked = unavailable === true;
    e.sender.setAudioMuted(state === 2 && !blocked);
    if (blocked && socket?.writable) socket.write(Buffer.from([3]));
  });
  ipc.on('radio-data', (e, bytes) => {
    if (e.sender !== view() || !enabled || !state || !socket?.writable || socket.writableLength > 32768) return;
    if (!blocked && bytes instanceof Uint8Array && (bytes.length === 2048 || bytes.length === 4096)) {
      // Send metadata before the first block after a change, including reconnects.
      if (supportsCaption && sent !== caption) {
        const name = Buffer.from(caption, 'utf8');
        const header = Buffer.alloc(3);
        header[0] = 4;
        header.writeUInt16LE(name.length, 1);
        socket.write(Buffer.concat([header, name]));
        sent = caption;
      }
      let audio = bytes;
      if (bytes.length === 4096 && !stereoLink) {
        const input = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        audio = Buffer.allocUnsafe(2048);
        for (let i = 0; i < 2048; i += 2)
          audio.writeInt16LE((input.readInt16LE(i*2) + input.readInt16LE(i*2+2)) >> 1, i);
      }
      socket.write(Buffer.concat([Buffer.from([audio.length === 4096 ? 2 : 1]), audio]));
    }
  });
};
