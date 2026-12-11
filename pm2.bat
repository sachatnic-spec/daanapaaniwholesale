
@echo off
setlocal

title DaanaPaani Server Startup

REM Project directory
cd /d "C:\Users\Sachin\htmlcsss\daanapaaniwholesale"

REM PM2 configuration
set "PM2_HOME=C:\Users\Sachin\.pm2"

REM Database configuration
set "PGHOST=localhost"
set "PGPORT=5433"
set "PGDATABASE=wholesale_shop_db"
set "PGUSER=postgres"
set "PGPASSWORD=postgres"

REM Application port
set "PORT=3000"

echo Starting DaanaPaani...

REM Start Node application
pm2 describe daanapaani >nul 2>&1
if errorlevel 1 (
    pm2 start server/server.js --name daanapaani
) else (
    pm2 restart daanapaani --update-env
)

REM Wait for application startup
timeout /t 5 /nobreak >nul

REM Start Cloudflare Quick Tunnel
where cloudflared >nul 2>&1
if errorlevel 1 (
    echo ERROR: cloudflared not found in PATH.
    exit /b 1
)

pm2 describe daanapaani-tunnel >nul 2>&1
if errorlevel 1 (
    pm2 start cloudflared --name daanapaani-tunnel --interpreter none -- tunnel --url http://localhost:3000
) else (
    pm2 restart daanapaani-tunnel
)

REM Save processes
pm2 save

echo.
echo DaanaPaani startup commands completed.
pm2 status

endlocal