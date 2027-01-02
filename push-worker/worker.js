/* ============================================================================
   MetroChat push Worker — Cloudflare Workers (бесплатный тариф подходит).
   Отправляет Web Push с подписью VAPID (RFC 8291 / RFC 8292) без зависимостей.

   Маршруты:
     GET  /config       -> { vapidPublicKey }  (ключ создаётся сам и хранится в Firebase)
     POST /subscribe    Authorization: Bearer <Firebase ID token>, body = PushSubscription
     POST /unsubscribe  Authorization: Bearer <Firebase ID token>, body = { endpoint }
     POST /notify       Authorization: Bearer <Firebase ID token>, body = { chatId, msgId, text, type }

   Переменные (Variables):
     FIREBASE_PROJECT_ID, FIREBASE_DB_URL, FIREBASE_CLIENT_EMAIL, VAPID_SUBJECT
   Секреты (Secrets):
     FIREBASE_PRIVATE_KEY  — приватный ключ сервисного аккаунта Firebase (PEM)
     VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY — необязательно; без них ключи VAPID
     создаются один раз и сохраняются в Firebase (push_secrets/vapid).
   ========================================================================== */

const enc = new TextEncoder();
const DEFAULT_DB_URL = 'https://metrochatmetroharta-i89op-default-rtdb.firebaseio.com';
const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /\.notify\.windows\.com$/,
  /\.push\.apple\.com$/,
  /\.push\.services\.mozilla\.com$/
];
const TYPE_LABEL = {
  image: '🖼 Фото', file: '📄 Файл', poll: '📊 Опрос', voice: '🎤 Голосовое',
  sticker: '😀 Стикер', videoCircle: '⭕ Видеокружок', weather: '🌤 Погода',
  geo: '📍 Геолокация', sticker_pack: '🎨 Набор стикеров', table: '📊 Таблица'
};
const MAX_PLAINTEXT = 3993;
const MAX_RECIPIENTS = 10;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...CORS } });
}
function fail(message, status = 400) {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', ...CORS } });
}

/* ------------------------------------------------------------------ base64url */
function toB64u(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64u(s) {
  let t = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  const bin = atob(t);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}
async function sha256hex(value) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(value))));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}

/* --------------------------------------------------------- Web Push (VAPID) */
async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

async function signVapidJwt(claims, vapid) {
  const pub = fromB64u(vapid.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('bad VAPID public key');
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x: toB64u(pub.slice(1, 33)), y: toB64u(pub.slice(33)), d: vapid.privateKey },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );
  const unsigned = `${toB64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))}.${toB64u(enc.encode(JSON.stringify(claims)))}`;
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return `${unsigned}.${toB64u(new Uint8Array(sig))}`;
}

async function vapidAuthorization(endpoint, vapid) {
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const jwt = await signVapidJwt({ aud: new URL(endpoint).origin, exp, sub: vapid.subject }, vapid);
  return `vapid t=${jwt}, k=${vapid.publicKey}`;
}

async function encryptPayload(plaintext, sub) {
  if (plaintext.length > MAX_PLAINTEXT) throw new Error('payload too big');
  const uaPublic = fromB64u(sub.keys.p256dh);
  const authSecret = fromB64u(sub.keys.auth);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = { name: 'ECDH', public: uaKey };
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(ecdh, as.privateKey, 256));

  const ikm = await hkdf(authSecret, ecdhSecret, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(plaintext, new Uint8Array([2])));

  const header = new Uint8Array(86);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096);
  header[20] = 65;
  header.set(asPublic, 21);
  return concat(header, new Uint8Array(ciphertext));
}

async function sendPush(sub, payload, vapid, opts = {}) {
  const headers = {
    Authorization: await vapidAuthorization(sub.endpoint, vapid),
    TTL: String(opts.ttl ?? 600)
  };
  if (opts.urgency) headers.Urgency = opts.urgency;
  if (opts.topic) headers.Topic = opts.topic;
  const bodyBytes = await encryptPayload(enc.encode(payload), sub);
  headers['Content-Encoding'] = 'aes128gcm';
  headers['Content-Type'] = 'application/octet-stream';
  return fetch(sub.endpoint, { method: 'POST', headers, body: bodyBytes });
}

