@echo off
setlocal
chcp 65001 >nul
set "HERE=%~dp0"
set "AHK="

rem Ищем AutoHotkey в папке bin\ahk (сначала 64-бит, затем 32-бит)
if exist "%HERE%bin\ahk\AutoHotkey64.exe" (
    set "AHK=%HERE%bin\ahk\AutoHotkey64.exe"
) else if exist "%HERE%bin\ahk\AutoHotkey32.exe" (
    set "AHK=%HERE%bin\ahk\AutoHotkey32.exe"
)

if not defined AHK (
    echo Ошибка: AutoHotkey не найден в папке "%HERE%bin\ahk\"
    pause
    exit /b 1
)

rem Запуск скрипта без прав администратора с передачей всех параметров
start "" "%AHK%" "%HERE%ChatHands.ahk" %*
exit /b 0
