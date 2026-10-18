@echo off
setlocal enabledelayedexpansion
set "PORT=8790"
set "DIR=%~dp0"

rem ---- locate node ----
set "NODE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE%" set "NODE=%LOCALAPPDATA%\Programs\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"

rem ---- start server if not already listening ----
powershell -NoProfile -Command "try{(Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 'http://127.0.0.1:%PORT%/health')|Out-Null;exit 0}catch{exit 1}" >nul 2>&1
if errorlevel 1 (
  start "" /b "%NODE%" "%DIR%server.mjs" >nul 2>&1
  timeout /t 1 /nobreak >nul
)

rem ---- open widget window (Chrome first, Edge fallback) ----
set "BROWSER=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not exist "%BROWSER%" set "BROWSER=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if not exist "%BROWSER%" set "BROWSER=C:\Program Files\Microsoft\Edge\Application\msedge.exe"

if not exist "%BROWSER%" (
  echo [ERROR] Chrome / Edge not found.
  pause
  exit /b 1
)

start "" "%BROWSER%" --app=http://127.0.0.1:%PORT%/ --window-size=640,300
endlocal
