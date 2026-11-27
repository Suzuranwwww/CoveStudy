"""AI Study Core —— 独立桌面窗口启动器（方案 B：FastAPI + React）

它解决的问题：
    以前双击 start_app.bat 会留下一个黑框命令行，还会在浏览器里开一个带地址栏和
    标签页的网页。现在改成：双击 -> 自动起后台服务 -> 弹出一个干净的独立桌面窗口
    -> 关窗 -> 后台服务自动退出，不留僵尸进程。

启动链路：
    1. 读取品牌唯一真源 config/app_brand.json（缺失或损坏时兜底 AI Study Core）；
    2. 校验前端生产产物 frontend/dist/index.html 是否已构建；
    3. 选端口：优先 8501，被占用就动态分配一个空闲端口；
    4. 用 CREATE_NO_WINDOW 静默启动 `python -m uvicorn backend.main:app`；
    5. 以 0.2 秒间隔轮询 /api/health，直到 status=ok 且 db_ready=true；
    6. 优先 pywebview（WebView2）原生窗口并放行文件下载；失败则降级为
       Edge/Chrome 的 `--app` 独立应用窗口（无地址栏、无标签页）；
    7. 窗口关闭后，用 taskkill /T /F（Windows）或 killpg（POSIX）清理整棵进程树。

调试：
    python desktop_launcher.py --console
    python desktop_launcher.py --smoke-test   # 只验证服务与清理，不开窗口
"""

from __future__ import annotations

import argparse
import atexit
import base64
import ctypes
from ctypes import wintypes
from dataclasses import dataclass
import io
import json
import logging
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Callable, Sequence
from urllib.parse import urlparse


# --------------------------------------------------------------------------------------
# 一、常量与路径（全部基于 __file__ 相对解析，零硬编码盘符 —— 红线 N-01）
# --------------------------------------------------------------------------------------

APP_DIR = Path(__file__).resolve().parent
BACKEND_ENTRY = APP_DIR / "backend" / "main.py"
DIST_INDEX = APP_DIR / "frontend" / "dist" / "index.html"
BRAND_FILE = APP_DIR / "config" / "app_brand.json"
DATA_DIR = APP_DIR / "data"

# 品牌默认兜底值（红线 N-04：正式名称只在 app_brand.json 维护，这里仅作缺失兜底）
DEFAULT_DISPLAY_NAME = "AI Study Core"
DEFAULT_WINDOW_TITLE = "AI Study Core · 个人沉浸学习伴侣"

PREFERRED_PORT = 8501
WINDOW_WIDTH = 1440
WINDOW_HEIGHT = 920
MIN_WIDTH = 1080
MIN_HEIGHT = 720

# 方案 B 后端探活接口（返回 {"status": "ok", "version": ..., "db_ready": true}）
HEALTH_PATH = "/api/health"
STARTUP_TIMEOUT = 75.0
POLL_INTERVAL = 0.2

IS_WINDOWS = os.name == "nt"
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

LOG_PATH = DATA_DIR / "launcher.log"
BACKEND_LOG_PATH = DATA_DIR / "backend.log"

logger = logging.getLogger("ai_study.launcher")
_ACTIVE_PROC: subprocess.Popen | None = None


class LauncherError(RuntimeError):
    """启动器可预期的失败（用于给用户展示友好提示，而不是抛堆栈）。"""


# --------------------------------------------------------------------------------------
# 二、品牌真源（红线 N-04）
# --------------------------------------------------------------------------------------

