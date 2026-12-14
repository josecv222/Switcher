@echo off
title Switcher - modo prueba
cd /d "%~dp0"
echo.
echo  Switcher en modo prueba
echo  - Los cambios en ui\ (HTML/CSS/JS) se recargan solos en la ventana.
echo  - Los cambios en src-tauri\ (Rust) recompilan y reabren la app solos.
echo  - Cierra esta ventana negra para terminar.
echo.
if not exist node_modules call npm install
call npm run dev
