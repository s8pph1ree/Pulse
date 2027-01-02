window.installRadio = (current, replace, wanted) => {
  const api = window.player;
  const button = document.getElementById('radioSwitch');
  const note = document.getElementById('radioNote');
  let allowed = false, enabled = localStorage.getItem('offOrbitRadio') === '1', state = 0;
  let ctx, gain, tap, blocked = false, offset = 0;
  function paint() {
    button.classList.toggle('on', enabled);
    button.setAttribute('aria-checked', String(enabled));
    note.textContent = !enabled ? 'Выключено' : !allowed ? 'Только для своих файлов' : !state ? 'Ожидание поездки • звук в SONAR' :
      blocked ? 'Источник не поддерживает передачу • играет в SONAR' :
      state === 2 ? 'В машине • громкость в SONAR' : 'Игра на связи • запуск аудио…';
  }
  function local() {
    if (!ctx) return;
    tap.onaudioprocess = null;
    tap.disconnect(); gain.disconnect();
    ctx.close().catch(() => {});
    ctx = gain = tap = null;
  }
  function route(remote) {
    const old = current();
    if (!!ctx === remote) return old;
    local();
    const el = replace();
    el.volume = old.volume;
    old.pause(); old.removeAttribute('src'); old.load();
    if (remote) {
      el.crossOrigin = 'anonymous';
      ctx = new AudioContext({sampleRate:48000});
      const src = ctx.createMediaElementSource(el);
      gain = ctx.createGain();
      gain.gain.value = state === 2 ? 0 : 1;
      src.connect(gain).connect(ctx.destination);
      // The tap has a silent output. Only the local gain can play on the desktop.
      tap = ctx.createScriptProcessor(1024, 2, 1);
      src.connect(tap).connect(ctx.destination);
      const pcm = new Int16Array(2048);
      tap.onaudioprocess = e => {
        if (!allowed || !enabled || !state || el.paused) return;
        const l = e.inputBuffer.getChannelData(0), r = e.inputBuffer.getChannelData(1);
        for (let i = 0; i < l.length; i++) {
          pcm[2*i] = Math.max(-32767, Math.min(32767, l[i]*32767));
          pcm[2*i+1] = Math.max(-32767, Math.min(32767, r[i]*32767));
        }
        api.radioData(new Uint8Array(pcm.buffer));
      };
      ctx.resume().catch(() => {});
    }
    return el;
  }
  function move(remote) {
    const old = current(), src = old.src;
    const time = old.currentTime || (old.readyState === 0 ? offset : 0), play = !old.paused || (!old.ended && wanted());
    const el = route(remote);
    if (!src || el === old) return;
    offset = time;
    el.src = src;
    if (time) el.currentTime = time;
    if (play) el.play().catch(() => {});
  }
  function status(n) {
    state = enabled && allowed ? n : 0;
    if (!state) { move(false); blocked = false; }
    else if (!blocked) move(true);
    if (gain) gain.gain.setTargetAtTime(state === 2 ? 0 : 1, ctx.currentTime, .012);
    paint();
  }
  api.onRadio(status);
  button.onclick = () => {
    enabled = !enabled;
    localStorage.setItem('offOrbitRadio', enabled ? '1' : '0');
    status(0); api.radioSet(enabled && allowed);
  };
  paint(); api.radioSet(enabled && allowed);
  return {
    reset() {
      allowed = false; state = 0; blocked = false; offset = 0;
      api.radioSet(false); route(false); paint();
    },
    source(url) {
      const next = url.startsWith('blob:');
      if (next !== allowed) { allowed = next; state = 0; api.radioSet(enabled && allowed); }
      offset = 0; blocked = false; api.radioBlocked(false);
      route(enabled && !!state).src = url;
      paint();
    },
    fallback() {
      if (!ctx) return false;
      blocked = true; api.radioBlocked(true);
      move(false); paint();
      return true;
    }
  };
};
