// Лёгкий preload для страницы входа vk.ru (contextIsolation + sandbox).
// Никакого перехвата аудио, DOM-кликов и скрапинга списков: только чистый экран входа по QR-коду
// и определение факта авторизации, после чего страница выгружается.
const { ipcRenderer } = require('electron');

// Пока страница скрыта (идёт фоновое обновление токена сессии) — держим её прозрачной и без анимаций.
(function () {
  if (location.protocol !== 'https:') return;
  let hidden = true, styleEl = null;
  const CSS = '*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important}html,body{background:#000!important}html{opacity:0!important}';
  const apply = () => {
    if (hidden) {
      if (!styleEl) { styleEl = document.createElement('style'); styleEl.textContent = CSS; }
      if (!styleEl.isConnected && document.documentElement) document.documentElement.appendChild(styleEl);
    } else if (styleEl) styleEl.remove();
  };
  ipcRenderer.on('vk-hidden', (_e, h) => { hidden = !!h; apply(); });
  document.addEventListener('DOMContentLoaded', apply);
  new MutationObserver(apply).observe(document, { childList: true });
})();

(function () {
  if (location.protocol !== 'https:') return;

  // ---------- Чистая страница входа: без шапки, поиска, «бизнеса» и подвала ----------
  // Пошаговая подсказка под QR-кодом
  function injectQrGuide(anchor) {
    if (document.getElementById('volna-guide')) return;
    const st = document.createElement('style');
    st.textContent = `
      #volna-guide { position: relative; display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;
        width: 100%; max-width: 340px; margin: 14px auto 2px; font-family: -apple-system, "Segoe UI", sans-serif; }
      #volna-guide::before { content: ''; position: absolute; left: 16.6%; right: 16.6%; top: 21px; height: 2px;
        background: linear-gradient(90deg, rgba(250,45,72,.25), rgba(200,107,255,.25)); border-radius: 1px; }
      #volna-guide .vg-track { position: absolute; top: 18px; left: 16.6%; right: 16.6%; height: 8px; pointer-events: none; }
      #volna-guide .vg-run { position: absolute; inset: 0; animation: vgRun 6s cubic-bezier(.45,0,.55,1) infinite; will-change: transform; }
      #volna-guide .vg-dot { position: absolute; left: -4px; top: 0; width: 8px; height: 8px; border-radius: 4px;
        background: #fff; box-shadow: 0 0 10px 3px rgba(250,45,72,.8); animation: vgFade 6s linear infinite; }
      @keyframes vgRun { 0%, 15% { transform: translateX(0); } 40%, 55% { transform: translateX(50%); } 80%, 100% { transform: translateX(100%); } }
      @keyframes vgFade { 0% { opacity: 0; } 3%, 94% { opacity: 1; } 100% { opacity: 0; } }
      #volna-guide .vg-step { position: relative; display: flex; flex-direction: column; align-items: center; gap: 7px; text-align: center; }
      #volna-guide .vg-ic { position: relative; z-index: 1; width: 44px; height: 44px; border-radius: 14px; display: grid; place-items: center;
        background: #2c2c2e; box-shadow: inset 0 0 0 1px rgba(255,255,255,.1); overflow: hidden;
        animation: vgPop1 6s ease-in-out infinite; will-change: transform; }
      #volna-guide .vg-ic::before { content: ''; position: absolute; inset: 0; background: linear-gradient(135deg, #ff9f43, #fa2d48);
        opacity: 0; animation: vgL1 6s ease-in-out infinite; }
      #volna-guide .vg-ic svg { position: relative; }
      #volna-guide .vg-step:nth-child(2) .vg-ic { animation-name: vgPop1; } #volna-guide .vg-step:nth-child(2) .vg-ic::before { animation-name: vgL1; }
      #volna-guide .vg-step:nth-child(3) .vg-ic { animation-name: vgPop2; } #volna-guide .vg-step:nth-child(3) .vg-ic::before { animation-name: vgL2; }
      #volna-guide .vg-step:nth-child(4) .vg-ic { animation-name: vgPop3; } #volna-guide .vg-step:nth-child(4) .vg-ic::before { animation-name: vgL3; }
      @keyframes vgL1 { 0% { opacity: 0; } 3%, 15% { opacity: 1; } 24%, 100% { opacity: 0; } }
      @keyframes vgL2 { 0%, 34% { opacity: 0; } 40%, 55% { opacity: 1; } 64%, 100% { opacity: 0; } }
      @keyframes vgL3 { 0%, 74% { opacity: 0; } 80%, 95% { opacity: 1; } 100% { opacity: 0; } }
      @keyframes vgPop1 { 0%, 24%, 100% { transform: scale(1); } 8% { transform: scale(1.08); } }
      @keyframes vgPop2 { 0%, 34%, 64%, 100% { transform: scale(1); } 45% { transform: scale(1.08); } }
      @keyframes vgPop3 { 0%, 74%, 100% { transform: scale(1); } 85% { transform: scale(1.08); } }
      #volna-guide svg { width: 22px; height: 22px; fill: none; stroke: #fff; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
      #volna-guide .vg-n { position: absolute; z-index: 2; top: -5px; right: calc(50% - 30px); width: 17px; height: 17px; border-radius: 9px;
        display: grid; place-items: center; background: #fa2d48; color: #fff; font-size: 10.5px; font-weight: 800; box-shadow: 0 0 0 2px #19191a; }
      #volna-guide .vg-t { font-size: 11.5px; line-height: 1.3; color: rgba(255,255,255,.82); }
      #volna-guide .vg-t b { color: #fff; font-weight: 700; }`;
    document.head.appendChild(st);
    const g = document.createElement('div');
    g.id = 'volna-guide';
    g.innerHTML = `<div class="vg-track"><div class="vg-run"><div class="vg-dot"></div></div></div>
      <div class="vg-step"><div class="vg-ic"><svg viewBox="0 0 24 24"><path d="M5 7h14M5 12h14M5 17h14"/></svg></div><span class="vg-n">1</span>
        <div class="vg-t">В приложении ВК нажмите <b>три полоски</b> справа внизу</div></div>
      <div class="vg-step"><div class="vg-ic"><svg viewBox="0 0 24 24"><circle cx="12" cy="6" r="1.5" fill="#fff"/><circle cx="12" cy="12" r="1.5" fill="#fff"/><circle cx="12" cy="18" r="1.5" fill="#fff"/></svg></div><span class="vg-n">2</span>
        <div class="vg-t">Нажмите <b>три точки</b> справа вверху</div></div>
      <div class="vg-step"><div class="vg-ic"><svg viewBox="0 0 24 24"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M4 12h16"/></svg></div><span class="vg-n">3</span>
        <div class="vg-t">В самом низу выберите <b>«Вход через QR-код»</b> и наведите на код</div></div>`;
    anchor.insertAdjacentElement('afterend', g);
  }

  function fitLoginPage() {
    const de = document.documentElement;
    if (!de || !document.body) return;
    de.style.zoom = '';
    const sw = Math.max(de.scrollWidth, document.body.scrollWidth);
    if (sw > innerWidth + 2) de.style.zoom = String(Math.max(0.6, innerWidth / sw));
    (document.scrollingElement || de).scrollLeft = 0;
  }

  function isSignedIn() {
    return !!document.querySelector(
      '[data-testid="header-profile-menu-button"], [data-testid="header-profile-menu"], ' +
      '[data-testid="AudioCatalog_Tabs_Tab_all"], [data-testid="AudioStreamMix_TogglePlayingAction"]'
    );
  }

  // Only signal a warning. Never send page content to the player or logs.
  let warned = false;
  function accountWarning() {
    if (warned) return true;
    const message = (document.body?.innerText || '').slice(0, 4096).replace(/\s+/g,' ');
    if (!/похоже,? ваша страница была взломана|ваш профиль можно разблокировать|мы подозреваем,? что на вашем компьютере может быть вирус/i.test(message)) return false;
    warned = true;
    ipcRenderer.send('vk-account-warning');
    return true;
  }
  let authSent, completeAt = 0;
  window.addEventListener('resize', () => { if (authSent === false) fitLoginPage(); });

  let loginReadySent = false;
  function cleanLogin() {
    const qrFrame = document.querySelector('iframe[src*="qr_auth"]');
    if (isSignedIn() || !qrFrame) {
      document.documentElement?.classList.remove('volna-qr');
      document.querySelectorAll('.volna-hide').forEach((el) => el.classList.remove('volna-hide'));
      for (const id of ['volna-login-css', 'volna-login-css-x', 'volna-login-title', 'volna-guide']) document.getElementById(id)?.remove();
      return;
    }
    if (!document.getElementById('volna-login-css-x') && document.head) {
      const sx = document.createElement('style');
      sx.id = 'volna-login-css-x';
      sx.textContent = 'html, body { overflow-x: hidden !important; }';
      document.head.appendChild(sx);
    }
    fitLoginPage();
    let card = qrFrame.parentElement;
    for (let i = 0; i < 6 && card && card.parentElement && card.getBoundingClientRect().height < 300; i++) card = card.parentElement;
    if (card) injectQrGuide(card);
    if (card && !document.getElementById('volna-login-title')) {
      const t = document.createElement('div');
      t.id = 'volna-login-title';
      t.textContent = 'Войдите в аккаунт ВК';
      t.style.cssText = 'text-align:center;font:700 20px -apple-system,"Segoe UI",sans-serif;color:#fff;letter-spacing:-.01em;margin:0 0 14px;';
      const qrBox = card.querySelector('[data-testid="qr_container"]') || qrFrame;
      let top = qrBox;
      while (top.parentElement && top.parentElement !== card) top = top.parentElement;
      (top.parentElement === card ? top : qrBox).insertAdjacentElement('beforebegin', t);
    }
    [...document.querySelectorAll('a, button, span')].forEach((e) => {
      if (e.childElementCount === 0 && /^\s*Подробнее\s*$/.test(e.textContent)) e.style.display = 'none';
    });
    if (card && !card.dataset.volnaFit) { card.dataset.volnaFit = '1'; card.scrollIntoView({ block: 'start' }); }
    if (!loginReadySent) {
      loginReadySent = true;
      const ready = () => setTimeout(() => ipcRenderer.send('login-ready'), 350);
      let fired = false;
      const once = () => { if (!fired) { fired = true; ready(); } };
      qrFrame.addEventListener('load', once, { once: true });
      setTimeout(once, 2500);
    }
    if (!document.getElementById('volna-login-css') && document.head) {
      const st = document.createElement('style');
      st.id = 'volna-login-css';
      st.textContent = `
        header[class*="Header__header"], [data-testid="header_business_sign_up_button"],
        [data-testid="search_top_input"], #page_header_cont, .volna-hide,
        [data-testid="signup"] { display: none !important; }
        html.volna-qr, html.volna-qr body { overflow: hidden !important; }
        body { padding-top: 0 !important; }`;
      document.head.appendChild(st);
    }
    const qr = document.querySelector('[data-testid="qr_container"], iframe[src*="qr_auth"]');
    document.documentElement.classList.toggle('volna-qr', !!qr);
    const walker = document.createTreeWalker(document.body || document, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      if (!/©\s*20\d\d|^\s*Помощь\s*$/.test(n.nodeValue)) continue;
      let el = n.parentElement;
      while (el && el.parentElement && el.parentElement !== document.body && !(qr && el.parentElement.contains(qr))) el = el.parentElement;
      if (el && !(qr && el.contains(qr))) el.classList.add('volna-hide');
    }
  }

  let cleanTimer = null;
  const loginObs = new MutationObserver(() => {
    clearTimeout(cleanTimer);
    cleanTimer = setTimeout(() => {
      if (isSignedIn()) loginObs.disconnect();
      cleanLogin();
    }, 80);
  });
  loginObs.observe(document, { childList: true, subtree: true });

  setInterval(() => {
    if (location.protocol !== 'https:' || document.readyState === 'loading') return;
    if (accountWarning()) return;
    if (document.readyState === 'complete' && !completeAt) completeAt = Date.now();
    const settled = completeAt && Date.now() - completeAt > 4000;
    let logged;
    if (isSignedIn()) logged = true;
    else if (document.querySelector('iframe[src*="qr_auth"], [data-testid="qr_container"], [data-testid="enter-another-way"]')) logged = false;
    else if (settled) {
      logged = [...document.querySelectorAll('button, a')].some((b) =>
        b.childElementCount < 3 && /^\s*Войти\s*$/.test(b.textContent)) ? false : null;
    }
    if (logged === undefined || logged === authSent) return;
    authSent = logged;
    ipcRenderer.send('vk-auth', logged);
  }, 300);
})();