function isSubscription(x) {
  const s = x || {};
  if (typeof s.endpoint !== 'string' || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string') return false;
  try {
    const point = fromB64u(s.keys.p256dh);
    if (point.length !== 65 || point[0] !== 4 || fromB64u(s.keys.auth).length !== 16) return false;
  } catch (_) { return false; }
  let url;
  try { url = new URL(s.endpoint); } catch (_) { return false; }
  return url.protocol === 'https:' && PUSH_HOSTS.some(h => h.test(url.hostname));
}

/* -------------------------------------------------- Google / Firebase auth */
let oauthCache = null;
let jwksCache = null;

function pemToBytes(pem) {
  const clean = String(pem || '')
    .replace(/\\n/g, '\n')
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function getAccessToken(env) {
  if (oauthCache && oauthCache.exp > Date.now() + 60000) return oauthCache.token;
  if (!env.FIREBASE_CLIENT_EMAIL || !env.FIREBASE_PRIVATE_KEY) throw new Error('Firebase service account secrets are not set');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${toB64u(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })))}.${toB64u(enc.encode(JSON.stringify({
    iss: env.FIREBASE_CLIENT_EMAIL,
    scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  })))}`;
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemToBytes(env.FIREBASE_PRIVATE_KEY),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  const assertion = `${unsigned}.${toB64u(new Uint8Array(sig))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error('oauth ' + res.status + ' ' + (data.error_description || data.error || ''));
  oauthCache = { token: data.access_token, exp: Date.now() + (Number(data.expires_in || 3600) * 1000) };
  return oauthCache.token;
}

async function getGoogleKeys() {
  if (jwksCache && jwksCache.exp > Date.now()) return jwksCache.keys;
  const res = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  if (!res.ok) throw new Error('jwks ' + res.status);
  const data = await res.json();
  jwksCache = { keys: Array.isArray(data.keys) ? data.keys : [], exp: Date.now() + 60 * 60 * 1000 };
  return jwksCache.keys;
}

async function verifyFirebaseToken(token, env) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64u(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(fromB64u(parts[1])));
  } catch (_) { return null; }
  if (!header || header.alg !== 'RS256' || !header.kid) return null;
  const keys = await getGoogleKeys();
  const jwk = keys.find(k => k && k.kid === header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, fromB64u(parts[2]), enc.encode(parts[0] + '.' + parts[1]));
  if (!ok) return null;
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== env.FIREBASE_PROJECT_ID) return null;
  if (payload.iss !== 'https://securetoken.google.com/' + env.FIREBASE_PROJECT_ID) return null;
  if (!payload.exp || payload.exp < now) return null;
  if (payload.iat && payload.iat > now + 60) return null;
  if (!payload.sub || String(payload.sub).length > 128) return null;
  return { uid: String(payload.sub) };
}

/* ---------------------------------------------------------- Realtime Database */
function dbBase(env) {
  return String(env.FIREBASE_DB_URL || DEFAULT_DB_URL).replace(/\/+$/, '');
}

async function dbRequest(env, path, init = {}) {
  const token = await getAccessToken(env);
  const clean = String(path).split('/').filter(Boolean).map(encodeURIComponent).join('/');
  const url = `${dbBase(env)}/${clean}.json?access_token=${encodeURIComponent(token)}`;
  const res = await fetch(url, init);
  if (!res.ok) throw new Error('db ' + res.status + ' ' + clean);
  const text = await res.text();
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) { return null; }
}
function dbGet(env, path) { return dbRequest(env, path); }
function dbPut(env, path, value) {
  return dbRequest(env, path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
}
function dbDelete(env, path) {
  return dbRequest(env, path, { method: 'DELETE' });
}

/* --------------------------------------------------------------- VAPID keys */
let vapidCache = null;

async function getVapid(env) {
  if (vapidCache) return vapidCache;
  const subject = env.VAPID_SUBJECT || 'https://1metroharta.github.io/metrochat/';
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    vapidCache = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject };
    return vapidCache;
  }
  let saved = null;
  try { saved = await dbGet(env, 'push_secrets/vapid'); } catch (_) {}
  if (!saved || !saved.publicKey || !saved.privateKey) {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = toB64u(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)));
    const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
    const createdAt = Date.now();
    try { await dbPut(env, 'push_secrets/vapid', { publicKey, privateKey: jwk.d, createdAt }); } catch (_) {}
    try { saved = await dbGet(env, 'push_secrets/vapid'); } catch (_) {}
    if (!saved || !saved.publicKey || !saved.privateKey) saved = { publicKey, privateKey: jwk.d };
  }
  vapidCache = { publicKey: saved.publicKey, privateKey: saved.privateKey, subject };
  return vapidCache;
}

