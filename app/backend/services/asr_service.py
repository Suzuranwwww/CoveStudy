"""选装本地离线听课引擎（SenseVoice-Small int8 ONNX + Silero VAD）与单视频流式离线转写服务。

职责（严格对齐 `docs/contracts/PHASE3_ASR_SUMMARY_API.md` 第一、二节）：
1. 引擎安装：缺包时现场 `pip install av sherpa-onnx`，缺模型时仅流式下载 3 个精准文件（共 230.17MB，
   主源 `hf-mirror.com` → 备源 `huggingface.co`），逐块刷新字节级进度、支持秒级取消与 `.part` 清理；
2. 状态探测：轻量 `importlib.util.find_spec` 探测依赖 + 三文件尺寸校验，`install_dir` 永远只返回
   相对展示路径 `data/models/asr/sensevoice-small`，绝不泄露本机绝对用户名路径（红线 `T-05` / `N-01`）；
3. 单视频转写：`av` 逐帧解码 → `AudioResampler` 转 16k 单声道 → 512 samples 滑窗喂 Silero VAD →
   循环内实时排空语音段送 `OfflineRecognizer.from_sense_voice` 解码（全程流式低内存，绝不整段读入）；
4. 文本清洗：剥离 SenseVoice 特殊标签、丢弃纯标点段、折叠连续重复短句（独立可单测纯函数）；
5. 落盘：原子写标准 UTF-8 `.srt` 到 `get_data_dir() / "transcripts"`，并自动挂载到
   `study_resources.subtitle_path`（0 改表）。

红线：所有目录均实时经 `db_manager.get_data_dir()` 解析，测试随 `AI_STUDY_DATA_DIR` / `AI_STUDY_DB_PATH`
自动隔离，绝不污染真实 `data/` 目录。
"""

from __future__ import annotations

import importlib.util
import logging
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Callable

from ..core import db_manager

logger = logging.getLogger("ai_study.asr")

# --------------------------------------------------------------------------------------
# 一、常量：引擎元信息、精准文件清单与阈值
# --------------------------------------------------------------------------------------

ENGINE_NAME = "SenseVoice-Small (ONNX int8)"
MODEL_NAME = "sensevoice-small"
DEFAULT_LANGUAGE = "auto"
SUPPORTED_LANGUAGES: tuple[str, ...] = ("auto", "zh", "en", "yue", "ja", "ko")

# 对外展示的相对路径（红线：绝不暴露本机真实绝对路径与用户名）
DISPLAY_INSTALL_DIR = "data/models/asr/sensevoice-small"

_HF_MIRROR = "https://hf-mirror.com"
_HF_OFFICIAL = "https://huggingface.co"
_SENSEVOICE_REPO = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"
_VAD_REPO = "csukuangfj/vad"

PIP_TIMEOUT_SECONDS = 600
DOWNLOAD_TIMEOUT_SECONDS = 60.0
DOWNLOAD_CHUNK_BYTES = 256 * 1024
LOG_TAIL_LIMIT = 20

# 仅下载契约 1.1 节列明的 3 个核心文件（总计 230.17MB，绝不拉整仓演示视频或 894MB fp32 权重）
MODEL_FILES: tuple[dict[str, Any], ...] = (
    {
        "name": "model.int8.onnx",
        "mb": 228.15,
        "min_bytes": 1024 * 1024,
        "urls": (
            f"{_HF_MIRROR}/{_SENSEVOICE_REPO}/resolve/main/model.int8.onnx",
            f"{_HF_OFFICIAL}/{_SENSEVOICE_REPO}/resolve/main/model.int8.onnx",
        ),
    },
    {
        "name": "tokens.txt",
        "mb": 0.30,
        "min_bytes": 1024,
        "urls": (
            f"{_HF_MIRROR}/{_SENSEVOICE_REPO}/resolve/main/tokens.txt",
            f"{_HF_OFFICIAL}/{_SENSEVOICE_REPO}/resolve/main/tokens.txt",
        ),
    },
    {
        "name": "silero_vad.onnx",
        "mb": 1.72,
        "min_bytes": 100 * 1024,
        "urls": (
            f"{_HF_MIRROR}/{_VAD_REPO}/resolve/main/silero_vad.onnx",
            f"{_HF_OFFICIAL}/{_VAD_REPO}/resolve/main/silero_vad.onnx",
        ),
    },
)

TOTAL_MODEL_MB = round(sum(float(item["mb"]) for item in MODEL_FILES), 2)

SAMPLE_RATE = 16000
VAD_WINDOW_SIZE = 512
VAD_THRESHOLD = 0.5
VAD_MIN_SILENCE_SECONDS = 0.45
VAD_MIN_SPEECH_SECONDS = 0.25
VAD_MAX_SPEECH_SECONDS = 20.0

NOT_INSTALLED_DETAIL = (
    "尚未安装离线听课引擎，请先点击「一键安装精准听课引擎（约 230MB）」后再使用语音转写。"
)


class AsrServiceError(Exception):
    """ASR 业务异常：携带明确 HTTP 状态码与通俗中文提示（路由层直接翻译）。"""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class _JobCancelled(Exception):
    """内部取消信号：不对外暴露，用于快速从 pip / 下载 / 解码循环中脱身。"""


