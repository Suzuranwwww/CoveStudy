"""AI Study Core · 方案 B 双门禁巡检、行号雷达与基线封存工具 (brain_audit_tool.py)

适用架构：React + TypeScript 前端 + FastAPI 后端 + PyWebView 桌面壳（方案 B）。

用法（在项目根目录下运行）：
  & "app\\.venv\\Scripts\\python.exe" "docs/scripts/brain_audit_tool.py" status
  & "app\\.venv\\Scripts\\python.exe" "docs/scripts/brain_audit_tool.py" verify
  & "app\\.venv\\Scripts\\python.exe" "docs/scripts/brain_audit_tool.py" map [relative_file]
  & "app\\.venv\\Scripts\\python.exe" "docs/scripts/brain_audit_tool.py" seal --tag <new_tag>

四个子命令：
  status  方案 B 核心资产（品牌配置 / 桌面壳 / 后端 .py / 前端 src）与黄金基线的行数、哈希与差异。
  verify  执行红线 N-03 四联门禁：
          ① 静态红线扫描（GBK+CRLF、零盘符硬编码、零旧品牌残留、品牌 JSON 合法）
          ② 后端自动化测试（pytest，临时隔离库）
          ③ 前端类型检查与生产构建（tsc --noEmit + npm run build）
          ④ 桌面壳隔离冒烟测试（--smoke-test，验证亚秒级拉起、/api/health 与进程清理）
          全程前后核对真实 data/ai_study.db 指纹，确保零污染。
  map     打印核心源码的函数 / 路由 / 组件行号索引，方便精准定位。
  seal    把当前方案 B 核心源码快照封存为新的黄金基线，并更新 CURRENT_GOLDEN_BASELINE.txt。
"""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import os
import re
import shutil
import socket
import subprocess
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Callable

# --------------------------------------------------------------------------------------
# 一、路径与巡检清单（全部基于 __file__ 相对解析，零硬编码盘符 —— 红线 N-01）
# --------------------------------------------------------------------------------------

ROOT_DIR = Path(__file__).resolve().parents[2]
APP_DIR = ROOT_DIR / "app"
BACKEND_DIR = APP_DIR / "backend"
FRONTEND_DIR = APP_DIR / "frontend"
FRONTEND_SRC_DIR = FRONTEND_DIR / "src"
LEGACY_SRC_DIR = APP_DIR / "src"  # 已退役旧目录；若存在则做只读保护
CONFIG_DIR = APP_DIR / "config"
DATA_DIR = APP_DIR / "data"
BRAND_FILE = CONFIG_DIR / "app_brand.json"
LAUNCHER_FILE = APP_DIR / "desktop_launcher.py"
BAT_FILE = APP_DIR / "start_app.bat"
DIST_INDEX = FRONTEND_DIR / "dist" / "index.html"

BACKUPS_DIR = ROOT_DIR / "docs" / "backups"
CURRENT_TAG_FILE = BACKUPS_DIR / "CURRENT_GOLDEN_BASELINE.txt"

# 旧骨架基线（只读对照，永不覆盖）
LEGACY_BASELINE_TAG = "v3_reset_skeleton"
LEGACY_FILES = [
    "app.py",
    "db_manager.py",
    "lunar_calendar.py",
    "cn_holidays.py",
    "views/__init__.py",
    "views/focus_mode.py",
    "views/home_page.py",
]

# 方案 B 固定盯防文件 + 目录扫描规则
PLAN_B_FIXED_FILES = ["config/app_brand.json", "desktop_launcher.py"]
PLAN_B_BACKEND_SUFFIXES = {".py"}
PLAN_B_FRONTEND_SUFFIXES = {".ts", ".tsx", ".css"}
PLAN_B_L3_CORE = {"backend/core/db_manager.py"}
SKIP_DIR_NAMES = {"__pycache__", "node_modules", "dist", ".pytest_cache", ".mypy_cache"}

# 品牌配置必需字段（红线 N-04）
BRAND_REQUIRED_KEYS = ("code_name", "display_name", "window_title", "tagline", "version")

