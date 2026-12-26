@echo off
setlocal
cd /d "C:\Users\Lenovo\mcp\astra-mattermost-dc-mcp"
set "MMCHAT_BASE_URL=https://im.astralinux.ru"
set "MMCHAT_READ_ONLY=true"
echo ============================================================
echo  Mattermost login: вставь MMAUTHTOKEN в скрытый запрос ниже
echo  (DevTools - Application - Cookies - im.astralinux.ru)
echo ============================================================
".venv\Scripts\astra-mattermost-mcp.exe" login --from-browser
echo.
echo --- status ---
".venv\Scripts\astra-mattermost-mcp.exe" status
pause
endlocal
