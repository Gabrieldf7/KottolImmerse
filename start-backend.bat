@echo off
setlocal
title KotoImmerse Backend

set "BACKEND_DIR=%~dp0backend"
set "PYTHON_EXE=%BACKEND_DIR%\.venv\Scripts\python.exe"

if not exist "%PYTHON_EXE%" (
  echo [KotoImmerse] Virtual environment not found at:
  echo   %PYTHON_EXE%
  echo.
  pause
  exit /b 1
)

echo [KotoImmerse] Checking for an existing backend on port 8000...
powershell -NoProfile -Command "$conns = Get-NetTCPConnection -LocalPort 8000 -State Listen -ErrorAction SilentlyContinue; if ($conns) { $pids = $conns | Select-Object -ExpandProperty OwningProcess -Unique; $stopped = $false; foreach ($p in $pids) { $proc = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($proc -and $proc.ProcessName -match 'python|uvicorn') { Write-Host ('[KotoImmerse] Stopping previous backend (PID ' + $p + ')...'); Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; $stopped = $true } }; if ($stopped) { Start-Sleep -Milliseconds 600 } }"

cd /d "%BACKEND_DIR%"
echo [KotoImmerse] Starting backend on http://127.0.0.1:8000 ...
echo [KotoImmerse] Close this window or press Ctrl+C to stop.
echo.
"%PYTHON_EXE%" -m uvicorn app.main:app --host 127.0.0.1 --port 8000

if errorlevel 1 (
  echo.
  echo [KotoImmerse] Backend exited with error code %errorlevel%.
  pause
)
