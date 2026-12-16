@echo off
setlocal
"%SystemRoot%\System32\chcp.com" 65001 >nul || exit /b 1
cd /d "%~dp0"
call npm run booking:live
exit /b %errorlevel%
