@echo off
rem ChatHands: запуск без установки. Ищет AutoHotkey v2 рядом с собой и среди
rem установленных программ. Все ключи передаются в ChatHands.ahk (/check, /data:..., /debug).
setlocal
chcp 65001 >nul
set "HERE=%~dp0"
set "AHK="

rem 1. Переносной AutoHotkey: файл AutoHotkey64.exe (или AutoHotkey32.exe) в этой папке или в папке bin.
for %%F in ("%HERE%AutoHotkey64.exe" "%HERE%bin\AutoHotkey64.exe" "%HERE%AutoHotkey32.exe" "%HERE%bin\AutoHotkey32.exe") do if not defined AHK if exist "%%~F" set "AHK=%%~F"

rem 2. Установленный AutoHotkey v2: для всех пользователей или только для текущего.
for %%F in ("%ProgramFiles%\AutoHotkey\v2\AutoHotkey64.exe" "%LOCALAPPDATA%\Programs\AutoHotkey\v2\AutoHotkey64.exe" "%ProgramFiles%\AutoHotkey\v2\AutoHotkey32.exe" "%LOCALAPPDATA%\Programs\AutoHotkey\v2\AutoHotkey32.exe") do if not defined AHK if exist "%%~F" set "AHK=%%~F"

if not defined AHK goto missing
start "" "%AHK%" "%HERE%ChatHands.ahk" %*
exit /b 0

:missing
echo.
echo   ChatHands: не найден AutoHotkey v2.
echo.
echo   Сделайте одно из двух:
echo     1. Установите AutoHotkey v2 с https://www.autohotkey.com/
echo        (в установщике можно выбрать «только для меня» —
echo        права администратора тогда не нужны).
echo     2. Либо скачайте там же архив AutoHotkey v2 (zip) и положите
echo        AutoHotkey64.exe в эту папку:
echo        %HERE%
echo.
pause
exit /b 1
