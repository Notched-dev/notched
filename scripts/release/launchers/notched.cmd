@echo off
rem Notched command for Windows. The installer puts this folder on the user PATH and the command runs the CLI
rem bundle that ships beside it, so `notched` works from any project folder without the repository.
rem Node is not bundled: without it, say so instead of leaving the user with "'node' is not recognized".
setlocal
where node >nul 2>nul || (echo Notched needs Node.js 22 or newer, and no "node" was found on PATH. 1>&2 & echo Install Node.js from https://nodejs.org, open a new terminal, and run "notched doctor" again. 1>&2 & exit /b 9009)
node "%~dp0..\apps\cli\dist\notched.mjs" %*
exit /b %ERRORLEVEL%
