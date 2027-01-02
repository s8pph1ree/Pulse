const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1024\" height=\"1024\" viewBox=\"0 0 128 128\"><defs><linearGradient id=\"o\" x1=\".15\" y1=\"0\" x2=\".85\" y2=\"1\"><stop stop-color=\"#57ffe0\"/><stop offset=\".46\" stop-color=\"#429cff\"/><stop offset=\"1\" stop-color=\"#9d54ff\"/></linearGradient></defs><path fill=\"url(#o)\" d=\"M104 48A43 43 0 1 0 104 80L83 91A33 33 0 1 1 83 37Z\"/><path fill=\"url(#o)\" d=\"M52 44Q51 38 58 41L103 60Q110 64 103 68L58 87Q51 90 52 84L60 64Z\"/><path fill=\"#fff\" d=\"M52 44Q51 38 58 41L103 60Q110 64 103 68L58 87Q51 90 52 84L60 64Z\" opacity=\".92\"/></svg>";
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