class _AsrRuntimeError(Exception):
    """内部运行期异常（安装或转写失败），统一翻译为中文提示。"""


# --------------------------------------------------------------------------------------
# 二、目录解析（全部动态经 get_data_dir，红线 `T-05` / `N-01`）
# --------------------------------------------------------------------------------------

def get_model_root() -> Path:
    """`get_data_dir() / "models" / "asr"`：卸载时整体清理的父目录。"""
    return db_manager.get_data_dir() / "models" / "asr"


def get_model_dir() -> Path:
    """`get_data_dir() / "models" / "asr" / "sensevoice-small"`：引擎三文件所在目录。"""
    return get_model_root() / MODEL_NAME


def get_transcripts_dir() -> Path:
    """`get_data_dir() / "transcripts"`：本软件托管的转写字幕目录。"""
    return db_manager.get_data_dir() / "transcripts"


def transcript_path(resource_id: int) -> Path:
    """单条视频的托管字幕路径 `res_<resource_id>.srt`。"""
    return get_transcripts_dir() / f"res_{int(resource_id)}.srt"


def _ensure_dir(path: Path) -> None:
    """幂等创建目录（失败时抛内部异常，由上层翻译为中文）。"""
    path.mkdir(parents=True, exist_ok=True)


def _safe_unlink(path: Path) -> None:
    """删除文件，失败静默（清理 `.part` / 缓存时绝不打断主流程）。"""
    try:
        path.unlink(missing_ok=True)
    except OSError:  # pragma: no cover - 文件被占用等极端情况
        logger.warning("清理文件失败：%s", path.name)


def _dir_size_mb(path: Path) -> float:
    """递归统计目录内文件总大小（MB，保留 2 位小数）；目录不存在返回 0。"""
    if not path.is_dir():
        return 0.0
    total = 0
    for current, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += (Path(current) / name).stat().st_size
            except OSError:
                continue
    return round(total / (1024 * 1024), 2)


def _file_ready(path: Path, min_bytes: int) -> bool:
    """文件存在且体积大于阈值（防半截文件被误判为就绪）。"""
    try:
        return path.is_file() and path.stat().st_size > min_bytes
    except OSError:
        return False


# --------------------------------------------------------------------------------------
# 三、状态探测
# --------------------------------------------------------------------------------------

def packages_installed() -> bool:
    """轻量探测 `sherpa_onnx` 与 `av` 是否均可导入（不触发真实 import 开销）。"""
    return (
        importlib.util.find_spec("sherpa_onnx") is not None
        and importlib.util.find_spec("av") is not None
    )


def model_ready() -> bool:
    """校验 `model.int8.onnx`(>1MB)、`tokens.txt`(>1KB)、`silero_vad.onnx`(>100KB) 三者齐全。"""
    model_dir = get_model_dir()
    return all(
        _file_ready(model_dir / item["name"], int(item["min_bytes"])) for item in MODEL_FILES
    )


def engine_ready() -> bool:
    """引擎完全就绪：依赖齐全且模型文件校验通过。"""
    return packages_installed() and model_ready()


def missing_model_files() -> list[dict[str, Any]]:
    """返回尚未就绪（缺失或体积不足）的模型文件清单。"""
    model_dir = get_model_dir()
    return [
        item for item in MODEL_FILES if not _file_ready(model_dir / item["name"], int(item["min_bytes"]))
    ]


# --------------------------------------------------------------------------------------
# 四、安装状态机（单例守护线程 + 幂等防重入 + 可取消）
# --------------------------------------------------------------------------------------

_STATE_LOCK = threading.RLock()
_INSTALL_THREAD: threading.Thread | None = None
_INSTALL_CANCEL: threading.Event | None = None
_INSTALL_PROCESS: subprocess.Popen[str] | None = None
_INSTALL_STATE: dict[str, Any] = {
    "installing": False,
    "stage": "idle",
    "progress_pct": 0,
    "downloaded_mb": 0.0,
    "log_tail": [],
    "error": "",
}


def _append_log(line: str) -> None:
    """追加一行安装日志，仅保留最近 20 行（避免状态接口无限膨胀）。"""
    text = re.sub(r"\s+", " ", str(line or "")).strip()
    if not text:
        return
    with _STATE_LOCK:
        tail: list[str] = list(_INSTALL_STATE.get("log_tail") or [])
        tail.append(text[:300])
        _INSTALL_STATE["log_tail"] = tail[-LOG_TAIL_LIMIT:]


def _set_state(**fields: Any) -> None:
    """线程安全地更新安装状态字段。"""
    with _STATE_LOCK:
        _INSTALL_STATE.update(fields)


def is_installing() -> bool:
    """当前是否有安装任务在跑。"""
    with _STATE_LOCK:
        thread = _INSTALL_THREAD
        return bool(_INSTALL_STATE.get("installing")) or bool(thread and thread.is_alive())


