@echo off
title StreamShelf Desktop v2.0 - Quick Launch
if not exist "node_modules" ( call npm install )
call npm start
