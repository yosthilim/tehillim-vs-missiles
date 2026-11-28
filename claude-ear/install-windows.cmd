@echo off
rem install-windows.cmd - runs the ear in the background at logon and checks every 5 minutes that it is alive.
rem Run this file once from the ear folder (double-click, or from a terminal). No administrator rights needed.
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js was not found. Install it from https://nodejs.org and run this file again. & pause & exit /b 1)
if not exist config.json (echo config.json is missing. Copy config.example.json to config.json and fill it in first. & pause & exit /b 1)
for /f "delims=" %%i in ('where node') do if not defined NODE set "NODE=%%i"

rem A tiny launcher that starts node without a console window.
> ear-hidden.vbs echo Set sh = CreateObject("WScript.Shell")
>> ear-hidden.vbs echo sh.CurrentDirectory = "%~dp0"
>> ear-hidden.vbs echo sh.Run """%NODE%"" ""%~dp0ear.js""", 0, False

rem Every 5 minutes: if the ear already runs, the new copy sees the lock file and exits at once.
schtasks /create /tn "ClaudeEar" /tr "wscript.exe \"%~dp0ear-hidden.vbs\"" /sc minute /mo 5 /f
if errorlevel 1 (echo Could not create the scheduled task. & pause & exit /b 1)
schtasks /run /tn "ClaudeEar"
echo.
echo Done. The ear is running. Check it with:  node ear.js status
echo To stop it for good:  schtasks /delete /tn "ClaudeEar" /f   and then end node.exe in Task Manager.
pause
