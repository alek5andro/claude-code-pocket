@echo off
rem Starts the agent and restarts it if the connection drops. Exit code 77 = another agent is already running.
cd /d "%~dp0agent"
:loop
node agent.js
if %ERRORLEVEL%==77 exit /b 0
echo Agent stopped, restarting in 5 s...
timeout /t 5 /nobreak >nul
goto loop
