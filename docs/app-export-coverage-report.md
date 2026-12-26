# Покрытие выгрузки ChatHub 0.5.6 — отчёт

- Кандидат: `C:\Users\Lenovo\chat-hub-coordination\candidate-cov-export-20261216` (точная копия 0.5.6, commit `11a0d1d`).
- Дата: 2026-12-16.
- Границы: production и DEV не изменялись, сеть и реальные коннекторы не использовались, данные синтетические.
- Добавленные тесты: `tests/app-export-*.mjs`, перечислены в `package.json` → `npm test`.
- Результат: `node --test tests/app-export-*.mjs` — **231 сценарий, 231 pass, 0 fail**.
- Базовый `npm test` до изменений красный: **1287 тестов, 235 fail**. Это чужие падения, они не исправлялись (по условию задачи). Наши файлы в общий прогон добавлены и сами по себе зелёные.

## Сценарии по областям

| # | Область | Файл | Сценариев | Что проверено |
|---|---|---|---|---|
| 1 | План: режимы all/pins/one-tg, фильтры проектов, manifest | `tests/app-export-plan.mjs` | 27 | `buildManifest` (exportAll, projectless, bad_project/bad_url/unsupported_service, порядок и дубли проектов, annotation, schema v2, selectedChats); `selectPins`/`normalizePinIds` (PINS_EMPTY/PINS_NOT_FOUND, потолок 500); renderer-запросы ALL/pins/one-tg и `mergeRetryReport`; IPC `mcp:export` в vm: all, pins, one-tg-отказ, NO_PROJECTS, запрет подмены exportDir, EXPORT_DIR_FORBIDDEN |
| 2 | Адаптеры MM/TG/MAX/YDX на синтетических ответах | `tests/app-export-adapters.mjs` | 64 | MM: выбор read_channel/history_range/day_summary, timezone, HTML/entities, timestamp, BAD_CHAT_ID, dedupe/version conflict, курсоры, отмена, resource-лимиты, пустота по двум чтениям; MAX: limit/chat_id/NO_MESSAGES/ошибки схемы/эпоха/ссылки; YDX legacy: title vs URL, пагинация, 500/10 страниц, ошибки страниц, вложения не выгружаются; YDX all_history: cutoff, undated, версии, курсоры, timeout, identity URL; TG: отдельного адаптера нет — только prefetched (см. п.7) |
| 3 | Лимит сообщений, глубина, порядок, дедуп, недатированные, целостность | `tests/app-export-window.mjs` | 30 | `chat-limit` (границы 1..10000, приоритет источников, undated); `message-order` (ms, dayOnly/cutoffUncertain, числовые ID, стабильность, окно, дубли); мост: глубина включительно, сортировка, undated-хвост, лимит на каждый чат, v2 cutoff, dayOnly, 10000 сообщений, строка >65536, суммарные >8 MiB, >1024 ссылок; `export-integrity`: MISSING/EXTRA/DUPLICATE/ORDER/NEWEST/COUNT, разбор экранированного ID |
| 4 | Markdown-формат (время/автор/вложения) и имя файла | `tests/app-export-markdown.mjs` | 32 | Новосибирская дата, `formatTimestamp`/`formatDateOnly`, YAML-шапка, partial/incomplete, v2-поля, заголовки сервисов, coverage/reason/acquisition/dimensions, таблица (экранирование, ссылки без дублей), dayOnly, cutoffUncertain, ошибки без секции, вложения/реакции не печатаются; `naming`: санитизация, проекты, комментарий, обрезка до 120, коллизии -2/-3, старое `fileName` |
| 5 | Запись в каталог и отказы, `.prev`, коллизии, повтор | `tests/app-export-write.mjs` | 21 | Атомарная запись и отсутствие tmp, одно поколение `.prev`, отказы EXPORT_NAME_INVALID/DIR_MISSING/NOT_DIR/NOT_WRITABLE, rollback при rename-сбое, DEV-эксклюзив, ENOSPC-обёртка, NUL-имя (дефект), коллизии -2 и чужой файл, свой файл + `.prev`, `..` в названии (дефект), отказ writer-а, ветка retry (дефект) и prefetched-skip |
| 6 | Реестр, установка, probe, trust, коды коннекторов | `tests/app-export-registry.mjs` | 32 | `loadRegistry` (MISSING/INVALID/version/connectors), `validateConnector` (mode/shell/command/UNC/roots/args/env/tools), `probeConnector` (TOOLS_MISMATCH, whoami, секреты, PROBE_TIMEOUT, закрытие клиента), `installConnector`/`connectExisting` (mm/max, профиль MAX, отказ probe), `trustedSourceVerifiers` (complete/provenance, подделки, identity), коды через bridge (TOOL_NOT_ALLOWED, CONNECTOR_MISSING, транспортные, CHAT_TIMEOUT, TOKEN_MISSING-дефект) |
| 7 | Manifest/prefetch, отчёт и вердикт, таймауты, отмена, лимиты байтов | `tests/app-export-bridge.mjs` | 25 | `assertManifest`; MAX/TG prefetched (ok/error/skipped/dayOnly/empty TG/maxNotes); MM EMPTY_CONFIRMED и запрет при ошибке; v2 по файлу на чат, requested-проекция, отмена до/во время чата, CHAT_TIMEOUT, SOURCE_CONTRADICTION; `buildReport` (ok/truncated/complete, errors, notes, diag, integrity, лимиты) |