# 红线静态扫描：硬编码盘符（排除 https:// 这类协议前缀）、用户目录路径、旧品牌
DRIVE_PATH_RE = re.compile(r"(?<![A-Za-z0-9_+\-.])[A-Za-z]:[\\/]")
USER_NAME_RE = re.compile(
    r"(?:[A-Za-z]:[\\/]Users[\\/]|(?<![A-Za-z0-9_/-])/(?:Users|home)/)[^\\/\s\"'`]+",
    re.IGNORECASE,
)
LEGACY_BRAND_RE = re.compile(r"ai[-_]pivot", re.IGNORECASE)

SMOKE_TOKEN_RE = re.compile(r"SMOKE TEST OK\s+port=(\d+)")


def _venv_python() -> Path | None:
    """定位项目虚拟环境解释器（Windows 优先，兼容 POSIX 目录结构）。"""
    for rel in (".venv/Scripts/python.exe", ".venv/bin/python"):
        candidate = APP_DIR / rel
        if candidate.is_file():
            return candidate
    return None


def _iter_files(base: Path, suffixes: set[str]) -> list[Path]:
    """递归收集指定后缀的源码文件，跳过缓存与依赖目录。"""
    if not base.is_dir():
        return []
    result: list[Path] = []
    for current, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIR_NAMES)
        for name in sorted(filenames):
            if Path(name).suffix.lower() in suffixes:
                result.append(Path(current) / name)
    return result


def collect_plan_b_files() -> list[str]:
    """返回方案 B 核心资产清单（相对 02_AI_Copilot_App/ 的 posix 路径，顺序稳定）。"""
    files: list[str] = [rel for rel in PLAN_B_FIXED_FILES if (APP_DIR / rel).is_file()]
    for path in _iter_files(BACKEND_DIR, PLAN_B_BACKEND_SUFFIXES):
        files.append(path.relative_to(APP_DIR).as_posix())
    for path in _iter_files(FRONTEND_SRC_DIR, PLAN_B_FRONTEND_SUFFIXES):
        files.append(path.relative_to(APP_DIR).as_posix())
    return files


def _scan_targets() -> list[Path]:
    """静态红线扫描范围：桌面壳 + backend/ 全部 .py + frontend/src/ 全部 .ts/.tsx/.css。"""
    targets: list[Path] = []
    if LAUNCHER_FILE.is_file():
        targets.append(LAUNCHER_FILE)
    targets.extend(_iter_files(BACKEND_DIR, PLAN_B_BACKEND_SUFFIXES))
    targets.extend(_iter_files(FRONTEND_SRC_DIR, PLAN_B_FRONTEND_SUFFIXES))
    return targets


def _tier_of(rel: str) -> str:
    if rel in PLAN_B_L3_CORE:
        return "[L3-CORE]"
    if rel.startswith("backend/"):
        return "[L1/L2-BE]"
    if rel.startswith("frontend/"):
        return "[L1/L2-FE]"
    if rel == "desktop_launcher.py":
        return "[L1-DESK]"
    return "[L0-CFG]"


