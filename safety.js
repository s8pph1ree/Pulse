'use strict';

// Restrict renderer IPC to the local player document, never a subframe or login page.
function playerIPC(ipc, getPlayer, entry) {
  function allowed(e) {
    const wc = getPlayer();
    try {
      return !!wc && !wc.isDestroyed() && e.sender === wc &&
        e.senderFrame === wc.mainFrame && e.senderFrame.url.split('#')[0] === entry;
    } catch { return false; }
  }
  const wrap = fn => (e,...args) => {
    if (!allowed(e)) { e.returnValue = null; return null; }
    return fn(e,...args);
  };
  return {
    on: (name,fn) => ipc.on(name,wrap(fn)),
    handle: (name,fn) => ipc.handle(name,wrap(fn))
  };
}

function securityPage(url) {
  try {
    const u = new URL(url);
    if (!/(^|\.)vk\.(ru|com)$/.test(u.hostname)) return false;
    const warning = /(?:^|\/)(?:blocked|frozen|unblock|restore_access|security_check|captcha)(?:\.php)?(?:\/|$)/i;
    return [u.pathname,u.hash.slice(1).split('?')[0],u.searchParams.get('act') || ''].some(x=>warning.test(x));
  } catch { return false; }
}

// Share only concurrent reads. Never replay a failed request or cache account data on disk.
function pendingReads() {
  const pending = new Map();
  return function read(key, operation) {
    if (pending.has(key)) return pending.get(key);
    const task = Promise.resolve().then(operation).finally(()=>pending.delete(key));
    pending.set(key,task);
    return task;
  };
}

module.exports={playerIPC, securityPage, pendingReads};
