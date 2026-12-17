@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call npm run check:runtime || exit /b 1
echo ============================================
echo  SI TE DIJERA QUE - OBS MASTER V3.0.2
echo ============================================
where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: Instala Node.js 24.22.3 con npm 11.19.1 y vuelve a ejecutar.
  pause
  exit /b 1
)

echo Instalando las dependencias del proyecto...
call npm ci --include=optional || goto :fail
echo Instalacion completada. Ejecuta INICIAR_WINDOWS.bat.
pause
exit /b 0

:fail
echo La instalacion no pudo completarse. Revisa los mensajes anteriores.
pause
exit /b 1
