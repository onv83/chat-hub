# chathub-send-mcp

Локальный stdio MCP-сервер для [ChatHub](../../README.md). Даёт агенту три
инструмента поверх loopback HTTP API запущенного ChatHub: список избранных
чатов, отправку (включая `dry_run`) и health-check.

Секреты в коде и конфиге не хранятся: порт и Bearer-токен читаются на каждый
вызов из `send-api.json`, который ChatHub публикует в своём `userData`.
Токен не возвращается инструментами, не пишется в логи и не попадает в текст
ошибок.

## Инструменты

| Инструмент | Аргументы | Результат |
|---|---|---|
| `chathub_health` | — | Ответ `GET /api/health`: `{ok, app, version, services}` |
| `chathub_list_chats` | `service: "mm" \| "tg" \| "max" \| "ydx" \| null` | `[{pinId, service, title}]` из `GET /api/chats` |
| `chathub_send_message` | `pin_id`, `text`, `dry_run=false`, `client_msg_id=null` | Ответ `POST /api/send` как есть: `ok/status/error/detail`; при HTTP-ошибке добавляются `http_status` и читаемое `message` |

`dry_run=true` проверяет цель без доставки. `client_msg_id` — ключ
идемпотентности: повтор с тем же значением возвращает исходный результат, а не
отправляет сообщение второй раз. Таймаут чтения/списка — 10 с, отправки — 60 с.

## Конфигурация

| Переменная | По умолчанию |
|---|---|
| `CHATHUB_SEND_API_FILE` | `C:/Users/Lenovo/chat-hub-coordination/DEV-0.6.1-20261217/profile/send-api.json` |

Файл перечитывается на каждый вызов, поэтому перезапуск ChatHub (новый порт
или токен) подхватывается без перезапуска MCP-сервера.

## Запуск

```bash
uv sync --frozen
uv run chathub-send-mcp
```

Или из любого каталога:

```bash
uv run --directory C:/Users/Lenovo/chat-hub-coordination/DEV-0.6.1-20261217/mcp-connectors/chathub-send-mcp chathub-send-mcp
```

Пример регистрации в MCP-клиенте (Hermes):

```bash
hermes config set mcp_servers.chathub_send '{"command":"uv","args":["run","--directory","C:/Users/Lenovo/chat-hub-coordination/DEV-0.6.1-20261217/mcp-connectors/chathub-send-mcp","chathub-send-mcp"]}'
```

## Тесты

```bash
uv run pytest
```

Smoke-тест поднимает фейковый HTTP-сервер на `127.0.0.1`, подменяет
`CHATHUB_SEND_API_FILE` временным файлом и проверяет health, фильтр чатов,
dry-run/боевую форму запроса, HTTP-ошибки, неверный токен и регистрацию
инструментов FastMCP. Реальные сообщения не отправляются.