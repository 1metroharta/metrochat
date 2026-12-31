/* ============================================================================
   MetroChat — серверные функции Firebase
   1) metroAi        — прокси к OpenAI (ключ хранится в секрете, не в браузере)
   2) pushOnMessage  — push-уведомления FCM о новых сообщениях

   Деплой:  firebase deploy --only functions
   Требуется план Blaze (Cloud Functions).
   ========================================================================== */
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onValueWritten } = require('firebase-functions/v2/database');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');
const { getMessaging } = require('firebase-admin/messaging');

initializeApp();

const REGION = 'europe-west1';
const OPENAI_API_KEY = defineSecret('OPENAI_API_KEY');

/* ------------------------------------------------------------------ Metro AI */
exports.metroAi = onCall({
  region: REGION,
  secrets: [OPENAI_API_KEY],
  maxInstances: 20,
  timeoutSeconds: 20,
  memory: '256MiB'
}, async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Войдите в MetroChat.');
  const data = request.data || {};
  const instructions = String(data.instructions || 'Ты — Metro AI. Отвечай на языке пользователя.').slice(0, 5000);
  if (!Array.isArray(data.messages) || data.messages.length < 1 || data.messages.length > 40) {
    throw new HttpsError('invalid-argument', 'Некорректная история диалога.');
  }
  const messages = data.messages.map((item) => {
    const role = item && (item.role === 'assistant' ? 'assistant' : 'user');
    const content = String((item && item.content) || '').slice(0, 5000);
    return { role, content };
  });
  const totalChars = messages.reduce((n, item) => n + item.content.length, 0);
  if (totalChars > 48000) throw new HttpsError('invalid-argument', 'Слишком длинный запрос.');

  let response;
  try {
    response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY.value()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        // Быстрая модель по умолчанию: ответ приходит за ~1 секунду.
        model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
        instructions,
        input: messages,
        max_output_tokens: 600
      })
    });
  } catch (error) {
    console.error('OpenAI network error:', error);
    throw new HttpsError('unavailable', 'AI-сервис временно недоступен.');
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('OpenAI response error:', response.status, payload && payload.error && payload.error.message);
    throw new HttpsError('unavailable', 'Не удалось получить ответ AI. Проверьте ключ и доступность модели.');
  }
  const outputText = Array.isArray(payload.output)
    ? payload.output
        .flatMap((item) => (Array.isArray(item && item.content) ? item.content : []))
        .filter((item) => item && item.type === 'output_text')
        .map((item) => String(item.text || ''))
        .join('\n')
    : '';
  const text = String(payload.output_text || outputText).trim();
  if (!text) throw new HttpsError('unavailable', 'AI вернул пустой ответ.');
  return { text };
});

/* --------------------------------------------------------------- Push (FCM) */
const TYPE_LABEL = {
  image: '🖼 Фото',
  file: '📄 Файл',
  poll: '📊 Опрос',
  voice: '🎤 Голосовое',
  sticker: '😀 Стикер',
  videoCircle: '⭕ Видеокружок',
  weather: '🌤 Погода',
  geo: '📍 Геолокация'
};

async function recipientsFor(chatId) {
  const db = getDatabase();
  try {
    const ch = await db.ref('channels/' + chatId).get();
    if (ch.exists()) return Object.keys(ch.val().members || {});
  } catch (_) {}
  try {
    const gr = await db.ref('chats/' + chatId).get();
    if (gr.exists()) return Object.keys(gr.val().members || {});
  } catch (_) {}
  // Личный чат: id строится из uid'ов (dm_<uidA>_<uidB>). UID Firebase ≥ 20 символов.
  return String(chatId).split('_').filter((p) => p && p.length >= 20).slice(0, 2);
}

async function displayName(uid) {
  try {
    const snap = await getDatabase().ref('users/' + uid).get();
    const u = snap.val() || {};
    return u.displayName || [u.firstName, u.lastName].filter(Boolean).join(' ') || (u.username ? '@' + u.username : 'MetroChat');
  } catch (_) {
    return 'MetroChat';
  }
}

exports.pushOnMessage = onValueWritten({
  ref: 'messages/{chatId}/{msgId}',
  region: REGION,
  memory: '512MiB',
  timeoutSeconds: 60
}, async (event) => {
  const before = event.data.before.exists();
  const after = event.data.after.val();
  // Только новые сообщения: правки и удаления не пушим.
  if (before || !after || after.system || after.deleted) return;
  const chatId = event.params.chatId;
  const from = after.senderId;
  if (!from) return;

  let recipients = [];
  try { recipients = await recipientsFor(chatId); } catch (e) { console.warn('recipients', e); }
  recipients = recipients.filter((u) => u && u !== from);
  if (!recipients.length) return;

  const tokens = [];
  await Promise.all(recipients.map(async (uid) => {
    try {
      const db = getDatabase();
      const [muted, tok] = await Promise.all([
        db.ref(`user_chats/${uid}/${chatId}/muted`).get(),
        db.ref('fcm_tokens/' + uid).get()
      ]);
      if (muted.val() === true) return;
      Object.keys(tok.val() || {}).forEach((token) => tokens.push({ uid, token }));
    } catch (_) {}
  }));
  if (!tokens.length) return;

  const name = await displayName(from);
  const body = after.text ? String(after.text).slice(0, 160) : (TYPE_LABEL[after.type] || 'Новое сообщение');
  const unique = [...new Map(tokens.map((t) => [t.token, t])).values()];
  const messaging = getMessaging();
  const stale = [];

  for (let i = 0; i < unique.length; i += 500) {
    const batch = unique.slice(i, i + 500);
    try {
      const res = await messaging.sendEachForMulticast({
        tokens: batch.map((b) => b.token),
        notification: { title: name, body },
        data: { type: 'message', chatId, msgId: event.params.msgId },
        webpush: {
          fcmOptions: { link: './?chat=' + encodeURIComponent(chatId) },
          notification: { icon: './icon-192.png', badge: './icon-192.png', tag: 'mc-' + chatId }
        }
      });
      res.responses.forEach((r, idx) => {
        if (r.success) return;
        const code = (r.error && r.error.code) || '';
        if (code.includes('registration-token-not-registered') || code.includes('invalid-argument')) {
          stale.push(batch[idx]);
        }
      });
    } catch (e) {
      console.error('push batch failed', e);
    }
  }

  const db = getDatabase();
  await Promise.all(stale.map((s) =>
    db.ref(`fcm_tokens/${s.uid}/${s.token}`).remove().catch(() => {})
  ));
});