Итого: **231 сценарий**. Все — на реальном коде `mcp-export/**` и извлечённых функциях `renderer.js`/`main.js` в vm; копий логики нет.

## Покрытие кода (node --experimental-test-coverage, только app-export-*.mjs)

| Модуль | line % | branch % |
|---|---:|---:|
| core/chat-limit.js | 100.00 | 89.47 |
| core/coverage.js | 94.55 | 92.19 |
| core/dedupe.js | 100.00 | 84.62 |
| core/export-integrity.js | 100.00 | 81.25 |
| core/markdown.js | 98.68 | 92.48 |
| core/message-order.js | 99.36 | 88.75 |
| core/naming.js | 97.52 | 80.56 |
| core/plan.js | 100.00 | 86.21 |
| core/projects.js | 100.00 | 82.76 |
| core/write.js | 88.00 | 86.89 |
| adapters/max.js | 98.25 | 85.94 |
| adapters/mm.js | 83.60 | 71.72 |
| adapters/ydx.js | 95.32 | 79.52 |
| bridge/report.js | 98.44 | 90.55 |
| bridge/registry.js | 94.24 | 84.15 |
| bridge/main.js | 73.36 | 82.59 |
| registry/install.js | 86.71 | 67.63 |

`bridge/main.js` без покрытия остаются CLI/probe-ветки и часть rollback/readback-путей; они не относятся к пользовательскому сценарию выгрузки и уже частично покрыты существующими `mcp-bridge.mjs`/`mcp-ipc.mjs`.

## Найденные дефекты