def _resolve_stage(packages: bool, model: bool) -> str:
    """融合「实时探测结果 + 最近一次任务阶段」得出对外 stage。"""
    with _STATE_LOCK:
        state_stage = str(_INSTALL_STATE.get("stage") or "idle")
        installing = bool(_INSTALL_STATE.get("installing"))
    if installing:
        return state_stage if state_stage in ("installing_packages", "downloading_model") else "installing_packages"
    if state_stage == "failed":
        return "failed"
    if state_stage == "cancelled" and not (packages and model):
        return "cancelled"
    return "ready" if (packages and model) else "idle"


def get_status() -> dict[str, Any]:
    """聚合引擎状态（严格对齐 `AsrEngineStatusOut`，绝不返回本机绝对路径）。"""
    packages = packages_installed()
    model = model_ready()
    ready = packages and model
    with _STATE_LOCK:
        installing = bool(_INSTALL_STATE.get("installing"))
        progress = int(_INSTALL_STATE.get("progress_pct") or 0)
        downloaded = float(_INSTALL_STATE.get("downloaded_mb") or 0.0)
        log_tail = list(_INSTALL_STATE.get("log_tail") or [])[-LOG_TAIL_LIMIT:]
        error = str(_INSTALL_STATE.get("error") or "")
    if ready:
        progress = 100
        downloaded = TOTAL_MODEL_MB
    return {
        "engine_name": ENGINE_NAME,
        "packages_installed": packages,
        "model_ready": model,
        "ready": ready,
        "installing": installing,
        "stage": _resolve_stage(packages, model),
        "progress_pct": max(0, min(int(progress), 100)),
        "downloaded_mb": round(max(downloaded, 0.0), 2),
        "total_mb": TOTAL_MODEL_MB,
        "model_name": MODEL_NAME,
        "model_size_mb": _dir_size_mb(get_model_dir()),
        "install_dir": DISPLAY_INSTALL_DIR,
        "log_tail": log_tail,
        "error": error,
    }


# --------------------------------------------------------------------------------------
# 五、依赖安装（pip 子进程，实时日志 + 可取消，严禁硬编码路径）
# --------------------------------------------------------------------------------------

def _terminate_process(proc: subprocess.Popen[str] | None) -> None:
    """尽力终止 pip 子进程（先 terminate，2 秒后仍存活则 kill）。"""
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=2)
    except Exception:  # noqa: BLE001 - 终止失败兜底强杀
        try:
            proc.kill()
        except Exception:  # pragma: no cover
            pass


def _run_pip_install(log_append: Callable[[str], None], should_cancel: Callable[[], bool]) -> None:
    """调用 `[sys.executable, "-m", "pip", "install", ...]` 安装缺失依赖（实时日志 + 可取消）。"""
    global _INSTALL_PROCESS
    command = [
        sys.executable,
        "-m",
        "pip",
        "install",
        "av>=13,<20",
        "sherpa-onnx",
    ]
    log_append("开始安装离线听课依赖（av / sherpa-onnx），首次安装约需 1~3 分钟…")
    try:
        proc = subprocess.Popen(  # noqa: S603 - 解释器与参数全部由代码常量决定，无 shell 注入面
            command,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )
    except OSError as exc:
        raise _AsrRuntimeError("无法启动 pip 安装进程，请确认当前 Python 环境可用。") from exc

    _INSTALL_PROCESS = proc
    lines: queue.Queue[str | None] = queue.Queue()

    def _reader() -> None:
        """独立线程排空 stdout，避免管道写满阻塞 pip。"""
        try:
            if proc.stdout is not None:
                for line in proc.stdout:
                    lines.put(line.rstrip())
        finally:
            lines.put(None)

    threading.Thread(target=_reader, daemon=True, name="asr-pip-reader").start()

    deadline = time.monotonic() + PIP_TIMEOUT_SECONDS
    try:
        while True:
            if should_cancel():
                _terminate_process(proc)
                raise _JobCancelled
            if time.monotonic() > deadline:
                _terminate_process(proc)
                raise _AsrRuntimeError("依赖安装超时（超过 10 分钟），请检查网络后重试。")
            try:
                item = lines.get(timeout=0.15)
            except queue.Empty:
                if proc.poll() is not None:
                    break
                continue
            if item is None:
                break
            log_append(item)
        code = proc.wait(timeout=10)
    finally:
        _INSTALL_PROCESS = None
        _terminate_process(proc)

    if code != 0:
        raise _AsrRuntimeError("依赖安装失败（pip 返回非零状态），请检查网络或 Python 环境后重试。")
    log_append("离线听课依赖安装完成。")


def _install_packages(should_cancel: Callable[[], bool]) -> None:
    """缺包时安装依赖；装完强制刷新 import 缓存以便 `find_spec` 立刻感知。"""
    if packages_installed():
        return
    _run_pip_install(_append_log, should_cancel)
    importlib.invalidate_caches()


# --------------------------------------------------------------------------------------
# 六、模型流式下载（主源 → 备源，256KB 分块 + 字节级进度 + 原子落盘）
# --------------------------------------------------------------------------------------

def _open_url(url: str, timeout: float = DOWNLOAD_TIMEOUT_SECONDS) -> Any:
    """打开下载连接（独立函数便于单元测试整体替换，测试中绝不真实联网）。"""
    request = urllib.request.Request(  # noqa: S310 - 仅访问契约固定的 https 镜像
        url,
        headers={"User-Agent": "ai-study-core/3.1 (+local-offline)"},
    )
    return urllib.request.urlopen(request, timeout=timeout)  # noqa: S310


