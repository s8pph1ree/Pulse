// Рендер иконки «Волны» из SVG в PNG 1024×1024 (запуск: electron tools/render-icon.js)
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

// 5 полос эквалайзера, симметрично: высоты 0.34 / 0.6 / 0.84 / 0.6 / 0.34 от области
const W = 1024, bw = 92, gap = 52, cx = 512, cy = 512, maxH = 560;
const hs = [0.34, 0.6, 0.84, 0.6, 0.34];
const total = hs.length * bw + (hs.length - 1) * gap;
const bars = hs.map((h, i) => {
  const x = cx - total / 2 + i * (bw + gap), hh = maxH * h;
  return `<rect x="${x}" y="${cy - hh / 2}" width="${bw}" height="${hh}" rx="${bw / 2}" fill="url(#bar)"/>`;
}).join('');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${W}" viewBox="0 0 ${W} ${W}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#ffb04a"/><stop offset=".45" stop-color="#fa2d48"/><stop offset="1" stop-color="#8a1cff"/>
  </linearGradient>
  <radialGradient id="glow" cx=".28" cy=".18" r=".75">
    <stop offset="0" stop-color="#fff" stop-opacity=".38"/><stop offset=".6" stop-color="#fff" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="bar" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#ffe3ea"/>
  </linearGradient>
  <filter id="sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="0" dy="14" stdDeviation="18" flood-color="#5a0020" flood-opacity=".35"/></filter>
</defs>
<rect x="24" y="24" width="976" height="976" rx="228" fill="url(#bg)"/>
<rect x="24" y="24" width="976" height="976" rx="228" fill="url(#glow)"/>
<rect x="25.5" y="25.5" width="973" height="973" rx="226.5" fill="none" stroke="#fff" stroke-opacity=".18" stroke-width="3"/>
<g filter="url(#sh)">${bars}</g>
</svg>`;

app.whenReady().then(async () => {
  const w = new BrowserWindow({ width: 200, height: 200, show: false });
  await w.loadURL('data:text/html,<html><body></body></html>');
  // рисуем SVG на холсте — так сохраняется прозрачность углов
  const sizes = [1024, 256, 64, 48, 32, 24, 16];
  const out = await w.webContents.executeJavaScript(`(async () => {
    const svg = ${JSON.stringify(svg)};
    const img = new Image();
    await new Promise((r) => { img.onload = r; img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
    const res = {};
    for (const s of ${JSON.stringify(sizes)}) {
      const c = document.createElement('canvas'); c.width = s; c.height = s;
      const g = c.getContext('2d'); g.imageSmoothingQuality = 'high';
      g.drawImage(img, 0, 0, s, s);
      res[s] = c.toDataURL('image/png').split(',')[1];
    }
    return res;
  })()`);
  const dir = path.join(__dirname, '..', 'assets');
  for (const s of sizes) fs.writeFileSync(path.join(dir, s === 1024 ? 'icon-1024.png' : `icon-${s}.png`), Buffer.from(out[s], 'base64'));
  fs.writeFileSync(path.join(dir, 'icon.png'), Buffer.from(out[256], 'base64'));
  fs.writeFileSync(path.join(dir, 'icon.svg'), svg);
  // .ico из PNG разных размеров
  const ico = [256, 64, 48, 32, 24, 16].map((s) => ({ s, b: Buffer.from(out[s], 'base64') }));
  const head = Buffer.alloc(6); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(ico.length, 4);
  let off = 6 + 16 * ico.length; const dirs = [];
  for (const { s, b } of ico) { const e = Buffer.alloc(16); e[0] = s >= 256 ? 0 : s; e[1] = s >= 256 ? 0 : s; e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(b.length, 8); e.writeUInt32LE(off, 12); off += b.length; dirs.push(e); }
  fs.writeFileSync(path.join(dir, 'icon.ico'), Buffer.concat([head, ...dirs, ...ico.map((x) => x.b)]));
  console.log('saved icons');
  app.quit();
});