def _read_text(path: Path) -> str:
    """尽力以 UTF-8 读取，失败再按 GBK 兜底（兼容 bat/历史脚本）。"""
    raw = path.read_bytes()
    for encoding in ("utf-8", "gbk"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def get_active_tag() -> str:
    if CURRENT_TAG_FILE.is_file():
        tag = CURRENT_TAG_FILE.read_text(encoding="utf-8").strip()
        if tag and (BACKUPS_DIR / tag).is_dir():
            return tag
    return LEGACY_BASELINE_TAG


def sha8(path: Path) -> str:
    if not path.is_file():
        return "MISSING "
    return hashlib.sha256(path.read_bytes()).hexdigest()[:8]


def count_lines(path: Path) -> int:
    if not path.is_file():
        return 0
    return len(_read_text(path).splitlines())


def diff_counts(old_path: Path, new_path: Path) -> tuple[int, int]:
    old_lines = _read_text(old_path).splitlines() if old_path.is_file() else []
    new_lines = _read_text(new_path).splitlines() if new_path.is_file() else []
    plus = minus = 0
    for line in difflib.ndiff(old_lines, new_lines):
        if line.startswith("+ "):
            plus += 1
        elif line.startswith("- "):
            minus += 1
    return plus, minus


# --------------------------------------------------------------------------------------
# 二、status：方案 B 资产清单 + 旧骨架只读对照
# --------------------------------------------------------------------------------------

def _legacy_changed_count() -> int:
    base_dir = BACKUPS_DIR / LEGACY_BASELINE_TAG
    changed = 0
    for rel in LEGACY_FILES:
        cur = LEGACY_SRC_DIR / rel
        base = base_dir / rel
        if not cur.is_file():
            changed += 1
            continue
        if not base.is_file() or base.read_bytes() != cur.read_bytes():
            changed += 1
    return changed


def cmd_status() -> int:
    tag = get_active_tag()
    base_dir = BACKUPS_DIR / tag
    print(f"=== [BRAIN AUDIT STATUS] 方案 B 核心资产 · 基线：{tag} ===")
    if not any((base_dir / rel).is_file() for rel in PLAN_B_FIXED_FILES):
        print("（提示：当前基线尚未包含方案 B 资产，逐项显示 NEW；主脑验收后执行 seal 封存 v4 即可转为差异对照）")
    print(f"{'File':58s} | {'Lines':>6s} | {'Hash':8s} | {'Diff vs Baseline':18s} | Tier")
    print("-" * 108)

    files = collect_plan_b_files()
    changed = 0
    l3_touched: list[str] = []
    for rel in files:
        cur = APP_DIR / rel
        base = base_dir / rel
        lines = count_lines(cur)
        digest = sha8(cur)
        if not base.is_file():
            status_str = f"NEW (+{lines}/-0)"
            changed += 1
        elif base.read_bytes() == cur.read_bytes():
            status_str = "IDENTICAL (0)"
        else:
            plus, minus = diff_counts(base, cur)
            status_str = f"MOD (+{plus}/-{minus})"
            changed += 1
            if rel in PLAN_B_L3_CORE:
                l3_touched.append(rel)
        print(f"{rel:58s} | {lines:6d} | {digest:8s} | {status_str:18s} | {_tier_of(rel)}")

    print("-" * 108)
    print(f"Summary: {len(files)} file(s) tracked, {changed} changed vs '{tag}'. L3 Core Touched: {l3_touched or 'None'}")

    # 若旧版 Streamlit 目录尚未移除则附带只读守卫；已正式退役时明确标注
    if LEGACY_SRC_DIR.is_dir():
        legacy_changed = _legacy_changed_count()
        print(
            f"Legacy Guard: app/src/ vs '{LEGACY_BASELINE_TAG}' -> "
            f"{legacy_changed} file(s) changed (expected 0)"
        )
    else:
        print("Legacy Guard: 旧版 Streamlit src/ 已正式退役移除（历史快照保留于 docs/backups/v3_reset_skeleton/）。")
    return 0


# --------------------------------------------------------------------------------------
# 三、verify 门禁 ①：静态红线扫描
# --------------------------------------------------------------------------------------

def _check_bat_encoding(problems: list[str]) -> None:
    """红线 T-01：start_app.bat 必须 GBK 可解码 + 纯 CRLF，且不得带 UTF-8 BOM。"""
    if not BAT_FILE.is_file():
        problems.append("缺少启动脚本 app/start_app.bat")
        return
    raw = BAT_FILE.read_bytes()
    try:
        raw.decode("gbk")
    except UnicodeDecodeError as exc:
        problems.append(f"start_app.bat 无法按 GBK/CP936 解码：{exc}")
    bare_lf = raw.count(b"\n") - raw.count(b"\r\n")
    if b"\r\n" not in raw:
        problems.append("start_app.bat 不含 CRLF 换行")
    elif bare_lf:
        problems.append(f"start_app.bat 混入 {bare_lf} 处裸 LF（必须全部为 CRLF）")
    if raw.startswith(b"\xef\xbb\xbf"):
        problems.append("start_app.bat 被写成了 UTF-8 BOM，cmd 会把中文误当命令")


def _check_source_redlines(problems: list[str]) -> None:
    """红线 N-01/N-04：源码零盘符硬编码、零用户名硬编码、零旧品牌残留。"""
    for path in _scan_targets():
        rel = path.relative_to(APP_DIR).as_posix()
        for lineno, line in enumerate(_read_text(path).splitlines(), 1):
            if DRIVE_PATH_RE.search(line):
                problems.append(f"{rel}:{lineno} 出现硬编码盘符路径：{line.strip()[:80]}")
            if USER_NAME_RE.search(line):
                problems.append(f"{rel}:{lineno} 出现本机用户名硬编码：{line.strip()[:80]}")
            if LEGACY_BRAND_RE.search(line):
                problems.append(f"{rel}:{lineno} 出现旧品牌残留（AI-Pivot）：{line.strip()[:80]}")


def _check_brand_file(problems: list[str]) -> None:
    """红线 N-04：品牌配置真源存在、JSON 合法且五个字段齐全。"""
    if not BRAND_FILE.is_file():
        problems.append("缺少品牌唯一真源 config/app_brand.json")
        return
    try:
        data = json.loads(BRAND_FILE.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        problems.append(f"config/app_brand.json 不是合法 JSON：{exc}")
        return
    if not isinstance(data, dict):
        problems.append("config/app_brand.json 顶层必须是 JSON 对象")
        return
    missing = [key for key in BRAND_REQUIRED_KEYS if not str(data.get(key, "")).strip()]
    if missing:
        problems.append(f"config/app_brand.json 缺少字段或字段为空：{missing}")


def _check_frontend_build_artifact(problems: list[str]) -> None:
    if not DIST_INDEX.is_file():
        problems.append("缺少前端生产产物 frontend/dist/index.html（请先执行 npm run build）")


def gate_static_redlines() -> tuple[bool, str]:
    problems: list[str] = []
    _check_bat_encoding(problems)
    _check_brand_file(problems)
    _check_frontend_build_artifact(problems)
    _check_source_redlines(problems)

    if problems:
        detail = "\n".join(f"  - {item}" for item in problems[:15])
        if len(problems) > 15:
            detail += f"\n  ... 另有 {len(problems) - 15} 处问题未展开"
        return False, detail
    scan_count = len(_scan_targets())
    return True, (
        f"start_app.bat GBK 可解码 + 纯 CRLF；品牌 JSON 合法且五字段齐全；"
        f"{scan_count} 个源码文件零盘符 / 零用户名 / 零旧品牌残留；前端产物 dist/index.html 就绪。"
    )


# --------------------------------------------------------------------------------------
# 四、verify 门禁 ②③：后端测试与前端类型/构建
# --------------------------------------------------------------------------------------

def _run(cmd: list[str] | str, cwd: Path, timeout: int, shell: bool = False) -> tuple[int, str, float]:
    """统一执行外部命令：捕获输出、统一 UTF-8 解码、返回（退出码, 输出, 耗时）。"""
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    started = time.perf_counter()
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd),
            env=env,
            shell=shell,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=timeout,
        )
        output = (proc.stdout or b"").decode("utf-8", errors="replace")
        return proc.returncode, output.strip(), time.perf_counter() - started
    except subprocess.TimeoutExpired:
        return 124, f"命令超时（>{timeout}s）：{cmd}", time.perf_counter() - started
    except OSError as exc:
        return 127, f"命令无法执行：{exc}", time.perf_counter() - started


