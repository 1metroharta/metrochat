# Push-уведомления MetroChat — настройка сервера

Уведомления в закрытом приложении требуют двух вещей: **VAPID-ключа** в браузере
и **Cloud Function**, которая отправляет push через Firebase Cloud Messaging (FCM).
Код уже добавлен в проект — осталось включить его в консоли Firebase.

## Что уже в репозитории

| Файл | Назначение |
|---|---|
| `functions/index.js` | `metroAi` + `pushOnMessage` — пушит новое сообщение всем участникам чата |
| `firebase-messaging-sw.js` | service worker, показывает push при закрытом приложении |
| `database.rules.json` | новый узел `fcm_tokens` (только владелец читает/пишет свои токены) |
| `index.html` | `mc61RegisterPush()` — сохраняет FCM-токен устройства в `fcm_tokens/<uid>` |

## Шаги

1. **План Blaze.** Cloud Functions работают только на Blaze (оплата по факту, есть бесплатный лимит).
2. **Включите Cloud Messaging**: Firebase Console → Project settings → Cloud Messaging.
3. **Создайте Web Push-сертификат (VAPID)**: в том же разделе → *Web configuration* →
   *Web Push certificates* → **Generate key pair**. Скопируйте публичный ключ.
4. **Вставьте ключ в приложение.** В `index.html` перед `<script type="module">`
   добавьте строку с вашим ключом:
   ```html
   <script>window.MC_FCM_VAPID = 'ВСТАВЬТЕ_ПУБЛИЧНЫЙ_VAPID_КЛЮЧ';</script>
   ```
   Ключ публичный — его можно хранить в коде.
5. **Задеплойте функции и правила:**
   ```bash
   cd functions && npm install
   cd ..
   firebase deploy --only functions,database
   ```
6. **Проверьте:** откройте приложение по HTTPS, разрешите уведомления, напишите
   с другого аккаунта. В Realtime Database появится `fcm_tokens/<uid>/<token>`,
   а в логах функции — отправка.

## Как это работает

```
новое сообщение → messages/{chatId}/{msgId}
      ↓ (триггер onValueWritten)
pushOnMessage → находит участников чата → читает fcm_tokens/<uid>
      ↓
FCM → firebase-messaging-sw.js → системное уведомление
```

Отключённые чаты (`user_chats/<uid>/<chatId>/muted = true`) и сам отправитель
пропускаются. Недействительные токены удаляются автоматически.

## Если push не приходят

- Приложение должно открываться по **HTTPS** (или `localhost`).
- Разрешение на уведомления должно быть выдано (Настройки → Уведомления).
- В `index.html` должен быть заполнен `window.MC_FCM_VAPID`.
- Проверьте, что `functions/index.js` задеплоен: `firebase functions:list`.
- Cloud Scheduler / Functions должны быть включены в проекте.

## Без Cloud Functions

Полностью без сервера push в закрытое приложение невозможен: браузер не может
сам инициировать доставку. Альтернатива — сторонний push-сервис (OneSignal),
но он всё равно требует серверной интеграции для отправки по событиям Firebase.
