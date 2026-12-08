@echo off
title StreamShelf v2.0 - Build Windows .exe Installer
echo ========================================================
echo   StreamShelf Desktop v2.0 - Full-Fledged Studio Build
echo ========================================================
echo.

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [ERROR] Node.js is not installed!
    pause
    exit /b 1
)

echo [0/3] Closing any running StreamShelf or Electron instance...
taskkill /f /im StreamShelf.exe /t >nul 2>nul
taskkill /f /im electron.exe /t >nul 2>nul

if not exist "node_modules" (
    echo [1/3] Installing Electron and Electron-Builder dependencies...
    call npm install
    if %errorlevel% neq 0 ( pause & exit /b 1 )
) else (
    echo [1/3] node_modules already present - skipping npm install.
)

echo.
echo [2/3] Packaging StreamShelf Windows Installer (.exe)...
call npm run build
if %errorlevel% neq 0 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
)

echo.
echo [3/3] Done! Opening dist folder...
if exist "dist" explorer "dist"
pause
