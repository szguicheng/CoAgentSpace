@echo off
setlocal DisableDelayedExpansion
set "COAGENT_ROOT=%~dp0.."
set "COAGENT_PY=%COAGENT_ROOT%\.venv\Scripts\python.exe"

if not exist "%COAGENT_PY%" (
    python -m venv "%COAGENT_ROOT%\.venv" || exit /b 1
    "%COAGENT_PY%" -m pip install -r "%COAGENT_ROOT%\requirements.txt" || exit /b 1
)

"%COAGENT_PY%" "%COAGENT_ROOT%\coagent.py" %*
exit /b %ERRORLEVEL%