def _tail(text: str, lines: int = 12) -> str:
    return "\n".join(text.splitlines()[-lines:])


def gate_backend_tests() -> tuple[bool, str]:
    """红线 T-05：pytest 内部通过 AI_STUDY_DB_PATH 指向临时库，绝不触碰真实学习数据。"""
    python = _venv_python()
    if python is None:
        return False, "找不到项目虚拟环境 app/.venv"
    tests_dir = BACKEND_DIR / "tests"
    if not tests_dir.is_dir():
        return False, f"缺少后端测试目录：{tests_dir}"

    code, output, elapsed = _run([str(python), "-m", "pytest", str(tests_dir), "-q"], ROOT_DIR, timeout=600)
    summary = next((ln for ln in reversed(output.splitlines()) if "passed" in ln or "failed" in ln or "error" in ln), _tail(output, 4))
    if code != 0:
        return False, f"pytest 退出码 {code}（{elapsed:.1f}s）\n{_tail(output, 20)}"
    return True, f"{summary.strip()}（耗时 {elapsed:.1f}s，测试库为临时隔离库）"


def gate_frontend_build() -> tuple[bool, str]:
    """红线 N-03②：TypeScript 零类型报错 + Vite 生产构建成功。"""
    if not (FRONTEND_DIR / "package.json").is_file():
        return False, f"缺少前端工程：{FRONTEND_DIR}"
    if not (FRONTEND_DIR / "node_modules").is_dir():
        return False, "缺少 node_modules，请先在 frontend 目录执行 npm install"

    code, output, elapsed = _run("npx tsc --noEmit", FRONTEND_DIR, timeout=420, shell=True)
    if code != 0:
        return False, f"npx tsc --noEmit 失败（退出码 {code}，{elapsed:.1f}s）\n{_tail(output, 20)}"
    tsc_elapsed = elapsed

    code, output, elapsed = _run("npm run build", FRONTEND_DIR, timeout=600, shell=True)
    if code != 0:
        return False, f"npm run build 失败（退出码 {code}，{elapsed:.1f}s）\n{_tail(output, 25)}"
    build_elapsed = elapsed
    if not DIST_INDEX.is_file():
        return False, "构建命令返回成功，但 dist/index.html 不存在，请检查 vite 配置"
    size_kb = DIST_INDEX.stat().st_size / 1024
    return True, (
        f"tsc --noEmit 0 报错（{tsc_elapsed:.1f}s）；npm run build 成功（{build_elapsed:.1f}s，"
        f"dist/index.html {size_kb:.1f}KB）"
    )


