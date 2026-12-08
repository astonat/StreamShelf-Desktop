@echo off
title StreamShelf - Pack Clean Source ZIP for Updates
set OUTZIP=StreamShelf-Source-Update.zip
if exist "%OUTZIP%" del /f /q "%OUTZIP%"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$items = @('package.json','main.js','preload.js','BUILD-EXE.bat','RUN-APP.bat','PACK-FOR-UPDATE.bat','README.md','src') | Where-Object { Test-Path $_ }; " ^
  "Compress-Archive -Path $items -DestinationPath '%OUTZIP%' -Force"
if %errorlevel% neq 0 ( echo [ERROR] Failed & pause & exit /b 1 )
echo [SUCCESS] Created %OUTZIP%
explorer /select,"%cd%\%OUTZIP%"
pause