def _content_length(response: Any) -> int:
    """尽力读取响应 `Content-Length`（缺失或非法返回 0）。"""
    headers = getattr(response, "headers", None)
    raw = ""
    if headers is not None:
        try:
            raw = headers.get("Content-Length") or ""
        except Exception:  # pragma: no cover - 非标准响应对象
            raw = ""
    try:
        return max(int(str(raw).strip()), 0)
    except (TypeError, ValueError):
        return 0


def _download_one_file(
    item: dict[str, Any],
    dest: Path,
    on_chunk: Callable[[int], None],
    should_cancel: Callable[[], bool],
) -> None:
    """按主源 → 备源顺序流式下载单个文件；取消或失败立即清理 `.part`，成功后原子改名。"""
    part = dest.with_name(f"{dest.name}.part")

    for url in item["urls"]:
        if should_cancel():
            _safe_unlink(part)
            raise _JobCancelled
        try:
            _append_log(f"开始下载 {item['name']}：{url.split('/')[2]}")
            written = 0
            with _open_url(url) as response, open(part, "wb") as handle:
                while True:
                    if should_cancel():
                        raise _JobCancelled
                    chunk = response.read(DOWNLOAD_CHUNK_BYTES)
                    if not chunk:
                        break
                    handle.write(chunk)
                    written += len(chunk)
                    on_chunk(written)
            if written <= 0:
                raise _AsrRuntimeError("下载内容为空")
            os.replace(part, dest)
            _append_log(f"{item['name']} 下载完成（{round(written / (1024 * 1024), 2)} MB）")
            return
        except _JobCancelled:
            _safe_unlink(part)
            raise
        except Exception as exc:  # noqa: BLE001 - 主源失败自动回退备源
            _safe_unlink(part)
            logger.warning("%s 从 %s 下载失败：%s", item["name"], url.split("/")[2], exc)
            _append_log(f"{item['name']} 主源/备源下载失败，尝试下一个源…")
            continue

    raise _AsrRuntimeError(
        f"下载 {item['name']} 失败（已尝试主镜像与备源），请检查网络后重试。"
    )


def _download_model(should_cancel: Callable[[], bool]) -> None:
    """按契约逐个下载缺失文件，实时刷新 `downloaded_mb` / `progress_pct`。"""
    model_dir = get_model_dir()
    _ensure_dir(model_dir)
    total_bytes = sum(int(round(float(item["mb"]) * 1024 * 1024)) for item in MODEL_FILES)
    completed_bytes = 0.0

    for item in MODEL_FILES:
        expected_bytes = max(int(round(float(item["mb"]) * 1024 * 1024)), 1)
        dest = model_dir / item["name"]
        if _file_ready(dest, int(item["min_bytes"])):
            completed_bytes += expected_bytes
            continue

        baseline = completed_bytes

        def _on_chunk(written: int, _baseline: float = baseline, _expected: int = expected_bytes) -> None:
            """把单文件已写字节换算为整体已下载 MB 与百分比（末 1% 留给收尾校验）。"""
            done = _baseline + min(written / _expected, 1.0) * _expected
            pct = min(int(done / max(total_bytes, 1) * 100), 99)
            _set_state(
                downloaded_mb=round(done / (1024 * 1024), 2),
                progress_pct=max(pct, 1),
            )

        _download_one_file(item, dest, _on_chunk, should_cancel)
        completed_bytes += expected_bytes
        _set_state(
            downloaded_mb=round(min(completed_bytes, total_bytes) / (1024 * 1024), 2),
            progress_pct=min(int(completed_bytes / max(total_bytes, 1) * 100), 99),
        )


# --------------------------------------------------------------------------------------
# 七、一键安装 / 取消 / 卸载
# --------------------------------------------------------------------------------------

def _cleanup_part_files() -> None:
    """清理模型目录下所有残留 `.part` 半截文件。"""
    model_dir = get_model_dir()
    if not model_dir.is_dir():
        return
    for path in model_dir.glob("*.part"):
        _safe_unlink(path)


def _install_worker(cancel: threading.Event, model_name: str) -> None:
    """守护线程主体：先补依赖再补模型，任何异常翻译为通俗中文。"""
    try:
        if str(model_name or "").strip() not in ("", MODEL_NAME):
            raise _AsrRuntimeError("当前版本仅支持安装 sensevoice-small 离线听课引擎。")

        if not packages_installed():
            _set_state(stage="installing_packages", progress_pct=1, error="")
            _install_packages(cancel.is_set)
        if cancel.is_set():
            raise _JobCancelled

        _set_state(stage="downloading_model", progress_pct=max(int(_INSTALL_STATE.get("progress_pct") or 0), 1))
        if missing_model_files():
            _download_model(cancel.is_set)
        if cancel.is_set():
            raise _JobCancelled

        if not model_ready():
            raise _AsrRuntimeError("模型文件校验未通过（可能有文件下载不完整），请重新安装。")
        _set_state(
            installing=False,
            stage="ready",
            progress_pct=100,
            downloaded_mb=TOTAL_MODEL_MB,
            error="",
        )
        _append_log("离线听课引擎已就绪，可直接使用语音转写。")
    except _JobCancelled:
        _cleanup_part_files()
        _set_state(installing=False, stage="cancelled", error="已取消安装，可随时重新开始。")
        _append_log("安装已取消。")
    except _AsrRuntimeError as exc:
        _cleanup_part_files()
        _set_state(installing=False, stage="failed", error=str(exc))
        _append_log(f"安装失败：{exc}")
    except Exception as exc:  # noqa: BLE001 - 未知异常同样翻译为中文，绝不 500
        _cleanup_part_files()
        logger.exception("离线听课引擎安装异常：%s", exc)
        _set_state(
            installing=False,
            stage="failed",
            error="安装过程中出现异常，请检查网络或磁盘空间后重试。",
        )


