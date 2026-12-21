@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PORT=%BRIDGE_PORT%"
if "%PORT%"=="" set "PORT=4317"
title Antigravity Browser Bridge (127.0.0.1:%PORT%)

where node >nul 2>&1
if errorlevel 1 (
    echo [错误] 未检测到 Node.js，请先安装 Node.js 并加入环境变量 PATH。
    pause
    exit /b 1
)

node -e "import('node:net').then(m=>{const s=m.connect(Number(process.env.PORT)||4317,'127.0.0.1');s.setTimeout(300);s.on('connect',()=>{s.destroy();process.exit(0)});s.on('error',()=>process.exit(1));s.on('timeout',()=>{s.destroy();process.exit(1)})})"
if %errorlevel%==0 (
    echo [提示] Bridge 服务已在运行中：http://127.0.0.1:%PORT%
    echo 如需查看状态或安装脚本，请在浏览器打开上述地址。
    echo.
    pause
    exit /b 0
)

echo 正在启动 Antigravity 通用浏览器桥接服务...
echo 状态页地址：http://127.0.0.1:%PORT%
echo （保留此窗口运行；直接关闭窗口或按 Ctrl+C 即可停止服务）
echo.
node "%~dp0bridge.mjs" serve --port %PORT%
echo.
echo [已停止] Bridge 服务已退出（退出码：%errorlevel%）。
pause
