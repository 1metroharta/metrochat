// MetroChat service worker — офлайн-оболочка и внедрение фильтра слов.
const MC_SW_VER = (new URL(self.location.href).searchParams.get('v') || 'dev');
const MC_SW_BUILD = MC_SW_VER + '-20270102b';
const MC_SHELL_CACHE = 'metrochat-shell-' + MC_SW_BUILD;
const MC_RUNTIME_CACHE = 'metrochat-runtime-' + MC_SW_BUILD;
const MC_SHELL_ASSETS = ['./', './index.html', './styles.css?v=' + MC_SW_VER, './app.js?v=' + MC_SW_VER, './manifest.json', './icon-192.png', './metro-guard.js'];
const MC_NETWORK_ONLY = [
  'firebaseio.com', 'firebasedatabase.app', 'googleapis.com', 'firebaseapp.com',
  'identitytoolkit', 'securetoken', 'api.openai.com'
];
const MC_GUARD_TAG = '<script src="./metro-guard.js" defer></script>';

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try { await self.skipWaiting(); } catch (_) {}
    const cache = await caches.open(MC_SHELL_CACHE);
    await Promise.all(MC_SHELL_ASSETS.map(url =>
      cache.add(new Request(url, { cache: 'reload' })).catch(() => {})
    ));
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith('metrochat-') && key !== MC_SHELL_CACHE && key !== MC_RUNTIME_CACHE)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'MC_BUILD' && event.source) {
    event.source.postMessage({ type: 'MC_BUILD', build: MC_SW_BUILD });
  }
});

function mcIsNetworkOnly(url) {
  return MC_NETWORK_ONLY.some(part => url.indexOf(part) !== -1);
}

// Добавляем тег фильтра в HTML. Любая ошибка — отдаём страницу как есть.
async function mcWithGuard(response) {
  try {
    if (!response || !response.ok) return response;
    const type = response.headers.get('content-type') || '';
    if (type.indexOf('text/html') === -1) return response;
    let text = await response.text();
    if (text.indexOf('metro-guard.js') !== -1) {
      return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    text = text.indexOf('</body>') !== -1
      ? text.replace('</body>', MC_GUARD_TAG + '</body>')
      : text + MC_GUARD_TAG;
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.delete('content-encoding');
    headers.set('Cache-Control', 'no-store');
    return new Response(text, { status: response.status, statusText: response.statusText, headers });
  } catch (_) {
    return response;
  }
}

async function mcNetworkFirst(request) {
  const cache = await caches.open(MC_SHELL_CACHE);
  const shellUrl = new URL('./index.html', self.registration.scope).href;
  // 1. Отдаём оболочку из кэша сразу: мгновенный старт и почти нулевой трафик.
  const cached = (await cache.match('./index.html')) || (await cache.match(request, { ignoreSearch: true }));
  // 2. Параллельно проверяем обновление в сети (браузер сам сделает 304, если файл не менялся).
  const refresh = (async () => {
    try {
      const fresh = await fetch(request, { cache: 'no-cache' });
      if (fresh && fresh.ok) {
        const type = fresh.headers.get('content-type') || '';
        const copy = fresh.clone();
        if (type.indexOf('text/html') !== -1) cache.put(shellUrl, copy).catch(() => {});
        return fresh;
      }
      return null;
    } catch (_) { return null; }
  })();
  if (cached) {
    refresh.catch(() => {});
    return await mcWithGuard(cached);
  }
  const fresh = await refresh;
  if (fresh) return await mcWithGuard(fresh);
  const shell = await cache.match('./index.html');
  if (shell) return await mcWithGuard(shell);
  return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>MetroChat — нет сети</title>' +
      '<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e6edf7;font:16px system-ui,-apple-system,Segoe UI,Roboto,sans-serif;text-align:center;padding:24px">' +
      '<div><div style="font-size:48px">📡</div><h1 style="font-size:20px;margin:12px 0 6px">Нет подключения</h1>' +
      '<p style="opacity:.7;margin:0 0 18px">MetroChat не смог загрузить оболочку из кэша. Проверьте сеть и повторите.</p>' +
      '<button onclick="location.reload()" style="border:0;border-radius:12px;padding:12px 20px;background:#e63946;color:#fff;font:inherit;font-weight:600">Повторить</button></div>',
      { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
}

async function mcCacheFirst(request) {
  const cache = await caches.open(MC_RUNTIME_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const fresh = await fetch(request);
  if (fresh && (fresh.ok || fresh.type === 'opaque')) cache.put(request, fresh.clone()).catch(() => {});
  return fresh;
}

function mcRevalidate(request, runtime) {
  try { fetch(request).then(response => { if (response && response.ok) runtime.put(request, response.clone()).catch(() => {}); }).catch(() => {}); } catch (_) {}
}
async function mcStaleWhileRevalidate(request) {
  const runtime = await caches.open(MC_RUNTIME_CACHE);
  let cached = await runtime.match(request);
  if (!cached) {
    const shell = await caches.open(MC_SHELL_CACHE);
    cached = await shell.match(request);
  }
  if (cached) { mcRevalidate(request, runtime); return cached; }
  const network = fetch(request).then(response => {
    if (response && response.ok) runtime.put(request, response.clone()).catch(() => {});
    return response;
  }).catch(() => null);
  return (await network) || Response.error();
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (mcIsNetworkOnly(url.href)) return;

  if (request.mode === 'navigate') {
    event.respondWith(mcNetworkFirst(request));
    return;
  }
  if (url.hostname === 'www.gstatic.com' && url.pathname.indexOf('/firebasejs/') === 0) {
    event.respondWith(mcCacheFirst(request).catch(() => Response.error()));
    return;
  }
  if (url.origin === self.location.origin) {
    event.respondWith(mcStaleWhileRevalidate(request));
  }
});

/* Web Push (VAPID): уведомление от Cloudflare Worker. */
self.addEventListener('push', event => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {
    try { data = { body: event.data ? event.data.text() : '' }; } catch (__) { data = {}; }
  }
  event.waitUntil((async () => {
    let list = [];
    try { list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true }); } catch (_) {}
    const visible = list.some(c => c.visibilityState === 'visible');
    if (visible) {
      list.forEach(c => { try { c.postMessage({ type: 'mc-push', data }); } catch (_) {} });
      return;
    }
    await self.registration.showNotification(data.title || 'MetroChat', {
      body: data.body || 'Новое сообщение',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: data.tag || 'metrochat',
      renotify: true,
      data: { chatId: data.chatId || '', msgId: data.msgId || '', url: data.url || './' }
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data || {};
  const message = event.action === 'accept' ? { type: 'call-accept', callId: data.callId }
    : event.action === 'decline' ? { type: 'call-decline', callId: data.callId }
    : { type: 'open-chat', chatId: data.chatId };
  event.waitUntil((async () => {
    const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = clientsList.find(item => 'focus' in item) || clientsList[0];
    if (client) { await client.focus(); client.postMessage(message); }
    else await self.clients.openWindow(data.chatId ? './?chat=' + encodeURIComponent(data.chatId) : './');
  })());
});