# --------------------------------------------------------------------------------------
# 五、verify 门禁 ④：桌面壳隔离冒烟测试
# --------------------------------------------------------------------------------------

def _port_accepts_connection(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.6)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _wait_port_closed(port: int, timeout: float = 8.0) -> bool:
    """确认冒烟测试结束后端口已释放，证明后台进程被干净清理。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if not _port_accepts_connection(port):
            return True
        time.sleep(0.2)
    return False


def gate_desktop_smoke() -> tuple[bool, str]:
    """红线 N-03③ + T-05：临时目录隔离拉起 Uvicorn，验证 /api/health 与进程清理。"""
    python = _venv_python()
    if python is None:
        return False, "找不到项目虚拟环境 app/.venv"
    if not LAUNCHER_FILE.is_file():
        return False, "缺少桌面启动器 desktop_launcher.py"
    if not DIST_INDEX.is_file():
        return False, "缺少前端产物 dist/index.html，桌面壳无法进入生产态"

    tmp_dir = Path(tempfile.mkdtemp(prefix="ai_study_smoke_"))
    env = os.environ.copy()
    env["AI_STUDY_DB_PATH"] = str(tmp_dir / "smoke.db")
    env["AI_STUDY_DATA_DIR"] = str(tmp_dir)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    started = time.perf_counter()
    try:
        proc = subprocess.run(
            [str(python), str(LAUNCHER_FILE), "--smoke-test"],
            cwd=str(APP_DIR),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=180,
        )
        elapsed = time.perf_counter() - started
        output = (proc.stdout or b"").decode("utf-8", errors="replace").strip()
        if proc.returncode != 0:
            return False, f"冒烟测试退出码 {proc.returncode}（{elapsed:.1f}s）\n{_tail(output, 20)}"

        match = SMOKE_TOKEN_RE.search(output)
        if not match:
            return False, f"未捕获到 'SMOKE TEST OK port=<端口>' 标记\n{_tail(output, 20)}"
        port = int(match.group(1))

        smoke_db = tmp_dir / "smoke.db"
        if not smoke_db.is_file():
            return False, f"隔离库未生成：{smoke_db}（说明环境变量未生效）"
        if not (tmp_dir / "uploads").is_dir():
            return False, "数据目录未自动创建 uploads 子目录"
        if not _wait_port_closed(port):
            return False, f"冒烟测试结束后端口 {port} 仍在监听，后台进程未清理干净"

        return True, (
            f"端口 {port}，从进程拉起到 /api/health 通过并干净退出共 {elapsed:.2f}s；"
            f"隔离库 smoke.db 正常生成（{smoke_db.stat().st_size} bytes），退出后端口已释放、无残留进程。"
        )
    except subprocess.TimeoutExpired:
        return False, f"冒烟测试超时（>180s），疑似后端卡死"
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


# --------------------------------------------------------------------------------------
# 六、真实数据保护指纹
# --------------------------------------------------------------------------------------

def _db_fingerprint() -> dict[str, object]:
    db_path = DATA_DIR / "ai_study.db"
    if not db_path.is_file():
        return {"exists": False}
    stat = db_path.stat()
    return {
        "exists": True,
        "size": stat.st_size,
        "mtime": f"{datetime.fromtimestamp(stat.st_mtime):%Y-%m-%d %H:%M:%S}",
        "mtime_ns": stat.st_mtime_ns,
        "sha": hashlib.sha256(db_path.read_bytes()).hexdigest()[:16],
    }


def _uploads_fingerprint() -> list[tuple[str, int]]:
    uploads = DATA_DIR / "uploads"
    if not uploads.is_dir():
        return []
    return sorted((item.name, item.stat().st_size) for item in uploads.iterdir() if item.is_file())


def _describe_db(fp: dict[str, object]) -> str:
    if not fp.get("exists"):
        return "不存在"
    return f"{fp['size']} bytes / mtime {fp['mtime']} / sha256[:16] {fp['sha']}"


# --------------------------------------------------------------------------------------
# 七、verify 总编排
# --------------------------------------------------------------------------------------

def cmd_verify() -> int:
    print("=== [BRAIN AUTOMATED VERIFICATION SUITE] 方案 B · 红线 N-03 四联门禁 ===")
    cmd_status()
    print()

    db_before = _db_fingerprint()
    uploads_before = _uploads_fingerprint()
    print(f"真实库前置指纹：{_describe_db(db_before)}；data/uploads 文件数 {len(uploads_before)}")

    gates: list[tuple[str, Callable[[], tuple[bool, str]]]] = [
        ("门禁 1/4 静态红线扫描（GBK+CRLF / 零盘符 / 零旧品牌 / 品牌真源）", gate_static_redlines),
        ("门禁 2/4 后端自动化测试（pytest 隔离库）", gate_backend_tests),
        ("门禁 3/4 前端类型检查与生产构建（tsc + vite build）", gate_frontend_build),
        ("门禁 4/4 桌面壳隔离冒烟测试（--smoke-test）", gate_desktop_smoke),
    ]

    for title, func in gates:
        print()
        print(f"--- {title} ---")
        started = time.perf_counter()
        ok, detail = func()
        elapsed = time.perf_counter() - started
        if not ok:
            print(f"[FAIL] 用时 {elapsed:.2f}s")
            print(detail)
            print("\n=== [VERIFICATION FAILED] 请修复上方问题后重跑 ===")
            return 1
        print(f"[PASS] 用时 {elapsed:.2f}s")
        print(f"       {detail}")

    # 收尾复核：真实库零污染 + 旧骨架零改动
    db_after = _db_fingerprint()
    uploads_after = _uploads_fingerprint()
    if db_after != db_before:
        print("\n[FAIL] 真实库 data/ai_study.db 在巡检期间被改动！")
        print(f"  前：{_describe_db(db_before)}")
        print(f"  后：{_describe_db(db_after)}")
        return 1
    if uploads_after != uploads_before:
        print("\n[FAIL] 真实 data/uploads/ 在巡检期间被改动！")
        return 1
    print(
        f"\n[PASS] 真实数据保护：data/ai_study.db 大小 / 修改时间 / 哈希完全未变（{_describe_db(db_after)}），"
        f"data/uploads 文件数保持 {len(uploads_after)}。"
    )

    if LEGACY_SRC_DIR.is_dir():
        legacy_changed = _legacy_changed_count()
        if legacy_changed:
            print(f"[FAIL] 旧 Streamlit 骨架 src/ 相对 {LEGACY_BASELINE_TAG} 有 {legacy_changed} 个文件被改动！")
            return 1
        print(f"[PASS] 旧骨架保护：src/ 全部 {len(LEGACY_FILES)} 个文件与 {LEGACY_BASELINE_TAG} 基线逐字节一致。")
    else:
        print("[PASS] 旧版 Streamlit src/ 已正式退役移除，工程结构纯净。")

    print("\n=== [ALL VERIFICATION CHECKS PASSED] ===")
    return 0


# --------------------------------------------------------------------------------------
# 八、map：行号雷达
# --------------------------------------------------------------------------------------

DEFAULT_MAP_FILES = [
    "desktop_launcher.py",
    "backend/main.py",
    "backend/core/db_manager.py",
    "backend/schemas.py",
    "frontend/src/api/client.ts",
    "frontend/src/types/api.ts",
    "frontend/src/App.tsx",
]

_PY_PATTERN = re.compile(r"^(def |class |@router\.|# [一二三四五六七八九十]+、|# -{3,})")
_WEB_PATTERN = re.compile(r"^(export (default )?(async )?(function|const|class|interface|type)\b|function |interface |type )")
_CSS_PATTERN = re.compile(r"^(/\*|:root|@media|@keyframes|\.)")


def _resolve_map_target(name: str) -> Path | None:
    for base in (APP_DIR, ROOT_DIR):
        candidate = (base / name).resolve()
        if candidate.is_file():
            return candidate
    return None


def cmd_map(target: str | None) -> int:
    names = [target] if target else DEFAULT_MAP_FILES
    for name in names:
        path = _resolve_map_target(name)
        if path is None:
            print(f"[WARN] 文件不存在：{name}")
            continue
        try:
            rel = path.relative_to(APP_DIR).as_posix()
        except ValueError:
            rel = str(path)
        lines = _read_text(path).splitlines()
        suffix = path.suffix.lower()
        pattern = _PY_PATTERN if suffix == ".py" else _WEB_PATTERN if suffix in (".ts", ".tsx") else _CSS_PATTERN
        print(f"=== {rel} ({len(lines)} lines, sha8={sha8(path)}, {_tier_of(rel)}) ===")
        for idx, line in enumerate(lines, 1):
            stripped = line.strip()
            if pattern.match(stripped):
                print(f"  L{idx:4d}: {stripped[:96]}")
    return 0


# --------------------------------------------------------------------------------------
# 九、seal：方案 B 黄金基线封存
# --------------------------------------------------------------------------------------

def cmd_seal(tag: str) -> int:
    clean_tag = re.sub(r"[^a-zA-Z0-9_\-]", "_", tag.strip())
    if not clean_tag:
        print("[FAIL] 基线标签非法（只允许字母、数字、下划线与短横线）")
        return 1
    files = collect_plan_b_files()
    if not files:
        print("[FAIL] 未发现任何方案 B 核心资产，拒绝封存空基线")
        return 1

    dest = BACKUPS_DIR / clean_tag
    if dest.exists():
        shutil.rmtree(dest)

    for rel in files:
        src = APP_DIR / rel
        dst = dest / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)

    manifest = dest / "_SEAL_MANIFEST.txt"
    manifest.write_text(
        f"tag: {clean_tag}\nsealed_at: {datetime.now():%Y-%m-%d %H:%M:%S}\nfiles: {len(files)}\n"
        + "\n".join(files)
        + "\n",
        encoding="utf-8",
    )
    CURRENT_TAG_FILE.write_text(clean_tag + "\n", encoding="utf-8")
    print(f"[PASS] 已封存方案 B 核心源码为黄金基线：{clean_tag}（{len(files)} 个文件，{datetime.now():%Y-%m-%d %H:%M:%S}）")
    return cmd_status()


# --------------------------------------------------------------------------------------
# 十、CLI 入口
# --------------------------------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="AI Study Core 方案 B 巡检与基线 CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="方案 B 资产行数 / 哈希 / 基线差异 + 旧骨架只读对照")
    sub.add_parser("verify", help="执行红线 N-03 四联门禁（静态扫描 / pytest / tsc+build / 桌面壳冒烟）")
    p_map = sub.add_parser("map", help="打印核心源码的函数、路由与组件行号索引")
    p_map.add_argument("file", nargs="?", default=None, help="可选：相对 app/ 的文件路径")
    p_seal = sub.add_parser("seal", help="把方案 B 核心源码快照封存为新的黄金基线")
    p_seal.add_argument("--tag", required=True, help="基线标签，例如 v4_plan_b_phase1")

    args = parser.parse_args()
    if args.cmd == "status":
        return cmd_status()
    if args.cmd == "verify":
        return cmd_verify()
    if args.cmd == "map":
        return cmd_map(args.file)
    if args.cmd == "seal":
        return cmd_seal(args.tag)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