def start_install(model_name: str = MODEL_NAME) -> dict[str, Any]:
    """启动（或幂等复用）后台安装线程，立即返回当前状态。"""
    global _INSTALL_THREAD, _INSTALL_CANCEL
    with _STATE_LOCK:
        if _INSTALL_THREAD is not None and _INSTALL_THREAD.is_alive():
            return get_status()
        if engine_ready():
            _INSTALL_STATE.update(
                installing=False,
                stage="ready",
                progress_pct=100,
                downloaded_mb=TOTAL_MODEL_MB,
                error="",
            )
            return get_status()

        cancel = threading.Event()
        _INSTALL_CANCEL = cancel
        _INSTALL_STATE.update(
            installing=True,
            stage="installing_packages" if not packages_installed() else "downloading_model",
            progress_pct=0,
            downloaded_mb=0.0,
            log_tail=[],
            error="",
        )
        thread = threading.Thread(
            target=_install_worker,
            args=(cancel, model_name),
            daemon=True,
            name="asr-install",
        )
        _INSTALL_THREAD = thread
        thread.start()
    return get_status()


def cancel_install() -> dict[str, Any]:
    """请求取消当前安装任务（终止 pip 子进程 / 中断下载并清理 `.part`）。"""
    global _INSTALL_THREAD
    with _STATE_LOCK:
        cancel = _INSTALL_CANCEL
        thread = _INSTALL_THREAD
        running = bool(_INSTALL_STATE.get("installing")) or bool(thread and thread.is_alive())
        proc = _INSTALL_PROCESS
    if cancel is not None:
        cancel.set()
    _terminate_process(proc)
    if running:
        _set_state(installing=False, stage="cancelled", error="已取消安装，可随时重新开始。")
    return get_status()


def delete_model() -> dict[str, Any]:
    """删除 `models/asr` 下已下载的本地语音模型并返回释放空间；安装/转写中返回 409。"""
    if is_installing() or any_transcribe_running():
        raise AsrServiceError(
            409,
            "当前正在安装引擎或转写视频字幕，请等待完成或先取消任务后再卸载模型。",
        )
    root = get_model_root()
    freed = _dir_size_mb(root)
    if root.is_dir():
        try:
            shutil.rmtree(root)
        except OSError as exc:
            raise AsrServiceError(500, "模型目录删除失败，请关闭占用该目录的程序后重试。") from exc
    _set_state(stage="idle", progress_pct=0, downloaded_mb=0.0, error="")
    return {"deleted": True, "freed_mb": round(freed, 2)}


# --------------------------------------------------------------------------------------
# 八、文本清洗（独立纯函数，便于单测）
# --------------------------------------------------------------------------------------

_SENSEVOICE_TAG_RE = re.compile(r"<\|[^|]+\|>")
_WHITESPACE_RE = re.compile(r"\s+")
# 连续重复折叠的短句长度窗口（2~18 字）
_REPEAT_MIN_CHARS = 2
_REPEAT_MAX_CHARS = 18
_REPEAT_MIN_RUN = 3


def clean_segment_text(text: str) -> str:
    """剥离残余 `<|...|>` 标签并压缩空白；空串或纯标点（无任何字母数字/汉字）返回空串。"""
    cleaned = _SENSEVOICE_TAG_RE.sub("", str(text or ""))
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip()
    if not cleaned:
        return ""
    if not any(ch.isalnum() for ch in cleaned):
        return ""
    return cleaned


