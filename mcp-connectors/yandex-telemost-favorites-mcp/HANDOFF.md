# Передача: Yandex Telemost favorites MCP

## Состояние (проверено)

- Проект: `C:\Users\Lenovo\AppData\Local\hermes\integrations\yandex-telemost-favorites-mcp`
  (`uv sync`, venv в `.venv`, пакет установлен, запуск через
  `C:\Users\Lenovo\AppData\Local\hermes\bin\uv.exe`).
- 28 юнит-тестов зелёные (`uv run python -m unittest discover -s tests -v`),
  1 skip: создание file-symlink запрещено правами Windows; junction-тест проходит.
- Подключено к Hermes как `mcp_servers.yandex_telemost_favorites` (stdio,
  `trust: untrusted`). `hermes mcp test` → 4 инструмента.
  Прямой `mcp_servers.yandex_telemost` удалён из конфига.
- Живой прогон через настоящий gateway (реальный токен и сервер Яндекса):
  11 избранных чатов, чтение сообщения совпало по id, непинованный чат — отказ.
- Токен: Windows SecretStore, имя `yandex-telemost-oauth-token`; в процесс
  попадает как `YANDEX_TELEMOST_OAUTH_TOKEN` из
  `C:\Users\Lenovo\AppData\Local\hermes\bin\hermes-rupost-launch.ps1`.

## Инструменты (все read-only)

| Инструмент | Что делает |
|---|---|
| `favorite_chats_list` | Список только текущих избранных чатов (chat_id + title), без сети наружу |
| `favorite_chat_messages_list` | Страница сообщений чата; `chat_id`+`limit` или `cursor` |
| `favorite_thread_messages_list` | Страница треда; `chat_id`+`thread_id`(+`limit`) или `cursor` |
| `favorite_chat_message_get` | Одно сообщение по `chat_id`+`message_id` |

Участники чата сознательно не реализованы: ответ `list_chat_members` не содержит
`chat.id`, поэтому область ответа нельзя доказать — fail-closed.

## Архитектура и защита

- `policy.py` — единственный источник авторизации: `%APPDATA%\ChatHub\config.json`,
  только `serviceId == "ydx"`. Групповой пин `/chats/<percent-id>` → `0/NN/<uuid>`,
  личный `/user/<peer>` → `min(guid)_max(guid)` (self GUID из
  `telemost.get_current_user`). Конфиг читается на каждый вызов.
- Чтение конфига: `os.open` с `O_NOFOLLOW`, проверка `S_ISREG`, `lstat` файла и
  **всей цепочки родительских каталогов** на link/reparse (ловит junction и на самом
  файле, и выше), сверка `(st_dev, st_ino)`, лимит 1 MiB, запрет duplicate JSON keys.
  Любая невалидная запись ydx — deny целиком.
- `gateway.py` — фиксированный allowlist инструментов, строгие схемы аргументов,
  HMAC-курсор с привязкой к инструменту и чату, проверка `items[].chat.id` и
  top-level `chat.id` до возврата, ошибки апстрима не становятся пустым успехом.
- `upstream.py` — официальный MCP `https://mcp.360.yandex.net/v1/telemost/mcp`,
  заголовок `Authorization: OAuth <token>`. На старте сначала читается и валидируется
  профиль, только потом запрашивается личность. Ошибки поднимаются без цепочки
  исключений, чтобы токен не попал в traceback.
- `server.py` — low-level `Server` (MCP SDK 2.3.0), ошибки санитизируются в
  `is_error` без деталей.

## Подтверждённые факты про API

- `telemost.get_chat` принимает и декодированный групповой ID, и DM-ID `guid_guid`.
- `telemost.list_chat_messages` / `list_thread_messages` отдают
  `{items, next_cursor, request_id}`; у каждого item есть `chat.id`.
- `get_chat_message` возвращает объект с `chat.id`; `list_chat_members` — нет.
- `get_current_user` даёт ровно один GUID, он же собственный в DM-ID.

## Что осталось

1. Повторный аудит закрыт: 3 из 4 находок PASS, обход через промежуточный
   junction исправлен и покрыт тестом; контрольный прогон — 29 тестов, 1 skip.
   При новых требованиях — прогнать полный аудит заново.
2. Перезапуск Hermes нужен, чтобы инструменты появились в текущем Desktop-процессе
   (launcher уже экспортирует токен).
3. Остаточный риск: любое локальное изменение `config.json` трактуется как выдача
   доступа; защита от вредоносного процесса того же пользователя не предусмотрена.
