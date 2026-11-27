@chcp 936 >nul
@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title CoveStudy 一键启动

rem ==========================================================================
rem  CoveStudy · Windows 一键启动脚本（独立桌面窗口版）
rem  作用：检查 Python -> 创建虚拟环境 -> 安装依赖 -> 静默拉起桌面窗口
rem
rem  【编码说明（重要）】
rem  本文件保存为 GBK / CP936 + CRLF 换行。原因：cmd.exe 解析 .bat 时按系统
rem  ANSI 代码页读取文件内容，若用 UTF-8 保存中文，多字节字符会被误当成命令，
rem  出现“'建虚拟环境' 不是内部或外部命令”这类诡异错误（已实测）。
rem  因此脚本本体用 GBK；Python 侧仍强制 UTF-8（PYTHONUTF8 / PYTHONIOENCODING）。
rem
rem  【启动方式】
rem  双击：静默启动，弹出独立桌面窗口，本窗口约 2 秒后自动关闭。
rem  调试：在终端执行  start_app.bat --console  可保留日志窗口。
rem ==========================================================================

rem 强制 Python 使用 UTF-8 读写源码/文件/标准流，避免中文路径与 JSON 乱码
set "PYTHONUTF8=1"
set "PYTHONIOENCODING=utf-8"
set "PIP_DISABLE_PIP_VERSION_CHECK=1"
set "VENV_PY=%~dp0.venv\Scripts\python.exe"
set "VENV_PYW=%~dp0.venv\Scripts\pythonw.exe"
if not exist "%VENV_PYW%" set "VENV_PYW=%VENV_PY%"

echo ============================================================
echo    CoveStudy 个人沉浸学习伴侣
echo    独立桌面窗口版 · 无地址栏 / 无标签页 / 关窗即退出
echo ============================================================
echo.

echo [检查 1/4] Python 运行环境
where python >nul 2>nul
if errorlevel 1 goto :no_python
python -c "import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
if errorlevel 1 goto :old_python
for /f "delims=" %%v in ('python --version 2^>^&1') do echo         已检测到 %%v
echo.

echo [检查 2/4] 项目文件与虚拟环境
if not exist "requirements.txt" goto :no_requirements
if not exist "backend\main.py" goto :no_app
if not exist "desktop_launcher.py" goto :no_launcher
if exist "%VENV_PY%" goto :venv_ready

echo         首次运行：正在创建独立虚拟环境 .venv
python -m venv ".venv"
if errorlevel 1 goto :venv_failed
echo         虚拟环境创建完成，后续依赖都会装在这里，不污染系统 Python。

:venv_ready
echo         运行环境：.venv
echo.

echo [检查 3/4] Python 依赖包
"%VENV_PY%" -c "import fastapi, uvicorn, pydantic, openai, python_multipart" >nul 2>nul
if not errorlevel 1 goto :deps_ready

echo         缺少依赖，正在安装（首次约 2~5 分钟，请不要关闭窗口）
echo         提示：pywebview 仅用于原生窗口；若安装失败会自动改用 Edge 应用窗口。
"%VENV_PY%" -m pip install --upgrade pip --disable-pip-version-check -q
"%VENV_PY%" -m pip install -r requirements.txt --disable-pip-version-check
if errorlevel 1 goto :pip_retry
goto :deps_ready

:pip_retry
echo.
echo         官方源安装失败，正在改用清华镜像重试
"%VENV_PY%" -m pip install -r requirements.txt --disable-pip-version-check -i https://pypi.tuna.tsinghua.edu.cn/simple
if errorlevel 1 goto :pip_check_core

:deps_ready
echo         依赖检查通过。
echo.

echo [检查 4/4] 启动独立桌面窗口
if /i "%~1"=="--console" goto :run_console

