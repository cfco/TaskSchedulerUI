@echo off
chcp 65001 >nul
cd /d "%~dp0"
set OPEN_BROWSER=1
echo 正在启动 任务管家 ...
node server.js
echo.
echo 服务已停止。
pause
