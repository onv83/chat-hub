# mcp-connectors — исходники коннекторов для Linux

Кнопка **«Установить/Обновить»** в настройках выгрузки на Windows берёт готовый
пакет из `%USERPROFILE%\mcp\<service>`. На Linux готовых `.exe` нет, поэтому
ChatHub ставит коннектор из этого каталога:

```
mcp-connectors/
  astra-mattermost-dc-mcp/     ← исходники Mattermost MCP (pyproject.toml)
  max-mcp-b22-runtime/         ← исходники MAX MCP + max-mcp.config.json
  yandex-telemost-favorites-mcp/ ← исходники коннектора избранного Телемоста
```

Порядок установки (делает приложение, руками ничего запускать не нужно):

1. `python3 -m venv <пакет>/.venv`
2. `<пакет>/.venv/bin/python -m pip install -e .`
3. проверка `whoami` коннектором (probe) и запись в
   `~/.config/ChatHub/mcp/connectors.json` пути
   `<repo>/mcp-connectors/<service>/.venv/bin/<console_script>`

Если каталога пакета или `pyproject.toml` нет, установка возвращает
`CONNECTOR_PACKAGE_MISSING` и подсказку в интерфейсе.

## Токены

Токены в этом каталоге и в реестре коннекторов не хранятся. Кнопка **«Ввести
токен»** проверяет значение коннектором и складывает его в `secrets.json`
профиля ChatHub (Windows — DPAPI через Electron safeStorage, Linux — файл с
правами 0600). Во время запуска токен подставляется в env процесса:
`MMCHAT_TOKEN` для Mattermost и `YANDEX_TELEMOST_OAUTH_TOKEN` для Телемоста.

## Почему каталог почти пустой

Пакеты коннекторов — отдельные проекты и в репозиторий ChatHub не входят.
Каталог создан как точка установки: положите сюда распакованные исходники
(`git clone`/архив) — приложение само соберёт venv. `.venv/` в git не попадает.