echo         正在后台启动，约 5~10 秒后弹出独立窗口...
echo         如长时间没有窗口，请运行  start_app.bat --console  查看日志。
echo ============================================================
echo.
start "" "%VENV_PYW%" "desktop_launcher.py"
if errorlevel 1 goto :launch_failed
rem 给用户 2 秒确认提示，随后本窗口自动退出，不长期占用黑框
timeout /t 2 >nul
exit /b 0


:run_console
echo         调试模式：保留本窗口并输出启动日志。
echo         关闭独立窗口后，本窗口会自动结束。
echo ============================================================
echo.
"%VENV_PY%" "desktop_launcher.py" --console
set "EXIT_CODE=%ERRORLEVEL%"
echo.
if not "%EXIT_CODE%"=="0" (
    echo [提示] 启动器已退出，返回码：%EXIT_CODE%
    echo        请把上方日志完整复制给主脑排查。
) else (
    echo [提示] 桌面窗口已关闭，后台服务已清理。
)
echo.
pause
exit /b %EXIT_CODE%


rem ==========================================================================
rem  以下为异常提示区（不会顺序执行到，均由 goto 跳转进入）
rem ==========================================================================

:no_python
echo.
echo [错误] 没有检测到 Python。
echo        请打开 https://www.python.org/downloads/ 下载 Python 3.10 或更高版本。
echo        安装时务必勾选 "Add python.exe to PATH"，装完后重新双击本脚本。
echo.
pause
exit /b 1

:old_python
echo.
echo [错误] 检测到的 Python 版本过低，本软件要求 3.10 及以上。
python --version
echo        请升级 Python 后重试（推荐 3.11 / 3.12 / 3.13）。
echo.
pause
exit /b 1

:no_requirements
echo.
echo [错误] 找不到 requirements.txt，项目文件可能不完整。
echo        请确认本脚本与 requirements.txt 位于同一个文件夹。
echo.
pause
exit /b 1

:no_app
echo.
echo [错误] 找不到 backend\main.py，后端服务入口缺失。
echo        请确认项目文件完整，或让主脑重新下发该文件。
echo.
pause
exit /b 1

:no_launcher
echo.
echo [错误] 找不到 desktop_launcher.py，无法创建独立桌面窗口。
echo        请确认项目文件完整，或让主脑重新下发该文件。
echo.
pause
exit /b 1

:venv_failed
echo.
echo [错误] 虚拟环境创建失败。
echo        常见原因：Python 安装不完整、磁盘权限不足、或杀毒软件拦截。
echo        可尝试手动执行：python -m venv .venv
echo.
pause
exit /b 1

:pip_check_core
"%VENV_PY%" -c "import fastapi, uvicorn, pydantic, openai, python_multipart" >nul 2>nul
if not errorlevel 1 goto :pip_core_ok
echo.
echo         正在补装核心依赖（暂时跳过可选的 pywebview）...
"%VENV_PY%" -m pip install "fastapi>=0.115,<1.0.0" "uvicorn>=0.30,<1.0.0" "python-multipart>=0.0.13,<1.0.0" "pydantic>=2.9,<3.0.0" "openai>=1.50,<4.0.0" --disable-pip-version-check
if errorlevel 1 goto :pip_failed

:pip_core_ok
echo.
echo [提示] 核心依赖已装好，pywebview 可能未安装。
echo        不影响使用：启动器会自动改用 Edge 应用窗口，视觉效果一样干净。
goto :deps_ready

:pip_failed
echo.
echo [错误] 依赖安装失败，应用无法启动。
echo        请依次检查：
echo          1. 网络是否正常（公司网络可能需要配置代理）
echo          2. 是否被公司防火墙拦截了 pypi.org
echo          3. 手动执行下面的命令查看详细报错：
echo             .venv\Scripts\python.exe -m pip install -r requirements.txt
echo.
pause
exit /b 1

:launch_failed
echo.
echo [错误] 无法拉起独立桌面窗口。
echo        请确认 .venv\Scripts\pythonw.exe 存在，或运行下面的命令查看日志：
echo             start_app.bat --console
echo.
pause
exit /b 1
