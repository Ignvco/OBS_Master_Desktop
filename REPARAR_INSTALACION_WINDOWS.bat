@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call npm run check:runtime || exit /b 1
title OBS MASTER - Reparacion de dependencias y verificacion

echo ================================================
echo   SI TE DIJERA QUE - OBS MASTER V3.0.2
echo   Reinstalacion desde package-lock en Windows
echo ================================================
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo ERROR: No se encontro Node.js. Instala Node.js 24.22.3 con npm 11.19.1.
  goto :fail
)
where npm >nul 2>nul
if errorlevel 1 (
  echo ERROR: No se encontro npm.
  goto :fail
)
if not exist "package.json" (
  echo ERROR: Ejecuta este archivo en la carpeta del proyecto, junto a package.json.
  goto :fail
)

echo [1/4] Reinstalando desde el lock verificado...
call npm ci --include=optional
if errorlevel 1 goto :fail

echo [2/4] Verificando TypeScript...
call npm run lint
if errorlevel 1 goto :fail

echo [3/4] Ejecutando las pruebas...
call npm run test:core
if errorlevel 1 goto :fail

echo [4/4] Compilando la aplicacion...
call npm run build
if errorlevel 1 goto :fail

echo.
echo ================================================
echo  VALIDACION TERMINADA CORRECTAMENTE

echo  Ya puedes ejecutar INICIAR_WINDOWS.bat

echo ================================================
pause
exit /b 0

:fail
echo.
echo La reparacion no termino. No inicies una transmision publica todavia.
pause
exit /b 1
