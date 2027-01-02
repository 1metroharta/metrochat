# Push-уведомления MetroChat (Web Push + VAPID + Cloudflare Worker)

Уведомления приходят, даже когда вкладка закрыта. Нужен бесплатный аккаунт Cloudflare
и ключ сервисного аккаунта Firebase. Лимит бесплатного Worker — **100 000 запросов в день**
(около 3 млн в месяц), поэтому 30–40 тыс. уведомлений в месяц укладываются с большим запасом.

```
телефон/браузер получателя  ──подписка (VAPID public)──►  Firebase push_subs/{uid}
                                                              ▲
отправитель ──POST /notify──►  Cloudflare Worker  ──читает───┘
                                     │
                                     ▼
                         push-сервис браузера (FCM / WNS / Mozilla / Apple)
                                     │
                                     ▼
                         sw.js (событие push) → уведомление
```

## ВАЖНО: ключ из переписки нужно заменить

Приватный ключ сервисного аккаунта был отправлен в чат. Считайте его раскрытым.

1. Откройте <https://console.cloud.google.com/iam-admin/serviceaccounts> → проект `metrochatmetroharta-i89op`.
2. Найдите `firebase-adminsdk-fbsvc@metrochatmetroharta-i89op.iam.gserviceaccount.com` → вкладка **Keys**.
3. Удалите ключ с ID `56ca4a67591427749f0d0c1d495e3150dec92519`.
4. Нажмите **Add key → Create new key → JSON** и скачайте новый файл.
   `client_email` останется тем же, а `private_key` будет новым.

## Шаг 1. Создать Worker в Cloudflare

1. Войдите в <https://dash.cloudflare.com> → **Workers & Pages** → **Create** → **Create Worker**.
2. Название: `shiny-heart-cf3a` (уже создан; адрес `https://shiny-heart-cf3a.1metroharta.workers.dev`). Нажмите **Deploy**.
3. Нажмите **Edit code**, удалите весь шаблон и вставьте содержимое файла
   [`push-worker/worker.js`](../push-worker/worker.js) из репозитория.
4. Нажмите **Deploy** (кнопка справа сверху).
5. Откройте **Settings → Variables and Secrets → Add** и добавьте **Variables** (обычные):

   | Имя | Значение |
   |---|---|
   | `FIREBASE_PROJECT_ID` | `metrochatmetroharta-i89op` |
   | `FIREBASE_DB_URL` | `https://metrochatmetroharta-i89op-default-rtdb.firebaseio.com` |
   | `FIREBASE_CLIENT_EMAIL` | `firebase-adminsdk-fbsvc@metrochatmetroharta-i89op.iam.gserviceaccount.com` |
   | `VAPID_SUBJECT` | `https://1metroharta.github.io/metrochat/` |

6. Добавьте **Secret** (Type: Secret):

   | Имя | Значение |
   |---|---|
   | `FIREBASE_PRIVATE_KEY` | поле `private_key` из **нового** JSON. Вставляйте целиком, включая строки `-----BEGIN PRIVATE KEY-----` и `-----END PRIVATE KEY-----` и переносы строк. |

   VAPID-ключи вводить не нужно: Worker сам создаст пару ключей при первом запуске
   и сохранит её в Firebase в узле `push_secrets/vapid` (он закрыт правилами).
   Если хотите свои ключи — добавьте ещё два Secret: `VAPID_PUBLIC_KEY` и `VAPID_PRIVATE_KEY`.
7. Скопируйте адрес Worker: он показан вверху страницы Worker, вид
   `https://shiny-heart-cf3a.1metroharta.workers.dev`.

## Шаг 2. Указать адрес Worker в Firebase

1. Откройте <https://console.firebase.google.com> → проект `metrochatmetroharta-i89op` → **Realtime Database → Data**.
2. В узле `app_config` добавьте дочерний узел:
   - ключ: `pushWorkerUrl`
   - значение: `https://shiny-heart-cf3a.1metroharta.workers.dev` (без `/` в конце).
3. Нажмите **Add**.

После этого у всех пользователей в «Настройки → Уведомления» появится пункт
**«Уведомления в закрытой вкладке»**. Включать его нужно один раз на каждом устройстве.

## Шаг 3. Опубликовать правила Firebase

Откройте **Realtime Database → Rules**, вставьте текст из `database.rules.json`
и нажмите **Publish**. Добавлены два закрытых узла: `push_subs` и `push_secrets`
(запись в них идёт только с сервера через сервисный аккаунт).

## Проверка

1. Откройте <https://1metroharta.github.io/metrochat/> на компьютере или телефоне (нужен HTTPS).
2. Настройки → Уведомления → включите «Уведомления в закрытой вкладке» и разрешите уведомления.
3. Во вкладке **Application/Network** или в Firebase → Data должно появиться `push_subs/<ваш uid>/...`.
4. Закройте вкладку MetroChat и напишите вам с другого аккаунта — придёт системное уведомление.
5. Нажмите на уведомление — откроется нужный чат.

## Если не работает

- **«Сервер push ещё не подключён»** — не добавлен `app_config/pushWorkerUrl` или адрес не начинается с `https://`.
- **401 unauthorized** — ключ из Firebase не совпадает с приложением (проверьте `FIREBASE_PROJECT_ID`), или старый ID-токен.
- **500 storage error / oauth** — неверный `FIREBASE_PRIVATE_KEY` (нет переносов строк или ключ удалён) либо не запущен сервисный аккаунт.
- **На iPhone** push работают только в приложении, добавленном на экран «Домой» (iOS 16.4+): Safari → «Поделиться» → «На экран Домой».
- **Бесплатный лимит Worker** — 100 000 запросов в день, 10 мс процессора на запрос и 50 исходящих запросов за раз. Если в группе больше 10 получателей, push приходит первым 10 из них. Платный тариф $5/мес снимает эти ограничения.
- **В журнале Worker** (`Workers & Pages → metrochat-push → Logs`) видны ошибки отправки и коды ответа push-сервисов.

## Деплой из консоли (необязательно)

```bash
cd push-worker
npx wrangler login
npx wrangler deploy
npx wrangler secret put FIREBASE_PRIVATE_KEY
```

## Файлы

| Файл | Назначение |
|---|---|
| `push-worker/worker.js` | Cloudflare Worker: подписка, отписка, рассылка Web Push с VAPID |
| `push-worker/wrangler.toml` | Конфигурация Worker (переменные окружения) |
| `sw.js` | Показ уведомления по событию `push`, клик открывает нужный чат |
| `app.js` (ранее внутри `index.html`) | Слой `mc84`: подписка на push, кнопка в настройках, вызов `/notify` после отправки |
| `styles.css` | Стили приложения (вынесены из `index.html`) |
| `database.rules.json` | Закрытые узлы `push_subs` и `push_secrets` |
