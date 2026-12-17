@echo off
setlocal EnableExtensions
cd /d "%~dp0"
call npm run check:runtime || exit /b 1
echo.
echo  ==============================================
echo    SI TE DIJERA QUE?  OBS MASTER  DESKTOP
 echo   Construccion de instalador Windows x64
 echo  ==============================================
 echo.
where node >nul 2>&1 || (echo ERROR: Instala Node.js LTS.& goto :fail)
where npm >nul 2>&1 || (echo ERROR: npm no encontrado.& goto :fail)
call npm ci --include=optional || goto :fail
echo [1/6] TypeScript...
call npm run lint || goto :fail
echo [2/6] Pruebas...
call npm run test:core || goto :fail
echo [3/6] Generando frontend Vite...
call npm run build || goto :fail
echo [4/6] Compilando servidor standalone...
call node_modules\.bin\tsc.cmd -p tsconfig.desktop.json || goto :fail
echo [5/6] Copiando build a Electron...
if exist desktop-app\dist rmdir /s /q desktop-app\dist
xcopy /e /i /q dist desktop-app\dist >nul || goto :fail
echo [6/6] Empaquetando Electron Windows x64 (@electron/packager)...
cd /d "%~dp0desktop-app"
call npm ci --include=optional || goto :fail
call npm run dist:win || goto :fail
 echo.
 echo OK: paquete portable Windows x64 generado en desktop-app\release\STDQ OBS MASTER-win32-x64\
 echo NOTA: la generacion de instalador NSIS se desacopla a makensis (sin dependencias npm vulnerables).
 explorer "%~dp0desktop-app\release"
 pause
exit /b 0
:fail
echo.
echo ERROR al construir. No se ha generado un instalador validado.
pause
exit /b 1
