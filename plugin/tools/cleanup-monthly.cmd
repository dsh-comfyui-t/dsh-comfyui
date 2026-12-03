@echo off
rem dsh-comfy-cards-next monthly cleanup. Called by Task Scheduler, or double-click.
rem The sidecar also runs its own --auto check at startup; the two are independent,
rem so either one failing still leaves the other able to clean.
rem
rem Pure ASCII on purpose: .cmd is decoded with the console codepage, and a UTF-8
rem file with Chinese comments turns into mojibake under CP936/CP437.
rem
rem Paths derive from this script's own location (%~dp0), so the file keeps working
rem no matter where the plugin is installed or what the package directory is named.
rem Python comes from %DSH_PYTHON% when set, otherwise PATH.
setlocal

set "HERE=%~dp0"

if not exist "%HERE%cleanup.py" (
  echo [cleanup] cleanup.py not found next to this script: %HERE%
  exit /b 1
)

set "PY=%DSH_PYTHON%"
if not defined PY set "PY=python"

"%PY%" "%HERE%cleanup.py" --apply
exit /b %ERRORLEVEL%