def collapse_repeated_segments(segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """折叠连续重复 ≥3 次的相同短句（2~18 字），仅保留首尾两段，防异常噪声刷屏。"""
    if not segments:
        return []
    result: list[dict[str, Any]] = []
    index = 0
    total = len(segments)
    while index < total:
        text = str(segments[index].get("text") or "")
        repeatable = _REPEAT_MIN_CHARS <= len(text) <= _REPEAT_MAX_CHARS
        end = index
        if repeatable:
            while end + 1 < total and str(segments[end + 1].get("text") or "") == text:
                end += 1
        run_length = end - index + 1
        if repeatable and run_length >= _REPEAT_MIN_RUN:
            result.append(dict(segments[index]))
            result.append(dict(segments[end]))
        else:
            result.extend(dict(item) for item in segments[index : end + 1])
        index = end + 1
    return result


def clean_segments(raw_segments: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """完整清洗管线：去标签 → 丢空/纯标点段 → 折叠异常重复短句 → 时间轴归一。"""
    cleaned: list[dict[str, Any]] = []
    for item in raw_segments:
        if not isinstance(item, dict):
            continue
        text = clean_segment_text(str(item.get("text") or ""))
        if not text:
            continue
        try:
            start = max(float(item.get("start") or 0.0), 0.0)
            end = max(float(item.get("end") or start), start)
        except (TypeError, ValueError):
            start, end = 0.0, 0.0
        cleaned.append({"start": start, "end": end, "text": text})
    return collapse_repeated_segments(cleaned)


# --------------------------------------------------------------------------------------
# 九、SRT 构建与原子落盘
# --------------------------------------------------------------------------------------

def format_srt_timestamp(seconds: float) -> str:
    """秒数 → 标准 SRT 时间戳 `HH:MM:SS,mmm`。"""
    try:
        total_ms = int(round(max(float(seconds), 0.0) * 1000))
    except (TypeError, ValueError):
        total_ms = 0
    hours, remainder = divmod(total_ms, 3_600_000)
    mins, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{mins:02d}:{secs:02d},{millis:03d}"


def build_srt_text(segments: list[dict[str, Any]]) -> str:
    """把清洗后的片段列表渲染为标准 UTF-8 `.srt` 文本（序号从 1 连续递增）。"""
    blocks: list[str] = []
    for index, item in enumerate(segments, start=1):
        blocks.append(str(index))
        blocks.append(
            f"{format_srt_timestamp(item.get('start', 0))} --> {format_srt_timestamp(item.get('end', 0))}"
        )
        blocks.append(str(item.get("text") or ""))
        blocks.append("")
    return "\n".join(blocks).rstrip("\n") + "\n" if blocks else ""


def write_srt_atomic(segments: list[dict[str, Any]], path: Path) -> Path:
    """先写同目录 `.tmp` 再 `os.replace` 原子落盘（中途异常绝不留下半截正式文件）。"""
    _ensure_dir(path.parent)
    tmp_path = path.with_name(f"{path.name}.tmp")
    try:
        tmp_path.write_text(build_srt_text(segments), encoding="utf-8")
        os.replace(tmp_path, path)
    except OSError:
        _safe_unlink(tmp_path)
        raise
    return path


# --------------------------------------------------------------------------------------
# 十、流式低内存解码 + VAD 切句 + SenseVoice 识别
# --------------------------------------------------------------------------------------

def _resolve_window_size(vad: Any, vad_config: Any) -> int:
    """兼容不同 sherpa-onnx 版本，解析 Silero VAD 的滑窗采样数（默认 512）。"""
    for owner in (vad, getattr(vad, "config", None), vad_config, getattr(vad_config, "silero_vad", None)):
        value = getattr(owner, "window_size", None) if owner is not None else None
        try:
            size = int(value)
        except (TypeError, ValueError):
            continue
        if size > 0:
            return size
    return VAD_WINDOW_SIZE


def _container_duration_secs(container: Any) -> float:
    """解析容器总时长（秒）；缺失时回退首个音频流时长，仍失败返回 0。"""
    duration = getattr(container, "duration", None)
    if duration:
        return max(float(duration) / 1_000_000.0, 0.0)
    for stream in getattr(container, "streams", []) or []:
        if getattr(stream, "type", "") != "audio":
            continue
        stream_duration = getattr(stream, "duration", None)
        time_base = getattr(stream, "time_base", None)
        if not stream_duration or time_base is None:
            continue
        try:
            return max(float(stream_duration) * float(time_base), 0.0)
        except (TypeError, ValueError):
            continue
    return 0.0


def _frame_to_float32(frame: Any) -> Any:
    """把解码帧转为一维 `float32` 数组（`fltp` 单声道下为 `(1, N)`）。"""
    import numpy as np  # 局部导入：仅在真实转写时才需要

    array = frame.to_ndarray()
    return np.asarray(array, dtype="float32").reshape(-1)


def _transcribe_stream(
    source_path: Path,
    language: str,
    on_progress: Callable[[float, float, int], None],
    should_cancel: Callable[[], bool],
) -> list[dict[str, Any]]:
    """流式解码整段视频并按 VAD 切句识别（全程不把整段音频读入内存）。"""
    import av
    import numpy as np
    import sherpa_onnx

    model_dir = get_model_dir()
    vad_config = sherpa_onnx.VadModelConfig()
    vad_config.silero_vad.model = str(model_dir / "silero_vad.onnx")
    vad_config.silero_vad.threshold = VAD_THRESHOLD
    vad_config.silero_vad.min_silence_duration = VAD_MIN_SILENCE_SECONDS
    vad_config.silero_vad.min_speech_duration = VAD_MIN_SPEECH_SECONDS
    vad_config.silero_vad.max_speech_duration = VAD_MAX_SPEECH_SECONDS
    vad_config.sample_rate = SAMPLE_RATE
    vad_config.num_threads = 1

    vad = sherpa_onnx.VoiceActivityDetector(vad_config, buffer_size_in_seconds=60)
    window_size = _resolve_window_size(vad, vad_config)
    threads = min(max((os.cpu_count() or 4) // 2, 2), 6)
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_dir / "model.int8.onnx"),
        tokens=str(model_dir / "tokens.txt"),
        language="" if language == DEFAULT_LANGUAGE else language,
        use_itn=True,
        num_threads=threads,
        debug=False,
    )

    segments: list[dict[str, Any]] = []
    state = {"fed": 0, "total": 0.0}

    def _emit() -> None:
        """上报当前进度（已喂入采样数换算为秒，百分比由上层计算）。"""
        on_progress(state["fed"] / SAMPLE_RATE, state["total"], len(segments))

    def _drain() -> None:
        """实时排空 VAD 队列，逐段送识别器解码并立刻更新进度。"""
        while not vad.empty():
            if should_cancel():
                raise _JobCancelled
            segment = vad.front
            samples = segment.samples
            recognizer_stream = recognizer.create_stream()
            recognizer_stream.accept_waveform(SAMPLE_RATE, samples)
            recognizer.decode_stream(recognizer_stream)
            start_sec = float(getattr(segment, "start", 0) or 0) / SAMPLE_RATE
            end_sec = start_sec + float(len(samples)) / SAMPLE_RATE
            segments.append(
                {
                    "start": max(start_sec, 0.0),
                    "end": max(end_sec, start_sec),
                    "text": str(recognizer_stream.result.text or ""),
                }
            )
            vad.pop()
            _emit()

    try:
        with av.open(str(source_path)) as container:
            state["total"] = _container_duration_secs(container)
            stream = next(
                (item for item in container.streams if getattr(item, "type", "") == "audio"),
                None,
            )
            if stream is None:
                raise _AsrRuntimeError("该视频没有可用的音轨，无法进行语音转写。")

            resampler = av.AudioResampler(format="fltp", layout="mono", rate=SAMPLE_RATE)
            pending = np.zeros(0, dtype="float32")

            def _push(frame: Any) -> None:
                """把重采样后的帧拼到待处理缓冲，并按 512 采样滑窗持续喂给 VAD。"""
                nonlocal pending
                pending = np.concatenate([pending, _frame_to_float32(frame)])
                while pending.size >= window_size:
                    chunk = pending[:window_size]
                    pending = pending[window_size:]
                    vad.accept_waveform(chunk)
                    state["fed"] += window_size
                    _drain()

            for frame in container.decode(stream):
                if should_cancel():
                    raise _JobCancelled
                for resampled in resampler.resample(frame) or []:
                    _push(resampled)

            for resampled in resampler.resample(None) or []:
                _push(resampled)
            if pending.size:
                vad.accept_waveform(pending)
                state["fed"] += int(pending.size)

            vad.flush()
            _drain()
    except _JobCancelled:
        raise
    except _AsrRuntimeError:
        raise
    except Exception as exc:  # noqa: BLE001 - 解码/识别异常统一中文提示
        logger.exception("离线语音转写失败：%s", exc)
        raise _AsrRuntimeError("离线语音转写失败，请确认视频文件完整后重试。") from exc

    if state["total"] <= 0:
        state["total"] = state["fed"] / SAMPLE_RATE
    _emit()
    return segments


# --------------------------------------------------------------------------------------
# 十一、转写任务注册表与后台守护线程
# --------------------------------------------------------------------------------------

_JOB_LOCK = threading.Lock()
_JOBS: dict[int, dict[str, Any]] = {}
_JOB_THREADS: dict[int, threading.Thread] = {}
_JOB_CANCELS: dict[int, threading.Event] = {}


def _empty_job(resource_id: int) -> dict[str, Any]:
    """构造 `TranscribeJobOut` 全字段的初始任务状态。"""
    return {
        "resource_id": int(resource_id),
        "status": "idle",
        "progress_pct": 0,
        "current_sec": 0.0,
        "total_sec": 0.0,
        "segment_count": 0,
        "reused_existing": False,
        "subtitle_path": "",
        "error": "",
    }


def _job_snapshot(resource_id: int) -> dict[str, Any]:
    """读取任务快照（不存在返回 idle 态）。"""
    with _JOB_LOCK:
        job = _JOBS.get(int(resource_id))
        return dict(job) if job else _empty_job(resource_id)


def _update_job(resource_id: int, **fields: Any) -> None:
    """原子更新任务字段（首次访问自动初始化）。"""
    with _JOB_LOCK:
        job = _JOBS.setdefault(int(resource_id), _empty_job(resource_id))
        job.update(fields)


def is_transcribing(resource_id: int) -> bool:
    """该视频当前是否有转写任务在跑。"""
    with _JOB_LOCK:
        job = _JOBS.get(int(resource_id))
        return bool(job and job.get("status") == "running")


def any_transcribe_running() -> bool:
    """是否存在任意运行中的转写任务（卸载模型前的冲突判定）。"""
    with _JOB_LOCK:
        return any(job.get("status") == "running" for job in _JOBS.values())


def get_transcribe_status(resource_id: int) -> dict[str, Any]:
    """返回当前 / 最近一次转写任务状态（从未启动返回 `status="idle"`）。"""
    return _job_snapshot(resource_id)


def _is_usable_subtitle(raw_path: Any) -> tuple[bool, str]:
    """判断已有字幕是否可直接复用（路径非空且硬盘文件存在）。"""
    text = str(raw_path or "").strip()
    if not text:
        return False, ""
    try:
        path = Path(text)
        if path.is_file():
            return True, str(path)
    except OSError:  # pragma: no cover
        return False, ""
    return False, ""


def _run_transcribe_job(
    resource_id: int,
    source_path: Path,
    language: str,
    cancel: threading.Event,
) -> None:
    """后台守护线程：流式识别 → 清洗 → 原子写 `.srt` → 自动挂载到资料库。"""
    try:
        segments = _transcribe_stream(
            source_path,
            language,
            lambda current, total, count: _update_job(
                resource_id,
                current_sec=round(max(current, 0.0), 2),
                total_sec=round(max(total, 0.0), 2),
                segment_count=int(count),
                progress_pct=(
                    1
                    if total <= 0
                    else min(max(int(current / total * 100), 1), 99)
                ),
            ),
            cancel.is_set,
        )
        if cancel.is_set():
            raise _JobCancelled

        cleaned = clean_segments(segments)
        if not cleaned:
            raise _AsrRuntimeError("未识别到有效语音内容，请确认视频包含清晰人声后重试。")

        srt_path = write_srt_atomic(cleaned, transcript_path(resource_id))
        db_manager.update_resource(resource_id, {"subtitle_path": str(srt_path)})
        _update_job(
            resource_id,
            status="done",
            progress_pct=100,
            segment_count=len(cleaned),
            subtitle_path=str(srt_path),
            error="",
        )
        logger.info("视频 %s 离线转写完成，共 %d 句", resource_id, len(cleaned))
    except _JobCancelled:
        _update_job(resource_id, status="cancelled", error="已取消本次语音转写。")
    except _AsrRuntimeError as exc:
        _update_job(resource_id, status="failed", error=str(exc))
    except Exception as exc:  # noqa: BLE001 - 任何异常都翻译为中文，绝不崩溃
        logger.exception("视频 %s 离线转写异常：%s", resource_id, exc)
        _update_job(
            resource_id,
            status="failed",
            error="语音转写过程中出现异常，请重试或更换视频文件。",
        )


def start_transcribe(resource_id: int, language: str = DEFAULT_LANGUAGE, force: bool = False) -> dict[str, Any]:
    """校验并启动单视频离线转写：已有字幕秒返复用态，引擎未装返回中文 400。"""
    resource = db_manager.get_resource(int(resource_id))
    if resource is None:
        raise AsrServiceError(404, "该学习资料不存在，可能已被删除。")
    if resource.get("resource_type") != "video":
        raise AsrServiceError(400, "只有本地视频课程才支持语音转写。")

    source_text = str(resource.get("source_path") or "").strip()
    try:
        source_path = Path(source_text)
        exists = bool(source_text) and source_path.is_file()
    except OSError:  # pragma: no cover
        exists = False
    if not exists:
        raise AsrServiceError(
            400,
            "硬盘上的视频原文件未找到（可能已被移动或重命名），请先在资料库中重新定位路径。",
        )

    lang = str(language or DEFAULT_LANGUAGE).strip().lower()
    if lang not in SUPPORTED_LANGUAGES:
        lang = DEFAULT_LANGUAGE

    if not force:
        usable, existing_path = _is_usable_subtitle(resource.get("subtitle_path"))
        if usable:
            _update_job(
                resource_id,
                status="done",
                progress_pct=100,
                reused_existing=True,
                subtitle_path=existing_path,
                current_sec=0.0,
                total_sec=float(resource.get("total_value") or 0.0),
                segment_count=0,
                error="",
            )
            return _job_snapshot(resource_id)

    if not engine_ready():
        raise AsrServiceError(400, NOT_INSTALLED_DETAIL)

    if is_transcribing(resource_id):
        return _job_snapshot(resource_id)

    cancel = threading.Event()
    with _JOB_LOCK:
        _JOBS[int(resource_id)] = _empty_job(resource_id)
        _JOBS[int(resource_id)].update(
            status="running",
            progress_pct=1,
            total_sec=float(resource.get("total_value") or 0.0),
        )
        _JOB_CANCELS[int(resource_id)] = cancel
        thread = threading.Thread(
            target=_run_transcribe_job,
            args=(int(resource_id), source_path, lang, cancel),
            daemon=True,
            name=f"asr-transcribe-{resource_id}",
        )
        _JOB_THREADS[int(resource_id)] = thread
    thread.start()
    return _job_snapshot(resource_id)


def cancel_transcribe(resource_id: int) -> dict[str, Any]:
    """请求取消当前转写任务并立即返回最新状态（后台线程秒级响应退出）。"""
    with _JOB_LOCK:
        cancel = _JOB_CANCELS.get(int(resource_id))
        job = _JOBS.get(int(resource_id))
        running = bool(job and job.get("status") == "running")
    if cancel is not None:
        cancel.set()
    if running:
        _update_job(resource_id, status="cancelled", error="已取消本次语音转写。")
    return _job_snapshot(resource_id)
