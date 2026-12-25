@echo off
setlocal
cd /d "%~dp0" || exit /b 1
python -X utf8 -u ios\scripts\build-local-ipa.py release %*
if errorlevel 1 (
    if /i not "%~1"=="--no-open" pause
    exit /b 1
)
