@echo off
REM Abre Canvify en tu navegador usando un pequeño servidor local (solo en tu PC).
REM Cierra esta ventana negra para apagarlo.
cd /d "%~dp0"
set PORT=8080
start "" http://localhost:%PORT%/
where python >nul 2>nul
if %errorlevel%==0 (
  python -m http.server %PORT%
  goto :eof
)
where py >nul 2>nul
if %errorlevel%==0 (
  py -m http.server %PORT%
  goto :eof
)
where npx >nul 2>nul
if %errorlevel%==0 (
  npx --yes serve -l %PORT% .
  goto :eof
)
echo No encontre Python ni Node.js. Instala Python desde https://www.python.org/downloads/ y vuelve a intentarlo.
pause
