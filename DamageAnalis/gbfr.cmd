@echo off
REM Launcher: run "gbfr" from this folder for the menu, or pass any command.
REM   gbfr
REM   gbfr build Eugen --role dps
node "%~dp0gbfr.mjs" %*
exit /b %ERRORLEVEL%
