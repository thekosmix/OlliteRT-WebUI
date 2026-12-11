@echo off
setlocal
set "DIR=%~dp0"

where py >nul 2>&1
if %ERRORLEVEL%==0 (
  py -3 "%DIR%server.py" %*
  exit /b %ERRORLEVEL%
)

where python >nul 2>&1
if %ERRORLEVEL%==0 (
  python "%DIR%server.py" %*
  exit /b %ERRORLEVEL%
)

echo Error: Python 3.9+ is required to run OlliteRT-WebUI.
exit /b 1
