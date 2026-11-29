/* MetroChat — service worker для Firebase Cloud Messaging.
   Показывает push-уведомления, когда приложение закрыто или свёрнуто. */
importScripts('https://www.gstatic.com/firebasejs/11.6.0/firebase-app-compat.js');
importScripts('https://www.gstatic.com/firebasejs/11.6.0/firebase-messaging-compat.js');

firebase.initializeApp({
  apiKey: 'AIzaSyDIpe10bCclSO4C3KmYWT6vseRdR5wOnRA',
  authDomain: 'metrochatmetroharta-i89op.firebaseapp.com',
  databaseURL: 'https://metrochatmetroharta-i89op-default-rtdb.firebaseio.com',
  projectId: 'metrochatmetroharta-i89op',
  storageBucket: 'metrochatmetroharta-i89op.firebasestorage.app',
  messagingSenderId: '140484380023',
  appId: '1:140484380023:web:725d1c7e921d05630d0d72'
});

const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  const n = payload.notification || {};
  const d = payload.data || {};
  const options = {
    body: n.body || 'Новое сообщение',
    icon: './icon-192.png',
    badge: './icon-192.png',
    tag: d.chatId ? 'mc-' + d.chatId : 'metrochat',
    data: { chatId: d.chatId || '', msgId: d.msgId || '' }
  };
  self.registration.showNotification(n.title || 'MetroChat', options);
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const link = data.chatId ? './?chat=' + encodeURIComponent(data.chatId) : './';
  event.waitUntil((async () => {
    const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = list.find((c) => 'focus' in c) || list[0];
    if (client) {
      await client.focus();
      if (data.chatId) client.postMessage({ type: 'open-chat', chatId: data.chatId });
      return;
    }
    await self.clients.openWindow(link);
  })());
});
