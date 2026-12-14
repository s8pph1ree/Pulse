<p align="center">
  <img src="docs/logo.png" width="110" alt="Пульс">
</p>

<h1 align="center">Пульс</h1>

<p align="center">
  Открытый плеер для ВК Музыки на Windows — быстрый, лёгкий и созданный, чтобы слушать вместе.
</p>

<p align="center">
  <a href="https://github.com/s8pph1ree/Pulse/releases/latest"><img src="https://img.shields.io/badge/Скачать_для_Windows-fa2d48?style=for-the-badge&logo=windows&logoColor=white" alt="Скачать для Windows"></a>
</p>

<p align="center">
  <a href="https://github.com/s8pph1ree/Pulse/releases/latest"><img src="https://img.shields.io/github/v/release/s8pph1ree/Pulse?label=версия&color=fa2d48" alt="Версия"></a>
  <a href="https://github.com/s8pph1ree/Pulse/actions/workflows/release.yml"><img src="https://github.com/s8pph1ree/Pulse/actions/workflows/release.yml/badge.svg" alt="Сборка релиза"></a>
  <a href="https://github.com/s8pph1ree/Pulse/attestations"><img src="https://img.shields.io/badge/GitHub-Attested_Build-2ea44f?logo=github" alt="GitHub Attested Build"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/лицензия-MIT-blue" alt="MIT License"></a>
</p>

<p align="center">
  <img src="docs/player.png" width="300" alt="Плеер">
</p>

## Главное

<table>
<tr>
<td width="50%" valign="top">

### 🎧 Слушать вместе
Создайте комнату, отправьте другу код — и у вас одновременно играет одна и та же музыка. Со встроенным чатом.

<img src="docs/together.png" width="100%" alt="Слушать вместе">
</td>
<td width="50%" valign="top">

### 📊 Итоги месяца
Сколько вы слушали, главный жанр, любимый исполнитель и трек. Карточкой можно поделиться в один клик.

<img src="docs/recap.png" width="100%" alt="Итоги месяца">
</td>
</tr>
<tr>
<td width="50%" valign="top">

### 🔎 Профили исполнителей
Наберите имя или трек — и откройте страницу артиста со всеми песнями, альбомами и синглами.

<img src="docs/artist.png" width="100%" alt="Профиль исполнителя">
</td>
<td width="50%" valign="top">

### 📱 Пульт с телефона
Отсканируйте QR-код — и управляйте музыкой с телефона по Wi-Fi. Без установки приложений.

### 👥 Музыка друзей
Совпадение вкусов в процентах, общий микс и то, что друзья слушают в этом месяце.

### ✨ И ещё
Собственный лёгкий аудиодвижок · VK Микс и плейлисты дня · горячие клавиши · мини-плеер · статус в Discord · автообновление с проверкой SHA-256
</td>
</tr>
</table>

## Установка

1. Скачайте `Pulse-Setup-*.exe` со страницы [релизов](https://github.com/s8pph1ree/Pulse/releases/latest).
2. Запустите установщик и войдите в ВК — например, по QR-коду с телефона.
3. Слушайте.

## 🔒 Безопасность и открытый код

Мы хотим, чтобы вы были на 100% уверены в программе, которую ставите на свой компьютер:

- **Весь исходный код открыт** — в репозитории только читаемые файлы (`main.js`, `vk-api.js`, `ui/`, `remote.js`, `discord.js`) под лицензией [MIT](LICENSE), без скрытых бинарников и обфускации.
- **Сборка на серверах GitHub (не на личном ПК)** — каждый `Pulse-Setup-*.exe` автоматически собирается в [GitHub Actions](.github/workflows/release.yml) на чистой виртуальной машине Microsoft (`windows-latest`) напрямую из кода этого репозитория и получает криптографическую подпись [**GitHub Artifact Attestation**](https://github.com/s8pph1ree/Pulse/attestations).
- **Ничего не крадёт и без телеметрии** — вход идёт напрямую на официальном сайте `vk.ru` / `id.vk.ru` (программа не видит ваш пароль), все данные и статистика хранятся только локально в `%APPDATA%\vk-player`.
- **Изоляция и проверка обновлений** — оба окна работают в песочнице (`sandbox: true`, `contextIsolation: true`), в установщике включены [Electron Fuses](build/after-pack.js), а встроенное обновление проверяет контрольную сумму `SHA-256`.
- **Проверить установщик самостоятельно:**
  - По [ссылке на VirusTotal](https://www.virustotal.com/) и хешу `SHA-256` в описании каждого релиза.
  - Через подпись сборки GitHub: `gh attestation verify Pulse-Setup-*.exe -R s8pph1ree/Pulse`.
  - Подробный список всех сетевых запросов — в [SECURITY.md](SECURITY.md).

> **Почему Windows SmartScreen может показать предупреждение при первом запуске?**  
> Microsoft показывает «Система Windows защитила ваш компьютер» для любых новых бесплатных программ без платного EV-сертификата подписи кода (который стоит сотни долларов в год). Вы можете проверить `.exe` через VirusTotal / `gh attestation verify` или собрать программу самостоятельно из исходников ниже.

## Сборка из исходников

Нужен только [Node.js 20+](https://nodejs.org/):

```powershell
git clone https://github.com/s8pph1ree/Pulse.git
cd Pulse
npm ci
npm run dist
```

Готовый установщик появится в папке `release/Pulse-Setup-*.exe`. Для быстрого запуска без установки: `npm start`.

<sub>«Пульс» — неофициальный открытый клиент и не связан с VK.</sub>
