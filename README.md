# tg-bot

Telegram-бот для управления заявками. Telegraf 4 + Google Sheets.

## Запуск (как есть)

```bash
npm install        # или pnpm install / yarn
cp .env.example .env
# заполнить переменные в .env
npm run dev        # tsx watch
# или для продакшена:
npm run build && npm run start:prod
```

Нужен Node.js 20+ (тестировалось на 24).

## ВАЖНО: перенос на свой сервер (Google Sheets)

Этот бот изначально работал на Replit и ходил в Google Sheets через
**Replit Connectors** (`@replit/connectors-sdk`, переменные `REPLIT_CONNECTORS_HOSTNAME`
и `REPL_IDENTITY` / `WEB_REPL_RENDERER_TOKEN`). На обычном сервере этих
переменных нет — пакет работать не будет.

Нужно переписать **только файл `src/sheets.ts`**, верхнюю обвязку (3 функции
`get/post/put` через `connectors.proxy("google-sheet", ...)`) — на прямые
вызовы Google Sheets API через `googleapis`.

### Что сделать

1. Создать в Google Cloud сервис-аккаунт, скачать JSON-ключ, открыть таблицу
   `1W0zV2AtGacsS5mts1LPt5Z0KlEyBKqLgJzgSqXJ32r4` на редактирование для email
   этого сервис-аккаунта.

2. Установить зависимости:

   ```bash
   npm install googleapis google-auth-library
   ```

3. В `src/sheets.ts` заменить блок инициализации:

   ```ts
   // было:
   import { ReplitConnectors } from "@replit/connectors-sdk";
   const connectors = new ReplitConnectors();

   async function get(path: string) {
     const res = await connectors.proxy("google-sheet", path, { method: "GET" });
     return res.json();
   }
   // ...post / put аналогично
   ```

   на:

   ```ts
   import { google } from "googleapis";
   import { GoogleAuth } from "google-auth-library";

   const auth = new GoogleAuth({
     keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
     scopes: ["https://www.googleapis.com/auth/spreadsheets"],
   });
   const sheets = google.sheets({ version: "v4", auth });

   // Все вызовы вида connectors.proxy("google-sheet", "/v4/spreadsheets/{ID}/values/...")
   // переписать на sheets.spreadsheets.values.get / .update / .batchUpdate / .append.
   ```

   Контракт ответа Google API совпадает с тем, что возвращал прокси —
   остальной код (`getSheetData`, `appendRow`, `updateRange`, `updateCell`,
   `insertRowAt`, `getNextOrderNumber` и т.д.) трогать не нужно.

4. После замены можно убрать `@replit/connectors-sdk` из `package.json`.

## Переменные окружения

См. `.env.example`. Минимум для работы:

| Переменная | Назначение |
|---|---|
| `TELEGRAM_BOT_TOKEN` | токен бота от @BotFather (обязательно) |
| `OPENAI_API_KEY` | ключ OpenAI для голосового ввода заявок (`gpt-4o-mini-transcribe` для речи, `gpt-4o-mini` для извлечения полей). Без него AI-функции автоматически отключатся |
| `YANDEX_DISK_TOKEN` | OAuth-токен Яндекс.Диска (для фото отчётов) |
| `GOOGLE_APPLICATION_CREDENTIALS` | путь к JSON-ключу сервис-аккаунта Google (после переезда `src/sheets.ts` на googleapis) |

## Запуск как сервис

Под systemd, пример `/etc/systemd/system/tg-bot.service`:

```ini
[Unit]
Description=tg-bot
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/tg-bot
EnvironmentFile=/opt/tg-bot/.env
ExecStart=/usr/bin/node dist/index.js
Restart=always
RestartSec=5
User=tgbot

[Install]
WantedBy=multi-user.target
```

```bash
npm run build
sudo systemctl daemon-reload
sudo systemctl enable --now tg-bot
journalctl -u tg-bot -f
```

## Что внутри

- `src/index.ts` — основной файл бота (Telegraf, мастер создания заявки,
  меню, поллер новых заявок).
- `src/sheets.ts` — слой работы с Google Sheets (читает/пишет лист «Заявки»,
  «СПР. Клиенты», «СПР. Сотрудники», «СПР. Спецификация работ/материалов»,
  «Операции» и др.).
- `src/yandexDisk.ts` — загрузка фото на Яндекс.Диск.
- `src/ai.ts` — обвязка OpenAI (опционально).

ID таблицы захардкожен в `src/sheets.ts` (`SPREADSHEET_ID`). Если переедете
на другую таблицу — поменять там.

## Особенности логики (важно для эксплуатации)

- **Поллер уведомлений** (`pollNewSheetOrders`, `src/index.ts`) раз в минуту
  читает лист «Заявки» и для строк со статусом «Новая»/«В работе» с пустой
  колонкой «Уведомлено» отправляет уведомление ответственному и проставляет
  «да». Если стереть «да» вручную — в течение ~1–2 минут уведомление уйдёт
  заново. Защита от дубля — in-memory cooldown 90 секунд.
- **Лок «Редактируется»** в листе «Заявки» — это mutex на правку заявки. Если
  бот упал во время редактирования — снять флаг руками в таблице.
- **Авторизация** — по `Telegram ID` сотрудника из листа «СПР. Сотрудники».
  Без записи в таблице бот пользователя не пустит.
