// Защита собранной программы: выключаем у Electron способы запустить её как Node.js
// или подменить код рядом с архивом приложения (Electron Fuses).
const path = require('path');
const fs = require('fs');
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses');

exports.default = async (ctx) => {
  if (ctx.electronPlatformName !== 'win32') return;
  const exe = fs.readdirSync(ctx.appOutDir).find((f) => /\.exe$/i.test(f) && !/uninstall|elevate/i.test(f));
  await flipFuses(path.join(ctx.appOutDir, exe), {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
  console.log('  • fuses flipped', exe);
};