/* ------------------------------------------------------------ Rate limiting */
const notifyRate = new Map();
function rateOk(uid) {
  const now = Date.now();
  const list = (notifyRate.get(uid) || []).filter(t => now - t < 60000);
  if (list.length >= 40) return false;
  list.push(now);
  notifyRate.set(uid, list);
  if (notifyRate.size > 2000) notifyRate.clear();
  return true;
}

/* ------------------------------------------------------------------- helpers */
function bearer(request) {
  const h = request.headers.get('Authorization') || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

async function displayName(env, uid) {
  try {
    const u = (await dbGet(env, 'users/' + uid)) || {};
    return u.displayName || [u.firstName, u.lastName].filter(Boolean).join(' ') || (u.username ? '@' + u.username : 'MetroChat');
  } catch (_) { return 'MetroChat'; }
}

async function resolveChat(env, chatId, uid) {
  try {
    const ch = await dbGet(env, 'channels/' + chatId);
    if (ch) {
      const members = ch.members || {};
      const isAdmin = ch.ownerId === uid || (ch.admins && ch.admins[uid]);
      if (!members[uid] && !isAdmin) return null;
      return { type: 'channel', members: Object.keys(members), title: ch.name || 'Канал' };
    }
  } catch (_) {}
  try {
    const gr = await dbGet(env, 'chats/' + chatId);
    if (gr) {
      const members = gr.members || {};
      if (!members[uid]) return null;
      return { type: 'group', members: Object.keys(members), title: gr.name || 'Группа' };
    }
  } catch (_) {}
  const parts = String(chatId).split('_').filter(p => p && p.length >= 20).slice(0, 2);
  if (parts.length === 2 && parts.includes(uid)) return { type: 'dm', members: parts, title: '' };
  return null;
}

/* ------------------------------------------------------------------ handlers */
async function handleSubscribe(request, env, uid) {
  let sub;
  try { sub = await request.json(); } catch (_) { return fail('bad json', 400); }
  if (!isSubscription(sub)) return fail('bad subscription', 400);
  const id = (await sha256hex(sub.endpoint)).slice(0, 32);
  const record = {
    endpoint: sub.endpoint,
    keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    at: Date.now(),
    ua: String(request.headers.get('User-Agent') || '').slice(0, 180)
  };
  try {
    await dbPut(env, `push_subs/${uid}/${id}`, record);
  } catch (e) {
    console.error('subscribe db', e && e.message);
    return fail('storage error', 500);
  }
  return json({ ok: true, id });
}

async function handleUnsubscribe(request, env, uid) {
  let body = {};
  try { body = await request.json(); } catch (_) {}
  const endpoint = body && typeof body.endpoint === 'string' ? body.endpoint : '';
  if (!endpoint) return fail('endpoint required', 400);
  const id = (await sha256hex(endpoint)).slice(0, 32);
  try { await dbDelete(env, `push_subs/${uid}/${id}`); } catch (_) {}
  return json({ ok: true });
}

async function handleNotify(request, env, uid) {
  if (!rateOk(uid)) return json({ ok: false, error: 'rate limit' }, 429);
  let body;
  try { body = await request.json(); } catch (_) { return fail('bad json', 400); }
  const chatId = String(body && body.chatId || '').trim();
  if (!chatId || chatId.length > 200 || !/^[A-Za-z0-9_\-]+$/.test(chatId)) return fail('bad chatId', 400);
  const msgId = String(body && body.msgId || '').slice(0, 200);
  const text = String(body && body.text || '').slice(0, 300);
  const type = String(body && body.type || 'text').slice(0, 40);
  const fallback = TYPE_LABEL[type] || 'Новое сообщение';

  const chat = await resolveChat(env, chatId, uid);
  if (!chat) return fail('not a chat member', 403);

  const senderName = await displayName(env, uid);
  const recipients = chat.members.filter(x => x && x !== uid).slice(0, MAX_RECIPIENTS);
  if (!recipients.length) return json({ ok: true, sent: 0, skipped: 0, removed: 0 });

  let allSubs = {};
  try { allSubs = (await dbGet(env, 'push_subs')) || {}; } catch (e) {
    console.error('subs read', e && e.message);
    return fail('storage error', 500);
  }

  const vapid = await getVapid(env);
  const topic = 'mc' + (await sha256hex(chatId)).slice(0, 22);
  let sent = 0, skipped = 0, removed = 0, failed = 0;

  for (const r of recipients) {
    const [muted, settings] = await Promise.all([
      dbGet(env, `user_chats/${r}/${chatId}/muted`).catch(() => false),
      dbGet(env, 'user_settings/' + r).catch(() => ({}))
    ]);
    const st = settings || {};
    if (muted === true || st.notifications === false) { skipped++; continue; }
    if (chat.type === 'group' && st.notifGroups === false) { skipped++; continue; }
    if (chat.type === 'channel' && st.notifChannels === false) { skipped++; continue; }
    const userSubs = allSubs[r] || {};
    const subIds = Object.keys(userSubs);
    if (!subIds.length) { skipped++; continue; }

    let title = chat.type === 'dm' ? senderName : chat.title;
    let msgBody = st.messagePreview === false
      ? 'Новое сообщение'
      : (chat.type === 'group' ? senderName + ': ' : '') + (text || fallback);
    if (chat.type === 'channel' && text) msgBody = text;
    msgBody = String(msgBody).slice(0, 240);
    const payload = JSON.stringify({
      title,
      body: msgBody,
      chatId,
      msgId,
      tag: 'chat-' + chatId,
      url: './?chat=' + encodeURIComponent(chatId)
    });

    for (const sid of subIds) {
      const sub = userSubs[sid];
      if (!isSubscription(sub)) {
        try { await dbDelete(env, `push_subs/${r}/${sid}`); removed++; } catch (_) {}
        continue;
      }
      let res;
      try {
        res = await sendPush(sub, payload, vapid, { ttl: 600, urgency: 'normal', topic });
      } catch (e) {
        failed++;
        console.warn('push send', r, e && e.message);
        continue;
      }
      try { await res.text(); } catch (_) {}
      if (res.status >= 200 && res.status < 300) sent++;
      else if (res.status === 404 || res.status === 410) {
        try { await dbDelete(env, `push_subs/${r}/${sid}`); removed++; } catch (_) {}
      } else {
        failed++;
        console.warn('push status', res.status, 'host', new URL(sub.endpoint).host);
      }
    }
  }
  return json({ ok: true, sent, skipped, removed, failed });
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      if (request.method === 'GET' && path === '/config') {
        const vapid = await getVapid(env);
        return json({ vapidPublicKey: vapid.publicKey });
      }
      if (request.method === 'GET' && (path === '/' || path === '/health')) {
        return json({ ok: true, service: 'metrochat-push' });
      }

      if (request.method === 'POST' && (path === '/subscribe' || path === '/unsubscribe' || path === '/notify')) {
        const token = bearer(request);
        const user = await verifyFirebaseToken(token, env);
        if (!user) return fail('unauthorized', 401);
        if (path === '/subscribe') return handleSubscribe(request, env, user.uid);
        if (path === '/unsubscribe') return handleUnsubscribe(request, env, user.uid);
        return handleNotify(request, env, user.uid);
      }
      return fail('not found', 404);
    } catch (e) {
      console.error('worker error', e && e.stack || e);
      return fail('server error', 500);
    }
  }
};