def load_brand() -> dict[str, str]:
    """读取品牌唯一真源，返回 display_name / window_title。

    `app_brand.json` 缺失、损坏或字段为空时逐字段兜底为 `AI Study Core`，
    绝不让品牌配置问题阻断软件启动。
    """
    brand = {"display_name": DEFAULT_DISPLAY_NAME, "window_title": DEFAULT_WINDOW_TITLE}
    try:
        raw = json.loads(BRAND_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return brand
    if not isinstance(raw, dict):
        return brand
    for key in ("display_name", "window_title"):
        value = raw.get(key)
        text = str(value).strip() if value is not None else ""
        if text:
            brand[key] = text
    return brand


BRAND = load_brand()
APP_NAME = BRAND["display_name"]
WINDOW_TITLE = BRAND["window_title"]


# --------------------------------------------------------------------------------------
# 三、日志与错误提示
# --------------------------------------------------------------------------------------

def _runtime_dir() -> Path:
    """当前数据目录：优先环境变量（冒烟测试用它指向临时目录，实现完全隔离）。"""
    raw = os.environ.get("AI_STUDY_DATA_DIR", "").strip()
    if raw:
        return Path(raw).expanduser()
    return DATA_DIR


def _prepare_log_path() -> Path:
    """优先写在项目 data 目录；不可写时退回系统临时目录。"""
    try:
        log_dir = _runtime_dir()
        log_dir.mkdir(parents=True, exist_ok=True)
        return log_dir / "launcher.log"
    except OSError:
        return Path(tempfile.gettempdir()) / "ai_study_launcher.log"


def _setup_logging(console: bool) -> None:
    global LOG_PATH, BACKEND_LOG_PATH
    LOG_PATH = _prepare_log_path()
    BACKEND_LOG_PATH = LOG_PATH.parent / "backend.log"

    # 简单轮转：超过 1.5MB 就把旧日志改名，避免无限增长
    try:
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > 1_500_000:
            old = LOG_PATH.with_suffix(".log.old")
            if old.exists():
                old.unlink()
            LOG_PATH.rename(old)
    except OSError:
        pass

    logger.handlers.clear()
    logger.setLevel(logging.INFO)
    logger.propagate = False
    formatter = logging.Formatter("[%(asctime)s] %(levelname)s %(message)s")

    try:
        file_handler = logging.FileHandler(LOG_PATH, encoding="utf-8")
    except OSError:
        file_handler = logging.StreamHandler()
    file_handler.setFormatter(formatter)
    logger.addHandler(file_handler)

    if console:
        console_handler = logging.StreamHandler()
        console_handler.setFormatter(formatter)
        logger.addHandler(console_handler)


def _tail_file(path: Path, lines: int = 35, max_chars: int = 4500) -> str:
    try:
        if not path.exists():
            return ""
        content = path.read_text(encoding="utf-8", errors="replace")
        return "\n".join(content.splitlines()[-lines:])[-max_chars:]
    except OSError:
        return ""


def _show_error(title: str, message: str, console: bool) -> None:
    """静默模式（pythonw）没有控制台，用 Windows 消息框把错误送到用户眼前。"""
    logger.error("%s：%s", title, message)
    if console:
        print(f"\n[{title}]\n{message}\n", file=sys.stderr)
        return
    if IS_WINDOWS:
        try:
            ctypes.windll.user32.MessageBoxW(0, message, title, 0x10)
        except Exception:
            pass


# --------------------------------------------------------------------------------------
# 四、端口与健康检查
# --------------------------------------------------------------------------------------

def _is_port_free(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind(("127.0.0.1", int(port)))
            return True
        except OSError:
            return False


def _choose_port(preferred: int = PREFERRED_PORT) -> int:
    """优先使用 8501；被占用时向系统申请一个空闲端口。"""
    if _is_port_free(preferred):
        return int(preferred)
    logger.warning("端口 %s 已被占用，改为动态分配空闲端口。", preferred)
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _health_ok(port: int) -> bool:
    """探活：HTTP 200 + JSON 中 status == "ok" 且 db_ready is True 才算真正就绪。"""
    # 明确禁用代理，避免公司代理把 127.0.0.1 的探活请求劫持走
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    url = f"http://127.0.0.1:{port}{HEALTH_PATH}"
    try:
        with opener.open(url, timeout=2.0) as response:
            if int(getattr(response, "status", 200)) != 200:
                return False
            payload = json.loads(response.read().decode("utf-8", errors="ignore") or "{}")
    except (urllib.error.URLError, urllib.error.HTTPError, TimeoutError, OSError, ValueError):
        return False
    if not isinstance(payload, dict):
        return False
    return payload.get("status") == "ok" and payload.get("db_ready") is True


def _wait_for_health(port: int, proc: subprocess.Popen, timeout: float = STARTUP_TIMEOUT) -> None:
    """0.2 秒轮询探活，实现亚秒级启动感知；进程提前退出时立刻报错并附日志尾巴。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            tail = _tail_file(BACKEND_LOG_PATH) or _tail_file(LOG_PATH)
            raise LauncherError(
                f"后台服务提前退出（退出码 {proc.returncode}）。\n\n"
                f"最近的日志：\n{tail or '（日志为空）'}\n\n"
                f"完整日志：{BACKEND_LOG_PATH}"
            )
        if _health_ok(port):
            return
        time.sleep(POLL_INTERVAL)

    tail = _tail_file(BACKEND_LOG_PATH) or _tail_file(LOG_PATH)
    raise LauncherError(
        f"等待后台服务启动超时（{timeout:.0f} 秒）。\n\n"
        f"最近的日志：\n{tail or '（日志为空）'}\n\n"
        f"可能是端口被防火墙拦截，或后端启动报错。"
    )


# --------------------------------------------------------------------------------------
# 五、启动 / 清理 FastAPI（Uvicorn）子进程
# --------------------------------------------------------------------------------------

def _backend_command(port: int) -> list[str]:
    """方案 B 标准启动命令：在 APP_DIR 下以模块方式拉起 backend.main:app。"""
    return [
        sys.executable,
        "-m",
        "uvicorn",
        "backend.main:app",
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--log-level",
        "warning",
    ]


def _ensure_frontend_built() -> None:
    """启动前确认前端生产产物存在，缺失时给出通俗中文指引而不是白屏。"""
    if DIST_INDEX.is_file():
        return
    raise LauncherError(
        "还没有找到前端界面文件，暂时无法打开桌面窗口。\n\n"
        "请先在 app/frontend 目录执行下面两条命令完成前端构建：\n"
        "  npm install\n"
        "  npm run build\n\n"
        f"构建完成后应生成：{DIST_INDEX}"
    )


def _start_backend(port: int, console: bool) -> tuple[subprocess.Popen, object | None]:
    """静默启动 Uvicorn。返回 (进程对象, 需要关闭的日志句柄)。"""
    if not BACKEND_ENTRY.is_file():
        raise LauncherError(f"找不到后端入口：{BACKEND_ENTRY}")
    _ensure_frontend_built()

    env = os.environ.copy()
    env.update({"PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8"})

    log_handle = None
    if console:
        stdout_target = None
        stderr_target = None
    else:
        log_handle = open(BACKEND_LOG_PATH, "a", encoding="utf-8", buffering=1)
        stdout_target = log_handle
        stderr_target = subprocess.STDOUT

    popen_kwargs = {
        "cwd": str(APP_DIR),
        "env": env,
        "stdout": stdout_target,
        "stderr": stderr_target,
        "close_fds": True,
        "creationflags": CREATE_NO_WINDOW,
    }
    if not IS_WINDOWS:
        popen_kwargs["start_new_session"] = True

    logger.info("启动后台服务：%s", " ".join(_backend_command(port)))
    try:
        proc = subprocess.Popen(_backend_command(port), **popen_kwargs)
    except Exception:
        if log_handle:
            log_handle.close()
        raise
    return proc, log_handle


def _taskkill_path() -> str:
    """定位 taskkill.exe：只用系统环境变量拼路径，绝不硬编码盘符（红线 N-01）。"""
    system_root = os.environ.get("SystemRoot") or os.environ.get("windir") or ""
    if system_root:
        candidate = Path(system_root) / "System32" / "taskkill.exe"
        if candidate.is_file():
            return str(candidate)
    return "taskkill"


def _terminate_process_tree(proc: subprocess.Popen | None) -> None:
    """彻底结束 Uvicorn 及其子进程；Windows 用 taskkill /T，POSIX 用 killpg。"""
    if proc is None:
        return
    if proc.poll() is not None:
        return

    logger.info("正在清理后台服务进程树（PID=%s）...", proc.pid)
    try:
        if IS_WINDOWS:
            subprocess.run(
                [_taskkill_path(), "/PID", str(proc.pid), "/T", "/F"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=CREATE_NO_WINDOW,
                timeout=10,
            )
        else:
            try:
                os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError, OSError):
                proc.terminate()
    except Exception as exc:
        logger.warning("taskkill 失败，改用 terminate：%s", exc)
        try:
            proc.terminate()
        except Exception:
            pass

    try:
        proc.wait(timeout=6)
    except subprocess.TimeoutExpired:
        logger.warning("进程未在 6 秒内退出，强制 kill。")
        try:
            proc.kill()
        except Exception:
            pass
        try:
            proc.wait(timeout=3)
        except Exception:
            pass


def _cleanup_active_proc() -> None:
    global _ACTIVE_PROC
    if _ACTIVE_PROC is not None:
        _terminate_process_tree(_ACTIVE_PROC)
        _ACTIVE_PROC = None


def _raise_keyboard_interrupt(_signum, _frame) -> None:
    raise KeyboardInterrupt


# --------------------------------------------------------------------------------------
# 六、窗口方案 A：pywebview / WebView2 原生无边框窗口引擎
# --------------------------------------------------------------------------------------

# Win32 窗口消息与样式常量（用于无边框圆角、零延迟原生拖拽、八向缩放与防遮挡任务栏）
WM_GETMINMAXINFO = 0x0024
WM_NCDESTROY = 0x0082
WM_NCCALCSIZE = 0x0083
WM_NCLBUTTONDOWN = 0x00A1

HTCAPTION = 2
RESIZE_EDGE_HITTEST: dict[str, int] = {
    "w": 10,   # HTLEFT
    "e": 11,   # HTRIGHT
    "n": 12,   # HTTOP
    "nw": 13,  # HTTOPLEFT
    "ne": 14,  # HTTOPRIGHT
    "s": 15,   # HTBOTTOM
    "sw": 16,  # HTBOTTOMLEFT
    "se": 17,  # HTBOTTOMRIGHT
}

GWL_STYLE = -16
WS_THICKFRAME = 0x00040000
WS_MINIMIZEBOX = 0x00020000
WS_MAXIMIZEBOX = 0x00010000

SW_MINIMIZE = 6
SW_RESTORE = 9

SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
SWP_SHOWWINDOW = 0x0040

MONITOR_DEFAULTTONEAREST = 0x00000002
DWMWA_WINDOW_CORNER_PREFERENCE = 33
DWMWCP_DONOTROUND = 1
DWMWCP_ROUND = 2

# Phase 3 · T3.2a 贴边伴学条常量（契约 1.1 节）
DOCK_DEFAULT_WIDTH = 380
DOCK_MIN_WIDTH = 340
DOCK_MAX_WIDTH = 520
DOCK_MIN_HEIGHT = 520
HWND_TOPMOST = -1
HWND_NOTOPMOST = -2

# 净化学习窗：注入样式唯一 ID 与标题后缀（契约 1.1 / 1.3 节）
PURIFY_STYLE_ELEMENT_ID = "__ai_study_purify_css__"
PURIFY_WINDOW_TITLE_SUFFIX = "学习版 Via"
PURIFY_URL_MAX_CHARS = 2048
PURIFY_FLOATING_WIDTH_MAX = 1180
PURIFY_FLOATING_HEIGHT_MAX = 820

# Phase 3 · T3.2c 外部软件无感并排与抓窗截屏常量（契约 1.1 节，全部可纯内存单测）
CAPTURE_MAX_LONG_EDGE = 1280
CAPTURE_MAX_DATA_URL_CHARS = 1_550_000
BLACK_FRAME_MEAN_THRESHOLD = 2.5
BLACK_FRAME_STD_THRESHOLD = 2.0
CAPTURE_JPEG_QUALITIES: tuple[int, ...] = (84, 76, 68, 58, 48)
EXTERNAL_WINDOW_MAX_COUNT = 30
EXTERNAL_WINDOW_MIN_WIDTH = 200
EXTERNAL_WINDOW_MIN_HEIGHT = 140
EXTERNAL_SNAP_MIN_WIDTH = 480

BLACK_SCREEN_BLOCKED_DETAIL = (
    "该外部软件可能开启了系统级防截屏保护（抓到的画面为纯黑），已阻止发送以免白白消耗 Token。"
    "建议开启「实时听课」或直接口述提问。"
)
WINDOW_CLOSED_DETAIL = "目标窗口已关闭，请刷新窗口列表后重新选择。"
WINDOW_MINIMIZED_DETAIL = "目标软件当前处于最小化状态，请先恢复显示后再抓图。"
UIPI_DENIED_DETAIL = (
    "该软件以管理员权限运行，Windows 安全机制不允许自动调整其位置，请手动将其拖至屏幕左侧配合伴学条使用。"
)
SNAP_FAILED_DETAIL = "自动调整目标软件位置失败，请手动将其拖到屏幕左侧配合伴学条使用。"
CAPTURE_UNREADABLE_DETAIL = "抓到的画面无法读取，请确认该窗口在屏幕上完整可见后重试。"
CAPTURE_TOO_LARGE_DETAIL = "抓到的画面压缩后仍然过大，请缩小该窗口后重试。"

# 系统壳进程与系统保留标题（绝不把手势 / 输入法 / 开始菜单当作可绑定课程软件）
_IGNORED_PROCESS_NAMES = frozenset(
    {
        "explorer.exe",
        "shellexperiencehost.exe",
        "searchhost.exe",
        "startmenuexperiencehost.exe",
        "applicationframehost.exe",
        "textinputhost.exe",
        "lockapp.exe",
    }
)
_IGNORED_WINDOW_TITLES = frozenset(
    {"program manager", "windows input experience", "default ime", "msctfime ui"}
)


@dataclass(frozen=True)
class WindowRect:
    """窗口或显示器工作区矩形（物理像素坐标系）。"""

    x: int
    y: int
    width: int
    height: int

    @property
    def right(self) -> int:
        return self.x + self.width

    @property
    def bottom(self) -> int:
        return self.y + self.height

    def is_valid(self) -> bool:
        return self.width > 0 and self.height > 0


def resolve_resize_hittest(edge: str | None) -> int | None:
    """将前端传入的八向边缘标识映射为标准 Win32 HitTest 码。"""
    if not isinstance(edge, str):
        return None
    return RESIZE_EDGE_HITTEST.get(edge.strip().lower())


def compute_work_area_rect(left: int, top: int, right: int, bottom: int) -> WindowRect:
    """将 Win32 显示器 `rcWork`（天然扣除任务栏）转换为标准 `WindowRect`。"""
    return WindowRect(
        x=int(left),
        y=int(top),
        width=max(1, int(right) - int(left)),
        height=max(1, int(bottom) - int(top)),
    )


def rects_roughly_equal(a: WindowRect, b: WindowRect, tolerance: int = 8) -> bool:
    """判断两个矩形在给定像素容差内是否一致（用于感知用户是否已手工拖离最大化态）。"""
    return (
        abs(a.x - b.x) <= tolerance
        and abs(a.y - b.y) <= tolerance
        and abs(a.width - b.width) <= tolerance
        and abs(a.height - b.height) <= tolerance
    )


def clamp_restore_rect(
    saved: WindowRect | None,
    work_area: WindowRect,
    default_width: int = WINDOW_WIDTH,
    default_height: int = WINDOW_HEIGHT,
    min_width: int = MIN_WIDTH,
    min_height: int = MIN_HEIGHT,
) -> WindowRect:
    """计算从最大化还原时的安全正常窗口位置与尺寸，确保不越出当前显示器工作区。"""
    eff_min_w = min(max(1, int(min_width)), work_area.width)
    eff_min_h = min(max(1, int(min_height)), work_area.height)

    if saved is not None and saved.is_valid():
        width = max(eff_min_w, min(saved.width, work_area.width))
        height = max(eff_min_h, min(saved.height, work_area.height))
        x = max(work_area.x, min(saved.x, work_area.right - width))
        y = max(work_area.y, min(saved.y, work_area.bottom - height))
        return WindowRect(x=int(x), y=int(y), width=int(width), height=int(height))

    width = max(eff_min_w, min(int(default_width), work_area.width))
    height = max(eff_min_h, min(int(default_height), work_area.height))
    x = work_area.x + (work_area.width - width) // 2
    y = work_area.y + (work_area.height - height) // 2
    return WindowRect(x=int(x), y=int(y), width=int(width), height=int(height))


def compute_drag_restore_rect(
    cursor_x: int,
    cursor_y: int,
    maximized_rect: WindowRect,
    saved: WindowRect | None,
    work_area: WindowRect,
    default_width: int = WINDOW_WIDTH,
    default_height: int = WINDOW_HEIGHT,
    min_width: int = MIN_WIDTH,
    min_height: int = MIN_HEIGHT,
) -> WindowRect:
    """最大化态拖动顶栏时，按鼠标相对比例平滑计算还原后的窗口矩形并紧贴指针下方。"""
    base = clamp_restore_rect(
        saved,
        work_area,
        default_width=default_width,
        default_height=default_height,
        min_width=min_width,
        min_height=min_height,
    )
    max_w = max(1, maximized_rect.width)
    ratio_x = (cursor_x - maximized_rect.x) / max_w
    ratio_x = max(0.12, min(0.88, ratio_x))

    # 保持鼠标落在还原后顶栏舒适抓取带内（约 14~42px）
    offset_y = max(14, min(42, cursor_y - maximized_rect.y))
    raw_x = round(cursor_x - base.width * ratio_x)
    raw_y = cursor_y - offset_y

    x = max(work_area.x, min(raw_x, work_area.right - base.width))
    y = max(work_area.y, min(raw_y, work_area.bottom - base.height))
    return WindowRect(x=int(x), y=int(y), width=base.width, height=base.height)


# --------------------------------------------------------------------------------------
# 六之一、Phase 3 · T3.2a 贴边伴学条与净化学习窗纯函数（100% 可内存单测，零 Win32 依赖）
# --------------------------------------------------------------------------------------

def compute_dock_rect(
    work_area: WindowRect,
    *,
    width: int = DOCK_DEFAULT_WIDTH,
    side: str = "right",
) -> WindowRect:
    """在显示器工作区 `rcWork` 内计算贴边伴学条矩形（绝不遮挡 Windows 任务栏）。

    宽度严格夹紧在 `[DOCK_MIN_WIDTH, min(DOCK_MAX_WIDTH, work_area.width // 2)]`，
    左右贴边分别紧贴 `rcWork` 的左右边缘，高度撑满整块工作区。
    """
    try:
        requested = int(width)
    except (TypeError, ValueError):
        requested = DOCK_DEFAULT_WIDTH

    safe_w = min(
        max(requested, DOCK_MIN_WIDTH),
        min(DOCK_MAX_WIDTH, max(DOCK_MIN_WIDTH, work_area.width // 2)),
    )
    normalized_side = "left" if str(side or "").strip().lower() == "left" else "right"
    x = work_area.x if normalized_side == "left" else work_area.right - safe_w
    return WindowRect(
        x=int(x),
        y=int(work_area.y),
        width=int(safe_w),
        height=int(max(work_area.height, 1)),
    )


def compute_purify_window_rect(
    work_area: WindowRect,
    *,
    docked: bool = False,
    dock_side: str = "right",
    dock_width: int = DOCK_DEFAULT_WIDTH,
) -> WindowRect:
    """计算 WebView2 净化学习窗的理想位置与尺寸。

    * 主窗已贴边：精准占据工作区另一侧，与贴边条零缝隙并排（「左净化窗 + 右伴学条」）；
    * 主窗未贴边：居中偏左放置，占约 72% 宽 / 88% 高（上限 1180 x 820）。
    """
    if docked:
        try:
            safe_dock_w = max(int(dock_width), 1)
        except (TypeError, ValueError):
            safe_dock_w = DOCK_DEFAULT_WIDTH
        width = max(640, work_area.width - safe_dock_w)
        normalized_side = "left" if str(dock_side or "").strip().lower() == "left" else "right"
        x = work_area.x if normalized_side == "right" else work_area.x + safe_dock_w
        return WindowRect(
            x=int(x),
            y=int(work_area.y),
            width=int(width),
            height=int(max(work_area.height, 1)),
        )

    width = max(1, min(PURIFY_FLOATING_WIDTH_MAX, int(work_area.width * 0.72)))
    height = max(1, min(PURIFY_FLOATING_HEIGHT_MAX, int(work_area.height * 0.88)))
    # 居中后再向左偏移约 4% 工作区宽度，给右侧留出贴边伴学条预览空间
    left_offset = max(0, (work_area.width - width) // 2 - int(work_area.width * 0.04))
    x = work_area.x + left_offset
    y = work_area.y + max(0, (work_area.height - height) // 2)
    return WindowRect(x=int(x), y=int(y), width=int(width), height=int(height))


def build_purify_inject_js(css: str) -> str:
    """生成幂等净化 CSS 注入脚本（安全转义、唯一 `<style>`、零 innerHTML、零 DOM 死循环）。"""
    payload = json.dumps(css or "", ensure_ascii=False).replace("<", "\\u003c")
    return (
        "(function () {"
        f"var id = {json.dumps(PURIFY_STYLE_ELEMENT_ID)};"
        f"var css = {payload};"
        "var head = document.head || document.documentElement;"
        "var el = document.getElementById(id);"
        "if (!css) {"
        "if (el && el.parentNode) { el.parentNode.removeChild(el); }"
        "return;"
        "}"
        "if (!el) {"
        "el = document.createElement('style');"
        "el.id = id;"
        "if (head) { head.appendChild(el); }"
        "}"
        "if (el.textContent !== css) { el.textContent = css; }"
        "})();"
    )


def validate_purify_url(raw_url: str) -> str:
    """校验净化学习窗地址：仅放行带合法主机名的 http(s)，其余伪协议一律抛中文 `ValueError`。"""
    text = str(raw_url or "").strip()
    if not text:
        raise ValueError("请先填写要打开的网页地址。")
    if len(text) > PURIFY_URL_MAX_CHARS:
        raise ValueError(f"网页地址过长（超过 {PURIFY_URL_MAX_CHARS} 个字符），请检查链接是否完整。")

    parsed = urlparse(text)
    if (parsed.scheme or "").lower() not in ("http", "https"):
        raise ValueError("只支持 http:// 或 https:// 开头的网页地址，已拦截本地文件与脚本协议。")

    host = (parsed.hostname or "").strip()
    if not host or any(ch.isspace() for ch in host):
        raise ValueError("网址里缺少有效的网站域名，请检查链接是否完整。")
    if ":" not in host:  # IPv6 字面量跳过 IDNA 校验
        try:
            host.encode("idna")
        except UnicodeError as exc:
            raise ValueError("网址里的网站域名不合法，请检查后重试。") from exc
    return text


# --------------------------------------------------------------------------------------
# 六之二、Phase 3 · T3.2c 外部软件无感并排与抓窗截屏纯函数（100% 可内存单测）
# --------------------------------------------------------------------------------------

def filter_external_window_entries(
    raw_entries: list[dict[str, Any]],
    *,
    own_pid: int,
) -> list[dict[str, Any]]:
    """把原始可见顶层窗口清单过滤为「可绑定的外部学习软件」列表。

    过滤规则（严格对齐契约 1.1 节）：
    * 本进程自身窗口（`pid == own_pid`）；
    * 空标题、系统保留标题（Program Manager / 输入法等）；
    * 最小化或不可见窗口、极小工具浮窗（宽 < 200 或高 < 140）；
    * 系统壳进程（explorer.exe / SearchHost.exe 等）。

    按 `EnumWindows` 的 Z 序（显示顺序）保留首次出现的窗口，最多 30 条。
    """
    if not isinstance(raw_entries, (list, tuple)):
        return []
    try:
        own = int(own_pid)
    except (TypeError, ValueError):
        own = -1

    result: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()

    for entry in raw_entries:
        if not isinstance(entry, dict):
            continue
        try:
            hwnd = int(entry.get("hwnd") or 0)
        except (TypeError, ValueError):
            continue
        if hwnd <= 0:
            continue

        title = str(entry.get("title") or "").strip()
        if not title or title.lower() in _IGNORED_WINDOW_TITLES:
            continue

        try:
            pid = int(entry.get("pid") or 0)
        except (TypeError, ValueError):
            pid = 0
        if own >= 0 and pid == own:
            continue

        raw_process = str(entry.get("process_name") or "").strip()
        if raw_process.lower() in _IGNORED_PROCESS_NAMES:
            continue

        if entry.get("visible") is False or entry.get("minimized") or entry.get("iconic"):
            continue

        try:
            width = int(entry.get("width") or 0)
            height = int(entry.get("height") or 0)
        except (TypeError, ValueError):
            continue
        if width < EXTERNAL_WINDOW_MIN_WIDTH or height < EXTERNAL_WINDOW_MIN_HEIGHT:
            continue

        dedupe_key = (raw_process.lower(), title.lower())
        if dedupe_key in seen:
            continue
        seen.add(dedupe_key)

        result.append(
            {
                "hwnd": hwnd,
                "title": title,
                "process_name": raw_process,
                "pid": pid,
            }
        )
        if len(result) >= EXTERNAL_WINDOW_MAX_COUNT:
            break

    return result


def compute_external_snap_rect(
    work_area: WindowRect,
    *,
    dock_side: str = "right",
    dock_width: int = DOCK_DEFAULT_WIDTH,
) -> WindowRect:
    """计算外部目标软件与 380px 贴边伴学条无缝并排的矩形（严格基于 `rcWork`，绝不遮挡任务栏）。

    * 伴学条宽度先按 `[340, min(520, 半屏宽)]` 夹紧（与 `compute_dock_rect` 完全同源）；
    * 外部软件占满工作区剩余宽度（下限 480px），高度撑满整块工作区；
    * 伴学条贴右时外部软件贴左缘，伴学条贴左时外部软件左缘让出伴学条宽度。
    """
    try:
        requested = int(dock_width)
    except (TypeError, ValueError):
        requested = DOCK_DEFAULT_WIDTH

    safe_dock = min(
        max(requested, DOCK_MIN_WIDTH),
        min(DOCK_MAX_WIDTH, max(DOCK_MIN_WIDTH, work_area.width // 2)),
    )
    ext_width = max(EXTERNAL_SNAP_MIN_WIDTH, int(work_area.width) - int(safe_dock))
    normalized_side = "left" if str(dock_side or "").strip().lower() == "left" else "right"
    x = work_area.x + safe_dock if normalized_side == "left" else work_area.x

    return WindowRect(
        x=int(x),
        y=int(work_area.y),
        width=int(ext_width),
        height=int(max(work_area.height, 1)),
    )


def clip_rect_to_work_area(rect: WindowRect, work_area: WindowRect) -> WindowRect | None:
    """把目标窗口矩形裁剪到显示器工作区内（多屏负坐标 / 部分离屏时绝不越界抓图）。"""
    left = max(int(rect.x), int(work_area.x))
    top = max(int(rect.y), int(work_area.y))
    right = min(int(rect.right), int(work_area.right))
    bottom = min(int(rect.bottom), int(work_area.bottom))
    if right - left <= 0 or bottom - top <= 0:
        return None
    return WindowRect(x=left, y=top, width=right - left, height=bottom - top)


def _scale_pil_image(img: Any, max_long_edge: int) -> Any:
    """等比把 PIL 图片缩到长边 <= `max_long_edge`（无需缩放时原样返回）。"""
    from PIL import Image  # 延迟导入：纯单测环境未装 Pillow 也不影响启动器

    width, height = img.size
    longest = max(int(width), int(height))
    if longest <= max_long_edge or longest <= 0:
        return img
    ratio = max_long_edge / float(longest)
    target = (max(int(round(width * ratio)), 1), max(int(round(height * ratio)), 1))
    return img.resize(target, Image.LANCZOS)


def _pil_to_jpeg_data_url(img: Any, quality: int) -> str:
    """把 PIL 图片编码为 `data:image/jpeg;base64,...`（纯内存，绝不落盘临时文件）。"""
    buffer = io.BytesIO()
    img.save(buffer, format="JPEG", quality=int(quality), optimize=True)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


def encode_captured_pil_image(img: Any) -> dict[str, Any]:
    """把抓取到的 PIL 图片安全编码为低 Token 的 JPEG Data URL，并内置纯黑防截屏拦截。

    1. 转 RGB 后取 64×36 灰度缩略图计算均值与标准差：`mean < 2.5 且 stddev < 2.0` 判定为
       系统级防截屏保护（例如机构网课 / 银行客户端），直接拦截并返回友好中文提示；
    2. 否则等比缩至长边 ≤ 1280px，按 `84 → 76 → 68 → 58 → 48` 迭代降质编码至
       Data URL 长度 ≤ 1,550,000 字符（约 1.15MB，安全低于后端 1.5MB 硬上限）；
    3. 任何异常都返回结构化结果，绝不向调用方抛异常。
    """
    def _payload(
        ok: bool,
        *,
        black: bool,
        data_url: str = "",
        width: int = 0,
        height: int = 0,
        error: str = "",
    ) -> dict[str, Any]:
        return {
            "ok": bool(ok),
            "black_screen_blocked": bool(black),
            "data_url": data_url,
            "width": int(width),
            "height": int(height),
            "size_kb": int(round(len(data_url) / 1024)) if data_url else 0,
            "error": error,
        }

    if img is None:
        return _payload(False, black=False, error=CAPTURE_UNREADABLE_DETAIL)

    try:
        from PIL import Image, ImageStat

        rgb = img if getattr(img, "mode", "") == "RGB" else img.convert("RGB")
        width, height = int(rgb.size[0]), int(rgb.size[1])
        if width <= 0 or height <= 0:
            return _payload(False, black=False, error=CAPTURE_UNREADABLE_DETAIL)

        thumbnail = rgb.resize((64, 36), Image.BILINEAR).convert("L")
        stat = ImageStat.Stat(thumbnail)
        mean = float(stat.mean[0])
        stddev = float(stat.stddev[0])
        if mean < BLACK_FRAME_MEAN_THRESHOLD and stddev < BLACK_FRAME_STD_THRESHOLD:
            return _payload(False, black=True, error=BLACK_SCREEN_BLOCKED_DETAIL)

        scaled = _scale_pil_image(rgb, CAPTURE_MAX_LONG_EDGE)
        data_url = ""
        for quality in CAPTURE_JPEG_QUALITIES:
            data_url = _pil_to_jpeg_data_url(scaled, quality)
            if len(data_url) <= CAPTURE_MAX_DATA_URL_CHARS:
                return _payload(
                    True,
                    black=False,
                    data_url=data_url,
                    width=scaled.size[0],
                    height=scaled.size[1],
                )

        # 极端复杂画面（满屏细字板书）兜底：逐级缩图再编码，确保绝不超预算
        target = scaled
        for _ in range(3):
            next_w = max(int(target.size[0] * 0.78), 320)
            next_h = max(int(target.size[1] * 0.78), 180)
            if (next_w, next_h) == target.size:
                break
            target = target.resize((next_w, next_h), Image.LANCZOS)
            data_url = _pil_to_jpeg_data_url(target, CAPTURE_JPEG_QUALITIES[-1])
            if len(data_url) <= CAPTURE_MAX_DATA_URL_CHARS:
                return _payload(
                    True,
                    black=False,
                    data_url=data_url,
                    width=target.size[0],
                    height=target.size[1],
                )
        return _payload(False, black=False, error=CAPTURE_TOO_LARGE_DETAIL)
    except Exception as exc:  # noqa: BLE001 - 编码失败绝不崩溃，统一中文提示
        logger.warning("抓窗画面编码失败：%s", exc)
        return _payload(False, black=False, error=CAPTURE_UNREADABLE_DETAIL)


class _Win32WindowBackend:
    """Windows 原生窗口句柄、DWM 圆角、工作区定位与八向缩放适配器。

    设计说明：
    - 使用独立的 `ctypes.WinDLL` 实例声明 `argtypes/restype`，避免污染 `pywebview` 内部 `ctypes.windll`；
    - 通过 `comctl32.SetWindowSubclass` 拦截 `WM_NCCALCSIZE`（返回 0 隐藏原生厚边框）与 `WM_GETMINMAXINFO`
      （强制最小尺寸与任务栏退让），从而安全启用 `WS_THICKFRAME`，让 `WM_NCLBUTTONDOWN` 八向缩放与拖拽
      交由 Windows 操作系统 60/144fps 原生接管；
    - 非 Windows 平台或任意 Win32 API 不可用时自动优雅降级，绝不抛崩溃异常。
    """

    def __init__(self) -> None:
        self._ready = False
        self._subclasses: dict[int, tuple[Any, int]] = {}
        self._subclass_id = 0x5170
        self._user32 = None
        self._dwmapi = None
        self._comctl32 = None
        self._kernel32 = None
        self._WNDENUMPROC = None
        self._SUBCLASSPROC = None
        self._init_win32()

    def _init_win32(self) -> None:
        if not IS_WINDOWS:
            return
        try:
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
            comctl32 = ctypes.WinDLL("comctl32", use_last_error=True)

            class _MONITORINFO(ctypes.Structure):
                _fields_ = [
                    ("cbSize", wintypes.DWORD),
                    ("rcMonitor", wintypes.RECT),
                    ("rcWork", wintypes.RECT),
                    ("dwFlags", wintypes.DWORD),
                ]

            class _MARGINS(ctypes.Structure):
                _fields_ = [
                    ("cxLeftWidth", ctypes.c_int),
                    ("cxRightWidth", ctypes.c_int),
                    ("cyTopHeight", ctypes.c_int),
                    ("cyBottomHeight", ctypes.c_int),
                ]

            class _POINT(ctypes.Structure):
                _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

            class _MINMAXINFO(ctypes.Structure):
                _fields_ = [
                    ("ptReserved", _POINT),
                    ("ptMaxSize", _POINT),
                    ("ptMaxPosition", _POINT),
                    ("ptMinTrackSize", _POINT),
                    ("ptMaxTrackSize", _POINT),
                ]

            self._MONITORINFO = _MONITORINFO
            self._MARGINS = _MARGINS
            self._POINT = _POINT
            self._MINMAXINFO = _MINMAXINFO
            self._WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
            self._SUBCLASSPROC = ctypes.WINFUNCTYPE(
                ctypes.c_ssize_t,
                wintypes.HWND,
                wintypes.UINT,
                wintypes.WPARAM,
                wintypes.LPARAM,
                ctypes.c_size_t,
                ctypes.c_size_t,
            )

            user32.IsWindow.argtypes = [wintypes.HWND]
            user32.IsWindow.restype = wintypes.BOOL
            user32.IsWindowVisible.argtypes = [wintypes.HWND]
            user32.IsWindowVisible.restype = wintypes.BOOL
            user32.IsZoomed.argtypes = [wintypes.HWND]
            user32.IsZoomed.restype = wintypes.BOOL
            user32.ShowWindow.argtypes = [wintypes.HWND, ctypes.c_int]
            user32.ShowWindow.restype = wintypes.BOOL
            user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
            user32.GetWindowRect.restype = wintypes.BOOL
            user32.SetWindowPos.argtypes = [
                wintypes.HWND,
                wintypes.HWND,
                ctypes.c_int,
                ctypes.c_int,
                ctypes.c_int,
                ctypes.c_int,
                wintypes.UINT,
            ]
            user32.SetWindowPos.restype = wintypes.BOOL
            user32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
            user32.MonitorFromWindow.restype = wintypes.HMONITOR
            user32.GetMonitorInfoW.argtypes = [wintypes.HMONITOR, ctypes.POINTER(_MONITORINFO)]
            user32.GetMonitorInfoW.restype = wintypes.BOOL
            user32.GetCursorPos.argtypes = [ctypes.POINTER(_POINT)]
            user32.GetCursorPos.restype = wintypes.BOOL
            user32.ReleaseCapture.argtypes = []
            user32.ReleaseCapture.restype = wintypes.BOOL
            user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
            user32.PostMessageW.restype = wintypes.BOOL
            user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
            user32.GetWindowLongW.restype = wintypes.LONG
            user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, wintypes.LONG]
            user32.SetWindowLongW.restype = wintypes.LONG
            user32.EnumWindows.argtypes = [self._WNDENUMPROC, wintypes.LPARAM]
            user32.EnumWindows.restype = wintypes.BOOL
            user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
            user32.GetWindowThreadProcessId.restype = wintypes.DWORD
            user32.GetWindowTextLengthW.argtypes = [wintypes.HWND]
            user32.GetWindowTextLengthW.restype = ctypes.c_int
            user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
            user32.GetWindowTextW.restype = ctypes.c_int
            user32.IsIconic.argtypes = [wintypes.HWND]
            user32.IsIconic.restype = wintypes.BOOL

            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel32.CloseHandle.restype = wintypes.BOOL
            kernel32.QueryFullProcessImageNameW.argtypes = [
                wintypes.HANDLE,
                wintypes.DWORD,
                wintypes.LPWSTR,
                ctypes.POINTER(wintypes.DWORD),
            ]
            kernel32.QueryFullProcessImageNameW.restype = wintypes.BOOL

            dwmapi.DwmSetWindowAttribute.argtypes = [
                wintypes.HWND,
                wintypes.DWORD,
                ctypes.c_void_p,
                wintypes.DWORD,
            ]
            dwmapi.DwmSetWindowAttribute.restype = ctypes.c_long
            dwmapi.DwmExtendFrameIntoClientArea.argtypes = [
                wintypes.HWND,
                ctypes.POINTER(_MARGINS),
            ]
            dwmapi.DwmExtendFrameIntoClientArea.restype = ctypes.c_long

            comctl32.SetWindowSubclass.argtypes = [
                wintypes.HWND,
                self._SUBCLASSPROC,
                ctypes.c_size_t,
                ctypes.c_size_t,
            ]
            comctl32.SetWindowSubclass.restype = wintypes.BOOL
            comctl32.RemoveWindowSubclass.argtypes = [
                wintypes.HWND,
                self._SUBCLASSPROC,
                ctypes.c_size_t,
            ]
            comctl32.RemoveWindowSubclass.restype = wintypes.BOOL
            comctl32.DefSubclassProc.argtypes = [
                wintypes.HWND,
                wintypes.UINT,
                wintypes.WPARAM,
                wintypes.LPARAM,
            ]
            comctl32.DefSubclassProc.restype = ctypes.c_ssize_t

            self._user32 = user32
            self._dwmapi = dwmapi
            self._comctl32 = comctl32
            self._kernel32 = kernel32
            self._ready = True
        except Exception as exc:
            logger.warning("初始化 Win32 窗口扩展失败，将降级运行：%s", exc)

    def _invoke_on_ui_thread(self, window: Any, action: Callable[[], None], wait: bool = False) -> bool:
        """确保需在 WinForms STA 主线程执行的 Win32 操作（如 ReleaseCapture / Subclass）切回主线程。"""
        native = getattr(window, "native", None) if window is not None else None
        if native is not None and getattr(native, "InvokeRequired", False):
            try:
                import System.Windows.Forms as WinForms  # type: ignore

                delegate = WinForms.MethodInvoker(action)
                if wait:
                    native.Invoke(delegate)
                else:
                    native.BeginInvoke(delegate)
                return True
            except Exception as exc:
                logger.debug("切回 WinForms UI 线程执行失败，改用直接调用：%s", exc)
        try:
            action()
            return True
        except Exception as exc:
            logger.debug("执行窗口操作异常：%s", exc)
            return False

    def is_valid_hwnd(self, hwnd: int | None) -> bool:
        if not self._ready or not hwnd:
            return False
        try:
            return bool(self._user32.IsWindow(int(hwnd)))
        except Exception:
            return False

    def find_hwnd(self, window: Any, expected_title: str) -> int | None:
        """获取真实 Win32 顶层窗口句柄：优先读取 WinForms `native.Handle`，兜底按 PID 与标题枚举。"""
        if not self._ready:
            return None

        # 1. 优先直接读取 WinForms 窗体 Handle
        native = getattr(window, "native", None) if window is not None else None
        if native is not None:
            handle = getattr(native, "Handle", None)
            if handle is not None:
                for attr in ("ToInt64", "ToInt32"):
                    fn = getattr(handle, attr, None)
                    if callable(fn):
                        try:
                            val = int(fn())
                            if val and self.is_valid_hwnd(val):
                                return val
                        except Exception:
                            pass
                try:
                    val = int(handle)
                    if val and self.is_valid_hwnd(val):
                        return val
                except Exception:
                    pass

        # 2. 兜底：按当前进程 PID 与窗口标题查找顶层窗口
        current_pid = os.getpid()
        matched_exact: list[int] = []
        matched_pid: list[int] = []

        def _enum_cb(hwnd_val: int, _lparam: int) -> bool:
            try:
                if not self._user32.IsWindowVisible(hwnd_val):
                    return True
                pid = wintypes.DWORD(0)
                self._user32.GetWindowThreadProcessId(hwnd_val, ctypes.byref(pid))
                if int(pid.value) != current_pid:
                    return True
                length = self._user32.GetWindowTextLengthW(hwnd_val)
                title = ""
                if length > 0:
                    buf = ctypes.create_unicode_buffer(length + 1)
                    self._user32.GetWindowTextW(hwnd_val, buf, length + 1)
                    title = buf.value
                if expected_title and title == expected_title:
                    matched_exact.append(int(hwnd_val))
                    return False
                matched_pid.append(int(hwnd_val))
            except Exception:
                pass
            return True

        try:
            self._user32.EnumWindows(self._WNDENUMPROC(_enum_cb), 0)
        except Exception:
            return None

        if matched_exact:
            return matched_exact[0]
        return matched_pid[0] if matched_pid else None

    def set_corner_preference(self, hwnd: int, rounded: bool) -> bool:
        """安全设置 Windows 11 DWM 原生圆角（Windows 10 与非 Windows 自动静默忽略）。"""
        if not self._ready or not hwnd:
            return False
        try:
            preference = ctypes.c_int(DWMWCP_ROUND if rounded else DWMWCP_DONOTROUND)
            hr = self._dwmapi.DwmSetWindowAttribute(
                int(hwnd),
                DWMWA_WINDOW_CORNER_PREFERENCE,
                ctypes.byref(preference),
                ctypes.sizeof(preference),
            )
            return int(hr) == 0
        except Exception:
            return False

    def _get_monitor_rects(self, hwnd: int) -> tuple[WindowRect, WindowRect] | None:
        """返回当前显示器 `(rcMonitor, rcWork)`，用于工作区最大化与 `WM_GETMINMAXINFO`。"""
        if not self._ready or not hwnd:
            return None
        try:
            hmon = self._user32.MonitorFromWindow(int(hwnd), MONITOR_DEFAULTTONEAREST)
            if not hmon:
                return None
            info = self._MONITORINFO()
            info.cbSize = ctypes.sizeof(self._MONITORINFO)
            if not self._user32.GetMonitorInfoW(hmon, ctypes.byref(info)):
                return None
            mon = compute_work_area_rect(
                info.rcMonitor.left,
                info.rcMonitor.top,
                info.rcMonitor.right,
                info.rcMonitor.bottom,
            )
            work = compute_work_area_rect(
                info.rcWork.left,
                info.rcWork.top,
                info.rcWork.right,
                info.rcWork.bottom,
            )
            return mon, work
        except Exception:
            return None

    def get_monitor_work_area(self, hwnd: int) -> WindowRect | None:
        rects = self._get_monitor_rects(hwnd)
        return rects[1] if rects is not None else None

    def get_window_rect(self, hwnd: int) -> WindowRect | None:
        if not self._ready or not hwnd:
            return None
        try:
            rect = wintypes.RECT()
            if not self._user32.GetWindowRect(int(hwnd), ctypes.byref(rect)):
                return None
            return compute_work_area_rect(rect.left, rect.top, rect.right, rect.bottom)
        except Exception:
            return None

    def set_window_rect(self, hwnd: int, rect: WindowRect) -> bool:
        if not self._ready or not hwnd or not rect.is_valid():
            return False
        try:
            return bool(
                self._user32.SetWindowPos(
                    int(hwnd),
                    0,
                    int(rect.x),
                    int(rect.y),
                    int(rect.width),
                    int(rect.height),
                    SWP_NOZORDER | SWP_SHOWWINDOW,
                )
            )
        except Exception:
            return False

    def is_zoomed(self, hwnd: int) -> bool:
        if not self._ready or not hwnd:
            return False
        try:
            return bool(self._user32.IsZoomed(int(hwnd)))
        except Exception:
            return False

    def restore_native_zoom(self, hwnd: int) -> bool:
        if not self._ready or not hwnd:
            return False
        try:
            return bool(self._user32.ShowWindow(int(hwnd), SW_RESTORE))
        except Exception:
            return False

    def minimize_window(self, hwnd: int | None, window: Any) -> bool:
        if window is not None and hasattr(window, "minimize"):
            try:
                window.minimize()
                return True
            except Exception as exc:
                logger.debug("window.minimize 失败，尝试 Win32 ShowWindow：%s", exc)
        if self._ready and hwnd:
            try:
                return bool(self._user32.ShowWindow(int(hwnd), SW_MINIMIZE))
            except Exception:
                return False
        return False

    def get_cursor_pos(self) -> tuple[int, int] | None:
        if not self._ready:
            return None
        try:
            pt = self._POINT()
            if self._user32.GetCursorPos(ctypes.byref(pt)):
                return int(pt.x), int(pt.y)
        except Exception:
            pass
        return None

    # ---------------- 外部软件无感并排与抓窗截屏（契约 1.2 节） ----------------

    def _process_name_for_pid(self, pid: int) -> str:
        """尽力读取进程可执行文件名；无权限（UIPI / 系统进程）时静默返回空串。"""
        if not self._ready or not self._kernel32 or not pid:
            return ""
        handle = None
        try:
            PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            handle = self._kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
            if not handle:
                return ""
            size = wintypes.DWORD(1024)
            buffer = ctypes.create_unicode_buffer(int(size.value))
            if not self._kernel32.QueryFullProcessImageNameW(handle, 0, buffer, ctypes.byref(size)):
                return ""
            return Path(str(buffer.value)).name.strip()
        except Exception:
            return ""
        finally:
            if handle:
                try:
                    self._kernel32.CloseHandle(handle)
                except Exception:
                    pass

    def enumerate_top_level_windows(self) -> list[dict[str, Any]]:
        """枚举全部可见顶层窗口（Z 序），返回原始清单供上层纯函数过滤。

        每项字段：`hwnd / title / process_name / pid / visible / minimized / width / height`。
        任一 Win32 调用失败都静默跳过该窗口，绝不抛异常打断枚举。
        """
        if not self._ready:
            return []

        entries: list[dict[str, Any]] = []

        def _enum_cb(hwnd_val: int, _lparam: int) -> bool:
            try:
                if not self._user32.IsWindowVisible(hwnd_val):
                    return True
                length = int(self._user32.GetWindowTextLengthW(hwnd_val))
                if length <= 0:
                    return True
                buffer = ctypes.create_unicode_buffer(length + 1)
                self._user32.GetWindowTextW(hwnd_val, buffer, length + 1)
                title = str(buffer.value or "").strip()
                if not title:
                    return True

                pid = wintypes.DWORD(0)
                self._user32.GetWindowThreadProcessId(hwnd_val, ctypes.byref(pid))

                width, height = 0, 0
                rect = wintypes.RECT()
                if self._user32.GetWindowRect(hwnd_val, ctypes.byref(rect)):
                    width = max(int(rect.right) - int(rect.left), 0)
                    height = max(int(rect.bottom) - int(rect.top), 0)

                entries.append(
                    {
                        "hwnd": int(hwnd_val),
                        "title": title,
                        "process_name": self._process_name_for_pid(int(pid.value)),
                        "pid": int(pid.value),
                        "visible": True,
                        "minimized": bool(self._user32.IsIconic(hwnd_val)),
                        "width": width,
                        "height": height,
                    }
                )
            except Exception:
                pass
            return True

        try:
            self._user32.EnumWindows(self._WNDENUMPROC(_enum_cb), 0)
        except Exception as exc:
            logger.warning("枚举顶层窗口失败：%s", exc)
            return []
        return entries

    def is_iconic(self, hwnd: int | None) -> bool:
        """目标窗口当前是否处于最小化（`IsIconic`）状态。"""
        if not self._ready or not hwnd:
            return False
        try:
            return bool(self._user32.IsIconic(int(hwnd)))
        except Exception:
            return False

    def snap_target_hwnd(self, target_hwnd: int, rect: WindowRect) -> tuple[bool, str]:
        """把外部目标窗口无感移动到指定并排矩形（不激活、不硬嵌入、不改置顶层级）。

        返回 `(是否成功, 失败中文提示)`；UIPI 权限拒绝（`GetLastError() == 5`）时给出
        管理员权限软件需手动拖动的通俗说明。
        """
        if not self._ready or not self._kernel32:
            return False, SNAP_FAILED_DETAIL
        try:
            hwnd = int(target_hwnd)
        except (TypeError, ValueError):
            return False, WINDOW_CLOSED_DETAIL
        if not hwnd:
            return False, WINDOW_CLOSED_DETAIL

        try:
            if not self._user32.IsWindow(hwnd):
                return False, WINDOW_CLOSED_DETAIL
            if rect is None or not rect.is_valid():
                return False, SNAP_FAILED_DETAIL

            # 最小化 / 最大化（含 Aero Snap 全屏）态先还原为普通窗口，再精准定位
            if self._user32.IsIconic(hwnd) or self._user32.IsZoomed(hwnd):
                self._user32.ShowWindow(hwnd, SW_RESTORE)

            ctypes.set_last_error(0)
            ok = self._user32.SetWindowPos(
                hwnd,
                0,
                int(rect.x),
                int(rect.y),
                int(rect.width),
                int(rect.height),
                SWP_NOZORDER | SWP_SHOWWINDOW,
            )
            if not ok:
                if ctypes.get_last_error() == 5:
                    return False, UIPI_DENIED_DETAIL
                return False, SNAP_FAILED_DETAIL

            # 尽力置前，但绝不激活抢焦点、绝不越过我们的置顶伴学条
            try:
                self._user32.SetWindowPos(
                    hwnd,
                    HWND_TOP,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                )
            except Exception:
                pass
            return True, ""
        except Exception as exc:
            logger.warning("自动并排目标窗口失败：%s", exc)
            return False, SNAP_FAILED_DETAIL

    def grab_rect_image(self, rect: WindowRect) -> Any:
        """抓取屏幕指定矩形画面（`all_screens=True` 支持多屏负坐标），失败返回 None。"""
        if rect is None or not rect.is_valid():
            return None
        try:
            from PIL import ImageGrab  # 延迟导入：仅真实抓图时才需要

            return ImageGrab.grab(
                bbox=(int(rect.x), int(rect.y), int(rect.right), int(rect.bottom)),
                all_screens=True,
            )
        except Exception as exc:
            logger.warning("抓取窗口画面失败：%s", exc)
            return None

    def install_frameless_chrome(
        self,
        hwnd: int,
        window: Any,
        min_width: int,
        min_height: int,
        min_size_provider: Callable[[], tuple[int, int]] | None = None,
    ) -> bool:
        """为无边框窗口启用原生 Win11 圆角、柔和阴影与零边框 `WS_THICKFRAME` 缩放能力。

        `min_size_provider` 会在每次 `WM_GETMINMAXINFO` 时实时回调，让正常模式最小尺寸保持
        `1080 x 720`、贴边模式瞬间收紧到 `340 x 520`，彻底解决系统把 380px 贴边窗强行
        拉宽回 1080px 的 Win32 陷阱。
        """
        if not self._ready or not hwnd:
            return False

        self.set_corner_preference(hwnd, True)

        # 补充 DWM 1px 客户区扩展以确保无边框状态下原生投影正常渲染
        try:
            margins = self._MARGINS(1, 1, 1, 1)
            self._dwmapi.DwmExtendFrameIntoClientArea(int(hwnd), ctypes.byref(margins))
        except Exception:
            pass

        def _resolve_min_size() -> tuple[int, int]:
            cur_min_w, cur_min_h = int(min_width), int(min_height)
            if min_size_provider is not None:
                try:
                    provided = min_size_provider()
                    if provided is not None:
                        cur_min_w, cur_min_h = int(provided[0]), int(provided[1])
                except Exception:
                    pass
            return max(int(cur_min_w), 1), max(int(cur_min_h), 1)

        def _install_subclass_on_ui() -> None:
            if hwnd in self._subclasses:
                return

            uid = self._subclass_id

            def _wndproc(
                cb_hwnd: int,
                msg: int,
                wparam: int,
                lparam: int,
                cb_uid: int,
                _ref_data: int,
            ) -> int:
                if msg == WM_NCCALCSIZE and wparam != 0:
                    # 返回 0 告诉 Windows 整块窗口均为客户区，彻底消除原生标题栏与厚边框；
                    # 若通过 Aero Snap / Win+Up 进入原生 WS_MAXIMIZE，则将客户区收敛至 rcWork 防 8px 外溢。
                    if self._user32.IsZoomed(cb_hwnd):
                        try:
                            rects = self._get_monitor_rects(cb_hwnd)
                            if rects is not None:
                                _, work = rects
                                rc_client = wintypes.RECT.from_address(lparam)
                                rc_client.left = work.x
                                rc_client.top = work.y
                                rc_client.right = work.right
                                rc_client.bottom = work.bottom
                        except Exception:
                            pass
                    return 0
                if msg == WM_GETMINMAXINFO and lparam:
                    res = self._comctl32.DefSubclassProc(cb_hwnd, msg, wparam, lparam)
                    try:
                        cur_min_w, cur_min_h = _resolve_min_size()
                        mmi = self._MINMAXINFO.from_address(lparam)
                        rects = self._get_monitor_rects(cb_hwnd)
                        if rects is not None:
                            mon, work = rects
                            mmi.ptMaxPosition.x = work.x - mon.x
                            mmi.ptMaxPosition.y = work.y - mon.y
                            mmi.ptMaxSize.x = work.width
                            mmi.ptMaxSize.y = work.height
                            mmi.ptMinTrackSize.x = min(cur_min_w, work.width)
                            mmi.ptMinTrackSize.y = min(cur_min_h, work.height)
                        else:
                            mmi.ptMinTrackSize.x = cur_min_w
                            mmi.ptMinTrackSize.y = cur_min_h
                    except Exception:
                        pass
                    return res
                if msg == WM_NCDESTROY:
                    entry = self._subclasses.pop(cb_hwnd, None)
                    if entry is not None:
                        try:
                            self._comctl32.RemoveWindowSubclass(cb_hwnd, entry[0], entry[1])
                        except Exception:
                            pass
                return self._comctl32.DefSubclassProc(cb_hwnd, msg, wparam, lparam)

            callback = self._SUBCLASSPROC(_wndproc)
            if not self._comctl32.SetWindowSubclass(int(hwnd), callback, uid, 0):
                logger.warning("安装无边框窗口子类化失败，已保留默认无边框样式。")
                return

            # 持久化引用防止 ctypes 回调被 GC 回收
            self._subclasses[int(hwnd)] = (callback, uid)
            style = int(self._user32.GetWindowLongW(int(hwnd), GWL_STYLE))
            desired = style | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX
            if desired != style:
                self._user32.SetWindowLongW(int(hwnd), GWL_STYLE, desired)
            self._user32.SetWindowPos(
                int(hwnd),
                0,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            )

        return self._invoke_on_ui_thread(window, _install_subclass_on_ui, wait=False)

    def set_topmost(self, hwnd: int, topmost: bool) -> bool:
        """切换窗口置顶态（不移动、不改尺寸、不抢占焦点）。"""
        if not self._ready or not hwnd:
            return False
        try:
            insert_after = HWND_TOPMOST if topmost else HWND_NOTOPMOST
            return bool(
                self._user32.SetWindowPos(
                    int(hwnd),
                    insert_after,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                )
            )
        except Exception:
            return False

    def begin_nc_action(self, hwnd: int, hit_test_code: int, window: Any) -> bool:
        """在 WinForms UI 线程释放鼠标捕获并投递 `WM_NCLBUTTONDOWN`，交由 OS 原生丝滑拖拽/缩放。"""
        if not self._ready or not hwnd:
            return False

        def _dispatch() -> None:
            self._user32.ReleaseCapture()
            self._user32.PostMessageW(int(hwnd), WM_NCLBUTTONDOWN, int(hit_test_code), 0)

        return self._invoke_on_ui_thread(window, _dispatch, wait=False)


# 原生本地文件选择框过滤器（零拷贝，仅返回本地磁盘路径）
_FILE_PICKER_FILTERS: dict[str, tuple[str, ...]] = {
    "video": (
        "视频文件 (*.mp4;*.m4v;*.webm;*.mov;*.mkv;*.ogg)",
        "所有文件 (*.*)",
    ),
    "pdf": (
        "PDF 文档 (*.pdf)",
        "所有文件 (*.*)",
    ),
    "subtitle": (
        "字幕文件 (*.srt;*.vtt)",
        "所有文件 (*.*)",
    ),
}


def _resolve_open_dialog_type() -> Any:
    """兼容 pywebview 5.x（`OPEN_DIALOG`）与新版（`FileDialog.OPEN`），无 GUI 环境兜底 10。"""
    try:
        import webview  # 延迟导入，避免纯单测环境强依赖 GUI 运行时

        file_dialog = getattr(webview, "FileDialog", None)
        open_enum = getattr(file_dialog, "OPEN", None)
        if open_enum is not None:
            return open_enum
        open_dialog = getattr(webview, "OPEN_DIALOG", None)
        if open_dialog is not None:
            return open_dialog
    except Exception:
        pass
    return 10


def _extract_dropped_paths(event: Any) -> list[str]:
    """从 pywebview `drop` 事件中安全提取零拷贝本地磁盘完整路径列表（`pywebviewFullPath`）。"""
    if not isinstance(event, dict):
        return []
    transfer = event.get("dataTransfer")
    if not isinstance(transfer, dict):
        return []
    files = transfer.get("files")
    if not isinstance(files, list):
        return []
    paths: list[str] = []
    for item in files:
        if not isinstance(item, dict):
            continue
        raw = str(item.get("pywebviewFullPath") or "").strip()
        if raw and raw not in paths:
            paths.append(raw)
    return paths


def _default_purify_window_factory(title: str, url: str, **kwargs: Any) -> Any:
    """默认净化学习窗工厂：延迟导入 pywebview，缺失时返回 None（绝不阻断主窗口）。"""
    try:
        import webview  # 延迟导入，纯单测环境通过注入 purify_factory 完全绕开
    except Exception:
        logger.warning("未安装 pywebview，无法创建净化学习窗。")
        return None
    return webview.create_window(title, url, **kwargs)


class WindowControlApi:
    """暴露给前端 `window.pywebview.api` 的无边框桌面窗口控制与原生选文件桥接器。

    注意：所有内部状态与生命周期方法一律以下划线 `_` 开头，确保 `pywebview` 仅向前端暴露
    契约 1.3 节约定的 17 个公开接口（7 个基础窗口控制 + 3 个贴边伴学 + 4 个单实例净化学习窗
    + 3 个外部软件无感并排与抓窗截屏）。
    """

    def __init__(
        self,
        *,
        window: Any = None,
        backend: Any = None,
        expected_title: str = WINDOW_TITLE,
        min_width: int = MIN_WIDTH,
        min_height: int = MIN_HEIGHT,
        default_width: int = WINDOW_WIDTH,
        default_height: int = WINDOW_HEIGHT,
        purify_factory: Callable[..., Any] | None = None,
    ) -> None:
        self._window = window
        self._backend = backend if backend is not None else _Win32WindowBackend()
        self._expected_title = expected_title
        self._min_width = int(min_width)
        self._min_height = int(min_height)
        self._default_width = int(default_width)
        self._default_height = int(default_height)
        self._hwnd: int | None = None
        self._maximized = False
        self._restore_rect: WindowRect | None = None
        self._lock = threading.RLock()

        # 贴边伴学条状态（契约 1.3 第 8~10 条）
        self._docked = False
        self._dock_side = "right"
        self._dock_width = DOCK_DEFAULT_WIDTH
        self._always_on_top = False
        self._pre_dock_rect: WindowRect | None = None
        self._pre_dock_maximized = False

        # 单实例净化学习窗状态（契约 1.3 第 11~14 条）
        self._purify_factory = purify_factory
        self._purify_window: Any = None
        self._purify_css = ""
        self._purify_url = ""
        self._purify_title = ""
        self._purify_resource_id: int | None = None

    def _attach_window(self, window: Any) -> None:
        with self._lock:
            self._window = window

    def _resolve_hwnd(self) -> int | None:
        if self._hwnd and self._backend.is_valid_hwnd(self._hwnd):
            return self._hwnd
        found = self._backend.find_hwnd(self._window, self._expected_title)
        if found:
            self._hwnd = int(found)
        return self._hwnd

    def _current_min_size(self) -> tuple[int, int]:
        """实时最小尺寸：正常模式 `(1080, 720)`，贴边模式 `(340, 520)`（供 Win32 子类化回调）。"""
        if self._docked:
            return DOCK_MIN_WIDTH, DOCK_MIN_HEIGHT
        return max(self._min_width, 1), max(self._min_height, 1)

    def _on_window_shown(self) -> None:
        """窗口首次显示后调用：绑定真实句柄并启用 Win11 原生圆角与零边框缩放。"""
        try:
            with self._lock:
                hwnd = self._resolve_hwnd()
                if hwnd:
                    self._backend.install_frameless_chrome(
                        hwnd,
                        self._window,
                        self._min_width,
                        self._min_height,
                        min_size_provider=self._current_min_size,
                    )
                    logger.info("无边框窗口原生增强已就绪（hwnd=%s）。", hwnd)
        except Exception as exc:
            logger.warning("无边框窗口 shown 后置增强异常，已忽略：%s", exc)

    def _on_files_dropped(self, event: Any) -> None:
        """原生 WebView2 文件拖放回调：把零拷贝磁盘完整路径广播给前端 `ai-study-file-drop`。"""
        paths = _extract_dropped_paths(event)
        if not paths:
            return
        with self._lock:
            window = self._window
        if window is None or not hasattr(window, "evaluate_js"):
            return
        payload = json.dumps({"paths": paths}, ensure_ascii=False)
        script = (
            "window.dispatchEvent(new CustomEvent('ai-study-file-drop', "
            f"{{ detail: {payload} }}));"
        )
        try:
            window.evaluate_js(script)
        except Exception as exc:
            logger.debug("广播拖放文件路径事件失败：%s", exc)

    def _on_window_loaded(self) -> None:
        """页面加载完毕后挂载原生文件拖放监听，使 WebView2 解析 `CoreWebView2File.Path`。"""
        with self._lock:
            window = self._window
        if window is None:
            return
        dom = getattr(window, "dom", None)
        doc = getattr(dom, "document", None) if dom is not None else None
        events = getattr(doc, "events", None) if doc is not None else None
        if events is None:
            return
        try:
            from webview.dom import DOMEventHandler  # 延迟导入，纯单测环境无 GUI 依赖

            events.drop += DOMEventHandler(
                self._on_files_dropped,
                prevent_default=True,
                stop_propagation=False,
            )
            logger.info("已启用桌面壳零拷贝文件拖放路径解析。")
        except Exception as exc:
            logger.debug("注册桌面壳文件拖放监听失败，已静默降级：%s", exc)

    def _read_current_rect(self, hwnd: int | None) -> WindowRect | None:
        if hwnd:
            rect = self._backend.get_window_rect(hwnd)
            if rect is not None and rect.is_valid():
                return rect
        if self._window is not None:
            try:
                rect = WindowRect(
                    x=int(self._window.x),
                    y=int(self._window.y),
                    width=int(self._window.width),
                    height=int(self._window.height),
                )
                if rect.is_valid():
                    return rect
            except Exception:
                pass
        return None

    def _notify_frontend_state(self) -> None:
        """窗口状态变化时广播全部 5 个字段（最大化 / 贴边 / 贴边方向 / 置顶）。"""
        if self._window is None or not hasattr(self._window, "evaluate_js"):
            return
        payload = json.dumps(
            {
                "frameless": True,
                "maximized": bool(self._maximized),
                "docked": bool(self._docked),
                "dock_side": str(self._dock_side),
                "always_on_top": bool(self._always_on_top),
            }
        )
        script = (
            "window.dispatchEvent(new CustomEvent('ai-study-window-state', "
            f"{{ detail: {payload} }}));"
        )
        try:
            self._window.evaluate_js(script)
        except Exception:
            pass

    def get_state(self) -> dict[str, Any]:
        """返回当前桌面壳状态（向后兼容地扩展贴边与置顶字段）。"""
        with self._lock:
            hwnd = self._resolve_hwnd()
            zoomed = bool(hwnd and self._backend.is_zoomed(hwnd))
            if self._maximized and not zoomed and hwnd and not self._docked:
                current = self._backend.get_window_rect(hwnd)
                work_area = self._backend.get_monitor_work_area(hwnd)
                if (
                    current is not None
                    and work_area is not None
                    and not rects_roughly_equal(current, work_area)
                ):
                    # 若用户已通过快捷键或贴边改变了窗口尺寸，则自动同步退出最大化标记
                    self._maximized = False
                    self._backend.set_corner_preference(hwnd, True)
            return {
                "frameless": True,
                "maximized": bool(self._maximized or zoomed),
                "docked": bool(self._docked),
                "dock_side": str(self._dock_side),
                "always_on_top": bool(self._always_on_top),
            }

    def minimize(self) -> bool:
        """最小化无边框桌面窗口。"""
        with self._lock:
            hwnd = self._resolve_hwnd()
            return bool(self._backend.minimize_window(hwnd, self._window))

    def toggle_maximize(self) -> dict[str, bool]:
        """工作区最大化 / 还原切换：严格基于显示器 `rcWork` 物理像素定位，绝不遮挡 Windows 任务栏。

        若当前处于贴边伴学态，先平滑退出贴边态（取消置顶、还原大窗尺寸）再切换最大化，防状态冲突。
        """
        with self._lock:
            if self._docked:
                self.exit_dock_mode()
            hwnd = self._resolve_hwnd()
            zoomed = bool(hwnd and self._backend.is_zoomed(hwnd))

            if self._maximized or zoomed:
                if zoomed and hwnd:
                    self._backend.restore_native_zoom(hwnd)
                work_area = self._backend.get_monitor_work_area(hwnd) if hwnd else None
                if hwnd and work_area is not None:
                    target = clamp_restore_rect(
                        self._restore_rect,
                        work_area,
                        default_width=self._default_width,
                        default_height=self._default_height,
                        min_width=self._min_width,
                        min_height=self._min_height,
                    )
                    self._backend.set_window_rect(hwnd, target)
                    self._backend.set_corner_preference(hwnd, True)
                elif self._window is not None:
                    if hasattr(self._window, "restore"):
                        try:
                            self._window.restore()
                        except Exception:
                            pass
                    if self._restore_rect is not None:
                        try:
                            self._window.move(self._restore_rect.x, self._restore_rect.y)
                            self._window.resize(self._restore_rect.width, self._restore_rect.height)
                        except Exception:
                            pass
                self._maximized = False
                return {"maximized": False}

            current_rect = self._read_current_rect(hwnd)
            if current_rect is not None:
                self._restore_rect = current_rect

            work_area = self._backend.get_monitor_work_area(hwnd) if hwnd else None
            if hwnd and work_area is not None:
                if self._backend.set_window_rect(hwnd, work_area):
                    self._backend.set_corner_preference(hwnd, False)
                    self._maximized = True
            elif self._window is not None and hasattr(self._window, "maximize"):
                try:
                    self._window.maximize()
                    self._maximized = True
                except Exception:
                    pass

            return {"maximized": self._maximized}

    def start_drag(self) -> bool:
        """零延迟原生拖动窗口；若当前处于最大化态，先平滑还原至指针位置再无缝接管拖动。"""
        with self._lock:
            hwnd = self._resolve_hwnd()
            if not hwnd:
                return False

            zoomed = bool(self._backend.is_zoomed(hwnd))
            if self._maximized or zoomed:
                work_area = self._backend.get_monitor_work_area(hwnd)
                cursor = self._backend.get_cursor_pos()
                if work_area is None or cursor is None:
                    return False
                current_rect = self._read_current_rect(hwnd) or work_area
                drag_rect = compute_drag_restore_rect(
                    cursor[0],
                    cursor[1],
                    current_rect,
                    self._restore_rect,
                    work_area,
                    default_width=self._default_width,
                    default_height=self._default_height,
                    min_width=self._min_width,
                    min_height=self._min_height,
                )
                if zoomed:
                    self._backend.restore_native_zoom(hwnd)
                if not self._backend.set_window_rect(hwnd, drag_rect):
                    return False
                self._backend.set_corner_preference(hwnd, True)
                self._maximized = False
                started = bool(self._backend.begin_nc_action(hwnd, HTCAPTION, self._window))
                threading.Thread(target=self._notify_frontend_state, daemon=True).start()
                return started

            return bool(self._backend.begin_nc_action(hwnd, HTCAPTION, self._window))

    def start_resize(self, edge: str) -> bool:
        """在非最大化状态下触发操作系统原生八向边缘缩放（`n/s/e/w/ne/nw/se/sw`）。"""
        ht_code = resolve_resize_hittest(edge)
        if ht_code is None:
            return False
        with self._lock:
            hwnd = self._resolve_hwnd()
            if not hwnd:
                return False
            if self._maximized or self._backend.is_zoomed(hwnd):
                return False
            return bool(self._backend.begin_nc_action(hwnd, ht_code, self._window))

    def close(self) -> bool:
        """优雅关闭桌面窗口并触发既有 `finally` 后台服务进程树清理链路。

        关闭主窗前先销毁存活的净化学习子窗，绝不留孤儿窗口。
        """
        self.close_purify_window()
        with self._lock:
            window = self._window
        if window is None:
            return False
        try:
            window.destroy()
            return True
        except Exception as exc:
            logger.warning("关闭窗口失败：%s", exc)
            return False

    # ---------------- 贴边伴学条（契约 1.3 节第 8~10 条） ----------------

    def enter_dock_mode(
        self,
        width: int = DOCK_DEFAULT_WIDTH,
        side: str = "right",
        always_on_top: bool = True,
    ) -> dict[str, Any]:
        """进入贴边伴学态：贴紧 `rcWork` 左右边缘、按需置顶，并收紧最小尺寸为 340x520。"""
        with self._lock:
            hwnd = self._resolve_hwnd()
            work_area = self._backend.get_monitor_work_area(hwnd) if hwnd else None
            if not hwnd or work_area is None:
                logger.info("当前环境无法获取显示器工作区，已跳过贴边伴学模式。")
                return self.get_state()

            if not self._docked:
                # 仅首次由正常态进入贴边态时记录原大窗坐标 / 最大化态，避免左右切边覆盖
                self._pre_dock_rect = self._read_current_rect(hwnd)
                self._pre_dock_maximized = bool(
                    self._maximized or self._backend.is_zoomed(hwnd)
                )

            if self._maximized or self._backend.is_zoomed(hwnd):
                if self._backend.is_zoomed(hwnd):
                    self._backend.restore_native_zoom(hwnd)
                self._maximized = False

            dock_rect = compute_dock_rect(work_area, width=width, side=side)
            self._docked = True
            self._dock_side = "left" if str(side or "").strip().lower() == "left" else "right"
            self._dock_width = int(dock_rect.width)
            self._always_on_top = bool(always_on_top)

            self._backend.set_window_rect(hwnd, dock_rect)
            self._backend.set_topmost(hwnd, self._always_on_top)
            self._backend.set_corner_preference(hwnd, True)
            self._notify_frontend_state()
            return self.get_state()

    def exit_dock_mode(self) -> dict[str, Any]:
        """退出贴边伴学态：取消置顶并精准还原进入前的大窗坐标 / 最大化态。"""
        with self._lock:
            if not self._docked:
                return self.get_state()

            hwnd = self._resolve_hwnd()
            if hwnd:
                self._backend.set_topmost(hwnd, False)
            self._docked = False
            self._always_on_top = False

            work_area = self._backend.get_monitor_work_area(hwnd) if hwnd else None
            if hwnd and work_area is not None:
                if self._pre_dock_maximized:
                    if self._backend.set_window_rect(hwnd, work_area):
                        self._backend.set_corner_preference(hwnd, False)
                        self._maximized = True
                else:
                    target = clamp_restore_rect(
                        self._pre_dock_rect,
                        work_area,
                        default_width=self._default_width,
                        default_height=self._default_height,
                        min_width=self._min_width,
                        min_height=self._min_height,
                    )
                    if self._backend.set_window_rect(hwnd, target):
                        self._backend.set_corner_preference(hwnd, True)
                        self._maximized = False

            self._pre_dock_rect = None
            self._pre_dock_maximized = False
            self._notify_frontend_state()
            return self.get_state()

    def set_always_on_top(self, enabled: bool) -> dict[str, Any]:
        """独立切换窗口置顶态（不依赖贴边模式），并通知前端刷新图钉图标。"""
        with self._lock:
            hwnd = self._resolve_hwnd()
            if hwnd:
                self._backend.set_topmost(hwnd, bool(enabled))
            self._always_on_top = bool(enabled)
            self._notify_frontend_state()
            return self.get_state()

    # ---------------- 单实例 WebView2 净化学习窗（契约 1.3 节第 11~14 条） ----------------

    def _purify_alive(self) -> bool:
        """判断净化子窗是否仍存活（`events.closed` 未触发且窗口未被销毁）。"""
        window = self._purify_window
        if window is None:
            return False
        if bool(getattr(window, "destroyed", False)):
            self._purify_window = None
            return False
        return True

    def _purify_display_title(self) -> str:
        return f"{self._purify_title or '净化学习窗'} · {PURIFY_WINDOW_TITLE_SUFFIX}"

    def _purify_eval(self, script: str) -> None:
        window = self._purify_window
        if window is None or not hasattr(window, "evaluate_js"):
            return
        try:
            window.evaluate_js(script)
        except Exception as exc:
            logger.debug("净化学习窗注入 CSS 失败：%s", exc)

    def _purify_focus(self, window: Any) -> None:
        """尽力把净化子窗带到前台（不同 pywebview 版本能力不同，失败静默忽略）。"""
        for attr in ("restore", "bring_to_front"):
            action = getattr(window, attr, None)
            if callable(action):
                try:
                    action()
                    return
                except Exception:
                    continue

    def _on_purify_loaded(self, *_args: Any) -> None:
        """页面每次加载完成（含用户跳集 / 站内跳转）后自动重注入最新净化 CSS。"""
        if not self._purify_alive():
            return
        self._purify_eval(build_purify_inject_js(self._purify_css))

    def _on_purify_closed(self, *_args: Any) -> None:
        """净化子窗被用户关闭时自动清理句柄，主窗与贴边态不受影响。"""
        with self._lock:
            self._purify_window = None

    def _bind_purify_events(self, window: Any) -> None:
        events = getattr(window, "events", None)
        if events is None:
            return
        for name, handler in (
            ("loaded", self._on_purify_loaded),
            ("closed", self._on_purify_closed),
        ):
            event = getattr(events, name, None)
            if event is None:
                continue
            try:
                event += handler
            except Exception as exc:
                logger.debug("绑定净化学习窗 %s 事件失败：%s", name, exc)

    def _purify_work_area(self, hwnd: int | None) -> WindowRect:
        work_area = self._backend.get_monitor_work_area(hwnd) if hwnd else None
        if work_area is not None:
            return work_area
        return WindowRect(0, 0, self._default_width, self._default_height)

    def open_purify_window(
        self,
        url: str,
        title: str = "",
        purify_css: str = "",
        resource_id: int | None = None,
        align_with_dock: bool = False,
    ) -> dict[str, Any]:
        """打开 / 复用唯一净化学习窗（共享持久化登录态，一次登录永久记住）。"""
        with self._lock:
            try:
                valid_url = validate_purify_url(url)
            except ValueError as exc:
                return {
                    "ok": False,
                    "open": False,
                    "url": "",
                    "title": "",
                    "purify_enabled": False,
                    "resource_id": None,
                    "error": str(exc),
                }

            if align_with_dock and not self._docked:
                self.enter_dock_mode(
                    width=DOCK_DEFAULT_WIDTH,
                    side="right",
                    always_on_top=True,
                )

            self._purify_css = str(purify_css or "")
            self._purify_url = valid_url
            self._purify_title = str(title or "")
            self._purify_resource_id = int(resource_id) if resource_id is not None else None
            purify_enabled = bool(self._purify_css.strip())

            if self._purify_alive():
                existing = self._purify_window
                try:
                    existing.load_url(valid_url)
                except Exception as exc:
                    logger.debug("净化学习窗跳转失败，保留当前页面：%s", exc)
                self._purify_eval(build_purify_inject_js(self._purify_css))
                self._purify_focus(existing)
                return {
                    "ok": True,
                    "open": True,
                    "url": valid_url,
                    "title": self._purify_display_title(),
                    "purify_enabled": purify_enabled,
                    "resource_id": self._purify_resource_id,
                    "error": "",
                }

            hwnd = self._resolve_hwnd()
            rect = compute_purify_window_rect(
                self._purify_work_area(hwnd),
                docked=self._docked,
                dock_side=self._dock_side,
                dock_width=self._dock_width,
            )
            factory = self._purify_factory or _default_purify_window_factory
            try:
                created = factory(
                    self._purify_display_title(),
                    valid_url,
                    width=int(rect.width),
                    height=int(rect.height),
                    x=int(rect.x),
                    y=int(rect.y),
                    resizable=True,
                    frameless=False,
                    easy_drag=False,
                    text_select=True,
                )
            except Exception as exc:
                logger.warning("创建净化学习窗失败：%s", exc)
                return {
                    "ok": False,
                    "open": False,
                    "url": valid_url,
                    "title": self._purify_display_title(),
                    "purify_enabled": purify_enabled,
                    "resource_id": self._purify_resource_id,
                    "error": "净化学习窗打开失败，请稍后重试，或改用浏览器标签页打开。",
                }

            if created is None:
                return {
                    "ok": False,
                    "open": False,
                    "url": valid_url,
                    "title": self._purify_display_title(),
                    "purify_enabled": purify_enabled,
                    "resource_id": self._purify_resource_id,
                    "error": "当前环境未安装 WebView2 运行时，暂时无法打开净化学习窗，可改用浏览器标签页打开。",
                }

            self._purify_window = created
            self._bind_purify_events(created)
            return {
                "ok": True,
                "open": True,
                "url": valid_url,
                "title": self._purify_display_title(),
                "purify_enabled": purify_enabled,
                "resource_id": self._purify_resource_id,
                "error": "",
            }

    def apply_purify_css(self, css: str) -> dict[str, Any]:
        """热更新净化 CSS（无需刷新视频）；传空串即刻还原原页面。"""
        with self._lock:
            self._purify_css = str(css or "")
            alive = self._purify_alive()
            if alive:
                self._purify_eval(build_purify_inject_js(self._purify_css))
            return {
                "ok": True,
                "open": bool(alive),
                "purify_enabled": bool(self._purify_css.strip()),
            }

    def close_purify_window(self) -> dict[str, Any]:
        """销毁存活的净化子窗并清空引用（主窗关闭前自动调用，绝不留孤儿窗口）。"""
        with self._lock:
            window = self._purify_window
            self._purify_window = None
        if window is not None:
            try:
                window.destroy()
            except Exception as exc:
                logger.debug("销毁净化学习窗失败（可能已被关闭）：%s", exc)
        return {"ok": True, "open": False}

    def get_purify_window_state(self) -> dict[str, Any]:
        """返回净化学习窗实时状态（存活时尽力读取用户跳集后的最新真实 URL）。"""
        with self._lock:
            alive = self._purify_alive()
            if not alive:
                return {
                    "open": False,
                    "url": "",
                    "title": "",
                    "purify_enabled": bool(self._purify_css.strip()),
                    "resource_id": None,
                }

            latest_url = self._purify_url
            try:
                current = self._purify_window.get_current_url()
                if isinstance(current, str) and current.strip():
                    latest_url = current.strip()
            except Exception:
                pass
            return {
                "open": True,
                "url": latest_url,
                "title": self._purify_display_title(),
                "purify_enabled": bool(self._purify_css.strip()),
                "resource_id": self._purify_resource_id,
            }

    # ---------------- 外部软件无感并排与抓窗截屏（契约 1.3 节第 15~17 条） ----------------

    def list_external_windows(self) -> list[dict[str, Any]]:
        """枚举当前可绑定的外部学习软件窗口（已过滤系统壳窗口 / 自身窗口 / 极小浮窗）。"""
        try:
            raw_entries = self._backend.enumerate_top_level_windows()
        except Exception as exc:
            logger.warning("枚举外部软件窗口失败，已返回空列表：%s", exc)
            return []
        return filter_external_window_entries(raw_entries, own_pid=os.getpid())

    def snap_external_window(
        self,
        target_hwnd: int,
        dock_side: str = "right",
        dock_width: int = DOCK_DEFAULT_WIDTH,
    ) -> dict[str, Any]:
        """把外部软件一键无感并排到伴学条另一侧（不硬嵌入、不跨进程 SetParent、不改其内部按键）。"""
        with self._lock:
            try:
                hwnd = int(target_hwnd)
            except (TypeError, ValueError):
                hwnd = 0
            if hwnd <= 0:
                return {
                    "ok": False,
                    "target_hwnd": 0,
                    "dock_state": self.get_state(),
                    "error": "请先选择一个要并排的外部软件窗口。",
                }

            try:
                alive = bool(self._backend.is_valid_hwnd(hwnd))
            except Exception:
                alive = False
            if not alive:
                return {
                    "ok": False,
                    "target_hwnd": hwnd,
                    "dock_state": self.get_state(),
                    "error": WINDOW_CLOSED_DETAIL,
                }

            normalized_side = "left" if str(dock_side or "").strip().lower() == "left" else "right"
            try:
                requested_width = int(dock_width)
            except (TypeError, ValueError):
                requested_width = DOCK_DEFAULT_WIDTH
            requested_width = min(max(requested_width, DOCK_MIN_WIDTH), DOCK_MAX_WIDTH)

            if (not self._docked) or self._dock_side != normalized_side:
                self.enter_dock_mode(
                    width=requested_width,
                    side=normalized_side,
                    always_on_top=True,
                )

            main_hwnd = self._resolve_hwnd()
            work_area = self._backend.get_monitor_work_area(main_hwnd) if main_hwnd else None
            if work_area is None:
                return {
                    "ok": False,
                    "target_hwnd": hwnd,
                    "dock_state": self.get_state(),
                    "error": "当前环境无法获取显示器工作区，暂时无法自动并排，请手动把窗口拖到伴学条旁边。",
                }

            ext_rect = compute_external_snap_rect(
                work_area,
                dock_side=self._dock_side,
                dock_width=self._dock_width,
            )
            try:
                ok, message = self._backend.snap_target_hwnd(hwnd, ext_rect)
            except Exception as exc:
                logger.warning("自动并排外部软件失败：%s", exc)
                ok, message = False, SNAP_FAILED_DETAIL

            return {
                "ok": bool(ok),
                "target_hwnd": hwnd,
                "dock_state": self.get_state(),
                "error": "" if ok else (message or SNAP_FAILED_DETAIL),
            }

    def capture_external_window(self, target_hwnd: int) -> dict[str, Any]:
        """抓取外部软件当前画面并返回低 Token JPEG Data URL（内置纯黑防截屏拦截，绝不崩溃）。"""
        with self._lock:
            try:
                hwnd = int(target_hwnd)
            except (TypeError, ValueError):
                hwnd = 0

            def _fail(message: str) -> dict[str, Any]:
                return {
                    "ok": False,
                    "target_hwnd": hwnd,
                    "black_screen_blocked": False,
                    "data_url": "",
                    "width": 0,
                    "height": 0,
                    "size_kb": 0,
                    "error": message,
                }

            if hwnd <= 0:
                return _fail("请先选择一个要抓图的外部软件窗口。")

            try:
                alive = bool(self._backend.is_valid_hwnd(hwnd))
            except Exception:
                alive = False
            if not alive:
                return _fail(WINDOW_CLOSED_DETAIL)

            try:
                iconic = bool(self._backend.is_iconic(hwnd))
            except Exception:
                iconic = False
            if iconic:
                return _fail(WINDOW_MINIMIZED_DETAIL)

            rect = self._backend.get_window_rect(hwnd)
            if rect is None or not rect.is_valid():
                return _fail(CAPTURE_UNREADABLE_DETAIL)

            work_area = self._backend.get_monitor_work_area(hwnd)
            target_rect = rect if work_area is None else clip_rect_to_work_area(rect, work_area)
            if target_rect is None:
                return _fail("目标软件当前不在可见屏幕范围内，请先把它拖回屏幕内再抓图。")

            img = self._backend.grab_rect_image(target_rect)
            if img is None:
                return _fail(CAPTURE_UNREADABLE_DETAIL)

            encoded = encode_captured_pil_image(img)
            return {"target_hwnd": hwnd, **encoded}

    def pick_local_file(self, kind: str = "video") -> dict[str, Any]:
        """调用操作系统原生文件选择框并返回本地磁盘绝对路径（零拷贝，绝不复制原文件）。

        参数 `kind` 支持 `"video"` / `"pdf"` / `"subtitle"`；用户取消或异常时安全返回 `{"path": None}`。
        """
        with self._lock:
            window = self._window
        if window is None or not hasattr(window, "create_file_dialog"):
            return {"path": None}

        normalized_kind = str(kind or "video").strip().lower()
        file_types = _FILE_PICKER_FILTERS.get(normalized_kind, _FILE_PICKER_FILTERS["video"])
        dialog_type = _resolve_open_dialog_type()

        try:
            selected = window.create_file_dialog(
                dialog_type,
                allow_multiple=False,
                file_types=file_types,
            )
        except Exception as exc:
            logger.warning("打开原生文件选择框失败（kind=%s）：%s", normalized_kind, exc)
            return {"path": None}

        if not selected:
            return {"path": None}
        if isinstance(selected, (list, tuple)):
            first = selected[0] if len(selected) > 0 else ""
            picked = str(first).strip() if first else ""
        else:
            picked = str(selected).strip()
        return {"path": picked or None}


def _enable_downloads(webview_module) -> None:
    """放行 WebView2 的文件下载。

    设置中心「一键导出 JSON 备份」是 fetch -> Blob -> `<a download>` 的静默下载，
    WebView2 默认会拦截。这里在 start 之前开启；旧版 pywebview 没有该设置时静默跳过。
    """
    try:
        webview_module.settings["ALLOW_DOWNLOADS"] = True
        logger.info("已开启 WebView2 文件下载放行（ALLOW_DOWNLOADS）。")
    except Exception as exc:
        logger.info("当前 pywebview 版本不支持下载放行设置，已跳过：%s", exc)


def _run_pywebview(port: int) -> None:
    """用 WebView2 创建原生无边框窗口；pywebview 缺失或初始化失败时抛异常交给降级逻辑。"""
    try:
        import webview  # 延迟导入：没装也不影响降级
    except ImportError as exc:
        raise LauncherError("未安装 pywebview，准备降级为 Edge/Chrome 应用窗口。") from exc

    storage_path = _runtime_dir() / "webview"
    storage_path.mkdir(parents=True, exist_ok=True)

    logger.info("尝试创建 pywebview / WebView2 原生无边框窗口...")
    window_api = WindowControlApi(expected_title=WINDOW_TITLE)
    window = webview.create_window(
        WINDOW_TITLE,
        f"http://127.0.0.1:{port}",
        width=WINDOW_WIDTH,
        height=WINDOW_HEIGHT,
        min_size=(MIN_WIDTH, MIN_HEIGHT),
        resizable=True,
        frameless=True,
        easy_drag=False,
        shadow=True,
        text_select=True,
        js_api=window_api,
        # 与默认「晨光手账」底色一致，避免窗口打开瞬间黑屏闪烁
        background_color="#FAF6EF",
    )
    window_api._attach_window(window)
    try:
        window.events.shown += window_api._on_window_shown
        window.events.loaded += window_api._on_window_loaded
    except Exception as exc:
        logger.warning("注册无边框窗口事件失败，已降级忽略：%s", exc)

    _enable_downloads(webview)
    try:
        # 强制 EdgeChromium：默认的 MSHTML 太老，跑不动现代前端
        webview.start(gui="edgechromium", private_mode=False, storage_path=str(storage_path), debug=False)
    except TypeError:
        # 兼容个别 pywebview 小版本不支持 storage_path 的情况
        webview.start(gui="edgechromium", private_mode=False, debug=False)
    except Exception:
        # 启动失败时尽量销毁半成品窗口，避免留下一个空白白框
        try:
            for win in list(getattr(webview, "windows", []) or []):
                win.destroy()
        except Exception:
            pass
        raise


# --------------------------------------------------------------------------------------
# 七、窗口方案 B：Edge / Chrome 的 --app 独立应用窗口
# --------------------------------------------------------------------------------------

def _browser_candidates() -> list[Path]:
    candidates: list[Path] = []
    if IS_WINDOWS:
        for env_name in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData"):
            base = os.environ.get(env_name)
            if not base:
                continue
            candidates.extend(
                [
                    Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe",
                    Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe",
                ]
            )
    else:
        candidates.extend(
            [
                Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
                Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
                Path("/usr/bin/microsoft-edge"),
                Path("/usr/bin/google-chrome"),
                Path("/usr/bin/chromium"),
                Path("/usr/bin/chromium-browser"),
            ]
        )
    return candidates


def find_browser() -> str | None:
    """找到可用的 Edge/Chrome 可执行文件。"""
    for path in _browser_candidates():
        if path.is_file():
            return str(path)
    for name in ("msedge", "chrome", "google-chrome", "chromium", "chromium-browser"):
        found = shutil.which(name)
        if found:
            return found
    return None


def browser_app_command(browser: str, port: int, profile_dir: Path) -> list[str]:
    """构造 Edge/Chrome 的独立应用窗口命令（无地址栏、无标签页）。"""
    return [
        browser,
        f"--app=http://127.0.0.1:{port}",
        f"--window-size={WINDOW_WIDTH},{WINDOW_HEIGHT}",
        f"--user-data-dir={profile_dir}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
        "--disable-features=Translate",
    ]


def _profile_is_locked(profile_dir: Path) -> bool:
    """判断 Edge/Chrome 的 Profile 是否被正在运行的窗口占用。

    Chromium 系浏览器会在 Profile 根目录留下 SingletonLock / lockfile 之类的标记；
    另外做一次写探针，确保目录本身可写（只读目录也要回退临时 Profile）。
    """
    for name in ("SingletonLock", "SingletonCookie", "lockfile", "LOCK"):
        try:
            if os.path.lexists(profile_dir / name):
                return True
        except OSError:
            return True

    probe = profile_dir / ".ai_study_write_test"
    try:
        with probe.open("a", encoding="utf-8") as handle:
            handle.write("")
        probe.unlink(missing_ok=True)
    except OSError:
        return True
    return False


def _resolve_browser_profile() -> tuple[Path, bool]:
    """优先使用持久化 Profile（记住窗口位置/大小），被占用或不可写时回退临时目录。"""
    persistent = _runtime_dir() / "edge_app_profile"
    try:
        persistent.mkdir(parents=True, exist_ok=True)
        if not _profile_is_locked(persistent):
            return persistent, True
        logger.info("Edge Profile 正被其它窗口占用，本次改用临时 Profile。")
    except OSError as exc:
        logger.warning("持久化 Edge Profile 不可用（%s），本次改用临时 Profile。", exc)
    return Path(tempfile.mkdtemp(prefix="ai-study-window-")), False


def _run_browser_app(port: int) -> None:
    """降级方案：用 Edge/Chrome 的 --app 模式开一个独立窗口，并一直守到它关闭。"""
    browser = find_browser()
    if not browser:
        raise LauncherError(
            "无法创建独立桌面窗口：本机既没有可用的 pywebview/WebView2，也没有找到 Edge 或 Chrome。\n\n"
            "请安装 Microsoft Edge（Windows 自带）后重试，或在终端执行：\n"
            "  pip install pywebview\n\n"
            "为避免退回普通浏览器标签页，本次启动已停止。"
        )

    profile_dir, persistent_profile = _resolve_browser_profile()
    logger.info(
        "浏览器 Profile：%s（%s）",
        profile_dir,
        "持久化，可记住窗口位置与大小" if persistent_profile else "临时，退出后清理",
    )
    command = browser_app_command(browser, port, profile_dir)
    logger.info("降级启动浏览器应用窗口：%s", " ".join(command))

    proc = None
    try:
        proc = subprocess.Popen(
            command,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
        # 给浏览器 1.2 秒；如果它立刻退出，说明窗口没起来，要明确报错
        time.sleep(1.2)
        early_code = proc.poll()
        if early_code is not None:
            raise LauncherError(
                f"独立窗口没有成功打开（浏览器退出码 {early_code}）。\n"
                f"请确认 Edge/Chrome 可以正常启动，或安装 WebView2 后重试。"
            )
        proc.wait()
    finally:
        if proc is not None and proc.poll() is None:
            _terminate_process_tree(proc)
        # 持久化 Profile 必须保留，才能记住下次的窗口位置；临时 Profile 才清理
        if not persistent_profile:
            shutil.rmtree(profile_dir, ignore_errors=True)


# --------------------------------------------------------------------------------------
# 八、主流程
# --------------------------------------------------------------------------------------

def _parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=f"{APP_NAME} 独立桌面窗口启动器")
    parser.add_argument("--console", action="store_true", help="保留控制台并输出日志，用于调试")
    parser.add_argument("--port", type=int, default=0, help="指定端口（默认自动选择 8501 或空闲端口）")
    parser.add_argument("--smoke-test", action="store_true", help=argparse.SUPPRESS)
    return parser.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)
    console = bool(args.console or args.smoke_test)
    _setup_logging(console)

    logger.info("=" * 72)
    logger.info("%s 桌面启动器启动（console=%s，品牌真源=%s）", APP_NAME, console, BRAND_FILE)

    proc: subprocess.Popen | None = None
    log_handle = None

    try:
        for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
            sig = getattr(signal, sig_name, None)
            if sig is not None:
                try:
                    signal.signal(sig, _raise_keyboard_interrupt)
                except (ValueError, OSError):
                    pass

        preferred = args.port if args.port else PREFERRED_PORT
        port = _choose_port(preferred)
        logger.info("使用本地端口：%s", port)

        proc, log_handle = _start_backend(port, console)
        globals()["_ACTIVE_PROC"] = proc
        atexit.register(_cleanup_active_proc)

        _wait_for_health(port, proc, STARTUP_TIMEOUT)
        logger.info("后端健康检查通过：http://127.0.0.1:%s%s", port, HEALTH_PATH)

        if args.smoke_test:
            print(f"SMOKE TEST OK port={port}")
            logger.info("SMOKE TEST OK（仅验证服务与清理，不打开窗口）")
            return 0

        try:
            _run_pywebview(port)
            logger.info("pywebview 窗口已关闭。")
        except Exception as exc:
            logger.warning("pywebview 不可用或初始化失败，降级为 Edge/Chrome 应用窗口：%s", exc)
            _run_browser_app(port)
            logger.info("浏览器应用窗口已关闭。")
        return 0

    except KeyboardInterrupt:
        logger.info("收到中断信号，准备退出。")
        return 0
    except LauncherError as exc:
        logger.error("启动失败：%s", exc)
        _show_error(f"{APP_NAME} 启动失败", str(exc), console)
        return 1
    except Exception as exc:  # 兜底：任何未预期异常都要落日志 + 提示，不能静默消失
        logger.exception("启动器出现未预期异常")
        _show_error(
            f"{APP_NAME} 启动失败",
            f"{type(exc).__name__}: {exc}\n\n完整日志：{LOG_PATH}",
            console,
        )
        return 1
    finally:
        _cleanup_active_proc()
        if log_handle is not None:
            try:
                log_handle.close()
            except Exception:
                pass
        logger.info("后台服务已停止，启动器退出。")
        logger.info("=" * 72)


if __name__ == "__main__":
    sys.exit(main())