| ID | Severity | Файл:строка | Дефект | Тест |
|---|---|---|---|---|
| B-01 | P1 | `mcp-export/bridge/main.js:705-711`, `core/message-order.js:122`, `core/export-integrity.js:125` | Legacy-prefetched `dayOnly` кладётся в окно с конечным `time`, окно сортирует его как датированное, а integrity считает `dayOnly` недатированным → ложный `ORDER_NOT_MONOTONIC`, чат становится `error`, файл помечается incomplete. В v2 ветка не срабатывает (time=NaN), но legacy-путь затронут. Совпадает с чужим падением `mcp-bridge.mjs` «prefetched: dayOnly…». | `app-export-bridge.mjs` «dayOnly legacy даёт ложный ORDER_NOT_MONOTONIC» |
| B-02 | P2 | `mcp-export/core/markdown.js:70` | `formatTimestamp` для ydx-эпохи режет `:SS.mmmZ` целиком, поэтому секунды теряются: `04:05:09` печатается как `04:05`. Комментарий обещает сохранение секунд. | `app-export-markdown.mjs` «formatTimestamp с подтверждённой зоной и без неё» |
| B-03 | P2 | `mcp-export/bridge/main.js:60-65`, `:982`, `:1050` | `RETRYABLE_CHAT_CODES` (TG_PEER_NOT_READY, TG_READ_FAILED, MAX_IDENTITY_CHANGED, TG_FEED_OWNER_MISMATCH) недостижим: catch заменяет эти коды на `adapter_error` раньше, чем `maybeRetryChat` их увидит. Автоматический повтор шага чата фактически не работает; `RETRY_ONCE`/`RETRY_FAILED_TWICE`/`RETRY_SKIPPED_BUDGET` не выставляются. | `app-export-write.mjs` «TG_PEER_NOT_READY адаптера не доходит до повтора», «повторный сбой TG_READ_FAILED», «бюджет не влияет» |
| B-04 | P2 | `mcp-export/bridge/main.js:381`, `:982` | `TOKEN_MISSING` (и `CHAT_NOT_FOUND`/`MULTIPLE_CHATS` из ydx) не входят в список разрешённых кодов catch и превращаются в `adapter_error`. Пользователь видит общий код вместо точной причины; исходный код также теряется в `mcp-bridge` тестах YDX. | `app-export-registry.mjs` «ydx без токена… теряет TOKEN_MISSING» |
| B-05 | P2 | `mcp-export/core/write.js:44,51,55`, `bridge/main.js:1496-1498` | Отказы каталога бросаются plain `Error` без `error.code`; `describeWriteError` возвращает `null`, и отчёт получает `EXPORT_WRITE_FAILED` вместо `EXPORT_DIR_MISSING`/`NOT_DIR`/`NOT_WRITABLE`. | `app-export-write.mjs` «отсутствие каталога — EXPORT_WRITE_FAILED» |
| B-06 | P2 | `mcp-export/core/naming.js:26-32`, `core/write.js:33` | Внутренние `..` в названии чата не санитизируются (`a..b` → `Telegram_a..b_…md`), а `validateName` отвергает имя; чат не выгружается, ошибка `EXPORT_WRITE_FAILED`. | `app-export-write.mjs` «имя с «..» в названии чата ломает запись» |
| B-07 | P3 | `mcp-export/core/write.js:32-35` | `validateName` не проверяет управляющие символы: имя с `\u0000` падает TypeError из `fs`, а не `EXPORT_NAME_INVALID`. | `app-export-write.mjs` «NUL в имени не даёт EXPORT_NAME_INVALID» |
| B-08 | P3 | `mcp-export/core/message-order.js:123-128` | `buildChatWindow` дедуплицирует только по `messageId`, тогда как `dedupeMessages` — по `service+chatId+messageId`. Одинаковый ID у двух сервисов в одном файле теряет сообщение. | `app-export-window.mjs` «дубль id между сервисами схлопывается» |
| B-09 | P3 | `mcp-export/core/chat-limit.js:54-76`, `core/message-order.js:130-144` | Две разные семантики лимита: `applyChatMessageLimit` выбрасывает undated первыми, `buildChatWindow` (реально используется мостом) оставляет undated и выбрасывает старейшее датированное. Контракт в комментариях противоречит поведению. | `app-export-window.mjs` «undated стоят хвостом и попадают в окно после датированных» |
| B-10 | P2 | `mcp-export/bridge/main.js:743-758`, `:1537`; `main.js:1768-1780` | В репозитории нет ни одного producers `trustedSourceVerifiers`; `sourceClaim` собирается только из attestation и теряет evidence-поля результата. На реальном прогоне `acquisition` не может стать `complete`, поэтому `complete`/`fileVerification` всегда false/unverified. Complete достижим только инъекцией тестового verifier. | `app-export-registry.mjs` trust-блок; `app-export-bridge.mjs` «v2: каждый чат…» |
| B-11 | P3 | `main.js:2033`, `:2036` | Режим `one-tg` требует точного QA-снимка и модуля `./qa-tg-scope.cjs`, которого нет в кандидате; вне снимка возвращается `QA_SCOPE_BLOCKED`, внутри — `QA_SCOPE_PLAN_FAILED`. Успешный one-tg сценарий в этой копии недостижим. | `app-export-plan.mjs` «one-tg: вне QA-снимка…» |
| B-12 | P3 | `mcp-export/bridge/main.js:1445-1448` | Отмена до обработки чата не создаёт group, поэтому `fileOutcomes` пуст: нет записи `not_written`, хотя ошибка `EXPORT_CANCELLED` есть в chats/errors. Машинный аудит не видит отменённый файл. | `app-export-bridge.mjs` «отмена до обработки чата» |
| B-13 | P3 | `mcp-export/bridge/main.js:984` | Текст ошибки чата всегда «Не удалось собрать данные чата»; безопасное (уже отредактированное) сообщение коннектора теряется, диагностика возможна только по коду. | косвенно все error-кейсы; `mcp-bridge.mjs` baseline |
| B-14 | P3 | `mcp-export/adapters/ydx.js:123-129` | `errorCode` для all_history не пропускает `CHAT_NOT_FOUND`/`MULTIPLE_CHATS`, поэтому точная причина выбора чата превращается в `TOOL_ERROR`. | `app-export-adapters.mjs` «несколько кандидатов URL — TOOL_ERROR», «URL-идентичность обязательна» |

## Что не покрыто и почему

- **one-tg успешный прогон** — требует точного QA-снимка `CHATHUB-QA-LIVE-SNAPSHOT-20261209` и отсутствующего `qa-tg-scope.cjs` (B-11); проверен безопасный отказ.
- **Живые коннекторы и сеть** — запрещены условием; адаптеры проверены на синтетических ответах, stdio-клиент — существующими `mcp-bridge.mjs`.
- **TG-адаптер** — в `mcp-export/adapters` его нет: TG приходит prefetched-окном из renderer; это зафиксировано тестом `index` и prefetch-сценариями.
- **Electron UI** — кнопки/панель выгрузки не запускались; IPC-ветки проверены в vm.
- **v2 complete на реальном прогоне** — недостижим без внешнего verifier (B-10); протестирован только доверительный путь с явно переданным verifier.

## Воспроизведение

```bash
cd C:/Users/Lenovo/chat-hub-coordination/candidate-cov-export-20261216
node --test tests/app-export-plan.mjs tests/app-export-adapters.mjs \
  tests/app-export-window.mjs tests/app-export-markdown.mjs \
  tests/app-export-write.mjs tests/app-export-registry.mjs tests/app-export-bridge.mjs
```
