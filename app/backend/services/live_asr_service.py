"""WASAPI 系统声音环回「实时听课」引擎（`/api/asr/live/*`）。

严格对齐 `docs/contracts/PHASE3_EXTERNAL_LIVE_API.md` 第二节：

1. **零强绑启动**：仅用 `importlib.util.find_spec("pyaudiowpatch")` 轻量探测 97.8KB 官方音频轮子，
   未安装时绝不影响软件启动与其它功能；
2. **绝不录麦克风**：只通过 `get_default_wasapi_loopback()` 打开系统默认输出设备的环回流
   （耳机 / 音箱 / 蓝牙通吃），全程只在内存里滚动识别，**绝不写任何音频文件**；
3. **复用已装的 230MB 引擎**：`SenseVoice-Small (int8 ONNX)` + `Silero VAD`，按 ~100ms 块读取 PCM
   → 重采样 16kHz 单声道 → 512 采样滑窗喂 VAD → 弹出语音段立刻解码 → `clean_segment_text` 清洗入内存；
4. **安全护栏**：单实例运行、最长连续 4 小时自动平滑停止、停止时 `vad.flush()` 排空尾段并释放资源。

红线：所有目录均实时经 `db_manager.get_data_dir()` 解析（复用 `asr_service`），
测试随 `AI_STUDY_DATA_DIR` / `AI_STUDY_DB_PATH` 自动隔离，绝不污染真实 `data/` 目录。
"""

from __future__ import annotations

import importlib
import importlib.util
import logging
import math
import os
import subprocess
import sys
import threading
import time
from typing import TYPE_CHECKING, Any

from . import asr_service

if TYPE_CHECKING:  # pragma: no cover - 仅供类型检查，运行期按需延迟导入
    import numpy as np

logger = logging.getLogger("ai_study.live_asr")

# --------------------------------------------------------------------------------------
# 一、常量：采样参数、安全护栏与中文提示
# --------------------------------------------------------------------------------------

LIVE_SAMPLE_RATE = 16000
LIVE_VAD_WINDOW_SIZE = 512
LIVE_CHUNK_SECONDS = 0.1
LIVE_MAX_SECONDS = 4 * 3600
LIVE_RECENT_SEGMENTS = 6
LIVE_TRANSCRIPT_MAX_CHARS = 14000
LIVE_TRANSCRIPT_MAX_SEGMENTS = 800
LIVE_STOP_JOIN_SECONDS = 6.0

AUDIO_PACKAGE_NAME = "PyAudioWPatch"
AUDIO_PACKAGE_SIZE_KB = 98
AUDIO_INSTALL_TIMEOUT_SECONDS = 300

AUDIO_PKG_MISSING_DETAIL = (
    "尚未安装 98KB 音频采集模块（PyAudioWPatch），请先点击「一键安装音频模块」后再开启实时听课。"
)
ENGINE_MISSING_DETAIL = (
    "尚未安装离线听课引擎（约 230MB SenseVoice-Small），请先在资料库完成引擎安装后再开启实时听课。"
)
DEVICE_MISSING_DETAIL = "没有找到可用的系统声音输出设备，请确认耳机或音箱已正常连接后再试。"
DEVICE_BUSY_DETAIL = "无法打开系统声音环回设备（可能被其它录音软件独占），请关闭后重新开启实时听课。"
RECORDING_CLEAR_DETAIL = "正在实时听课中，请先点「停止」后再清空逐字稿记录。"
NO_LIVE_TEXT_DETAIL = "还没有听写到课程内容，请先开启「实时听课」记录一段时间后再总结。"
AUTO_STOP_DETAIL = "已连续听课 4 小时，为保护设备已自动停止；逐字稿仍在，可直接收工复盘。"
INSTALL_FAILED_DETAIL = "音频模块安装失败，请检查网络或 Python 环境后重试。"


class LiveAsrError(Exception):
    """实时听课业务异常：携带明确 HTTP 状态码与通俗中文提示（路由层直接翻译）。"""

    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class _LiveCancelled(Exception):
    """内部取消信号：用于从采集循环中快速脱身，不对外暴露。"""


# --------------------------------------------------------------------------------------
# 二、纯函数（100% 离线单测，零音频设备依赖）
# --------------------------------------------------------------------------------------

def resample_audio_to_16k_mono(
    pcm_bytes: bytes,
    *,
    src_rate: int,
    channels: int,
    sample_width: int = 2,
) -> "np.ndarray":
    """把 WASAPI 环回原始 PCM（任意采样率 / 声道数）向量化为 16kHz 单声道 `float32`。

    * 多声道按通道求均值混单声道（绝不丢左/右任一老师的板书口述）；
    * 用 `numpy.interp` 做线性重采样，**0 新增 DSP 依赖**；
    * 返回值恒为 `[-1.0, 1.0]` 的一维 `float32` 数组，空输入返回空数组。
    """
    import numpy as np  # 延迟导入：仅真实录音与单测时才需要

    raw = bytes(pcm_bytes or b"")
    if not raw:
        return np.zeros(0, dtype="float32")

    width = int(sample_width or 2)
    channel_count = max(int(channels or 1), 1)
    rate = int(src_rate or 0)
    if rate <= 0:
        return np.zeros(0, dtype="float32")

    dtype = {1: np.uint8, 2: np.int16, 4: np.int32}.get(width, np.int16)
    item_size = int(np.dtype(dtype).itemsize)
    frame_bytes = item_size * channel_count
    usable = len(raw) - (len(raw) % frame_bytes)
    if usable <= 0:
        return np.zeros(0, dtype="float32")

    data = np.frombuffer(raw[:usable], dtype=dtype)
    if dtype is np.uint8:
        samples = (data.astype("float32") - 128.0) / 128.0
    elif dtype is np.int32:
        samples = data.astype("float32") / 2147483648.0
    else:
        samples = data.astype("float32") / 32768.0

    if channel_count > 1:
        samples = samples.reshape(-1, channel_count).mean(axis=1)

    samples = np.asarray(samples, dtype="float32").reshape(-1)
    if samples.size == 0:
        return np.zeros(0, dtype="float32")
    if rate == LIVE_SAMPLE_RATE:
        return np.clip(samples, -1.0, 1.0).astype("float32")

    target_len = max(int(round(samples.size * LIVE_SAMPLE_RATE / float(rate))), 1)
    if samples.size == 1:
        return np.repeat(samples, target_len).astype("float32")

    src_index = np.arange(samples.size, dtype="float64")
    dst_index = np.arange(target_len, dtype="float64") * (samples.size - 1) / max(target_len - 1, 1)
    resampled = np.interp(dst_index, src_index, samples.astype("float64"))
    return np.clip(resampled, -1.0, 1.0).astype("float32")


def format_live_time_label(seconds: Any) -> str:
    """把秒数格式化为 `MM:SS`（≥ 1 小时自动升级为 `HH:MM:SS`），四舍五入到整秒。"""
    try:
        total = int(math.floor(float(seconds or 0) + 0.5))
    except (TypeError, ValueError):
        total = 0
    total = max(total, 0)
    hours, remainder = divmod(total, 3600)
    mins, secs = divmod(remainder, 60)
    if hours:
        return f"{hours:02d}:{mins:02d}:{secs:02d}"
    return f"{mins:02d}:{secs:02d}"


def _even_sample(items: list[dict[str, Any]], limit: int) -> list[dict[str, Any]]:
    """按索引等间隔均匀采样，确保首条与末条必被选中且保持时间递增（绝不截丢后半节课）。"""
    total = len(items)
    if limit <= 0 or total == 0:
        return []
    if total <= limit:
        return list(items)
    if limit == 1:
        return [items[0]]
    step = (total - 1) / (limit - 1)
    picked: list[int] = []
    for index in range(limit):
        pos = min(max(int(round(index * step)), 0), total - 1)
        if not picked or pos > picked[-1]:
            picked.append(pos)
    return [items[pos] for pos in picked]


def build_live_transcript_text(
    segments: list[dict[str, Any]],
    *,
    max_chars: int = LIVE_TRANSCRIPT_MAX_CHARS,
    max_segments: int = LIVE_TRANSCRIPT_MAX_SEGMENTS,
) -> dict[str, Any]:
    """把内存逐字稿渲染为带 `[MM:SS]` 时间戳的紧凑全文（超长直播课首 / 中 / 尾全覆盖）。

    与 `resource_service.extract_subtitle_range` 同款策略：先按字符预算与条数上限估算目标句数，
    再等间隔均匀采样；仍超预算则继续对半降采样（下限 3 句），最后按行等比截断。
    """
    cleaned: list[dict[str, Any]] = []
    for item in segments or []:
        if not isinstance(item, dict):
            continue
        text = str(item.get("text") or "").strip()
        if not text:
            continue
        try:
            start = max(float(item.get("start") or 0.0), 0.0)
            end = max(float(item.get("end") or start), start)
        except (TypeError, ValueError):
            start, end = 0.0, 0.0
        cleaned.append({"start": start, "end": end, "text": text})

    if not cleaned:
        return {
            "has_text": False,
            "text": "",
            "segment_count": 0,
            "source_label": "实时听写暂无内容",
        }

    budget = max(int(max_chars), 1)
    limit = max(int(max_segments), 1)

    def _render(items: list[dict[str, Any]]) -> list[str]:
        return [f"[{format_live_time_label(item['start'])}] {item['text']}" for item in items]

    preview = _render(cleaned)
    avg_chars = max(sum(len(line) for line in preview) / max(len(preview), 1), 12.0)
    target = min(limit, len(cleaned), max(int(budget // (avg_chars + 1)), 3))
    picked = _even_sample(cleaned, target)
    lines = _render(picked)

    while len(picked) > 3 and len("\n".join(lines)) > budget:
        picked = _even_sample(cleaned, max(len(picked) // 2, 3))
        lines = _render(picked)

    text = "\n".join(lines)
    if len(text) > budget:
        per_line = max(8, budget // max(len(lines), 1) - 2)
        text = "\n".join(
            line if len(line) <= per_line else line[: per_line - 1].rstrip() + "…"
            for line in lines
        )
    if len(text) > budget:
        text = text[:budget]

    sampled_note = f"，按时间均匀采样 {len(picked)} 句" if len(picked) < len(cleaned) else ""
    return {
        "has_text": bool(text.strip()),
        "text": text,
        "segment_count": len(picked),
        "source_label": f"实时听写逐字稿 {len(cleaned)} 句{sampled_note}",
    }


# --------------------------------------------------------------------------------------
# 三、状态机（单实例采集线程 + 内存逐字稿缓冲）
# --------------------------------------------------------------------------------------

_LOCK = threading.RLock()
_THREAD: threading.Thread | None = None
_CANCEL: threading.Event | None = None
_INSTALL_THREAD: threading.Thread | None = None
_SEGMENTS: list[dict[str, Any]] = []
_STATE: dict[str, Any] = {
    "recording": False,
    "language": asr_service.DEFAULT_LANGUAGE,
    "device_name": "",
    "elapsed_base": 0.0,
    "session_started": 0.0,
    "installing_audio": False,
    "error": "",
}


def audio_pkg_installed() -> bool:
    """轻量探测 97.8KB 音频轮子是否可用（绝不触发真实 import 开销）。"""
    try:
        return importlib.util.find_spec("pyaudiowpatch") is not None
    except (ImportError, ValueError):  # pragma: no cover - 异常环境兜底
        return False


def engine_ready() -> bool:
    """复用 `asr_service` 的 230MB SenseVoice + Silero VAD 就绪判定。"""
    try:
        return bool(asr_service.engine_ready())
    except Exception:  # pragma: no cover - 探测异常绝不阻断状态查询
        return False


def _elapsed_seconds() -> float:
    """累计听课时长（已完成课时 + 当前进行中课时），单实例秒级精度。"""
    with _LOCK:
        base = float(_STATE.get("elapsed_base") or 0.0)
        started = float(_STATE.get("session_started") or 0.0)
        recording = bool(_STATE.get("recording"))
    if recording and started > 0:
        base += max(time.monotonic() - started, 0.0)
    return round(max(base, 0.0), 1)


def _finalize_session() -> None:
    """收尾当前课时：把本次时长累加进 `elapsed_base`，并把录制标记复位（幂等）。"""
    with _LOCK:
        started = float(_STATE.get("session_started") or 0.0)
        if started > 0:
            elapsed = max(time.monotonic() - started, 0.0)
            base = float(_STATE.get("elapsed_base") or 0.0) + elapsed
            _STATE["elapsed_base"] = min(base, float(LIVE_MAX_SECONDS))
        _STATE["session_started"] = 0.0
        _STATE["recording"] = False


def _append_segment(start: float, end: float, text: str) -> None:
    """清洗后追加一段实时字幕（纯标点 / 空白段直接丢弃，绝不污染逐字稿）。"""
    cleaned = asr_service.clean_segment_text(text)
    if not cleaned:
        return
    try:
        start_sec = max(float(start), 0.0)
        end_sec = max(float(end), start_sec)
    except (TypeError, ValueError):
        start_sec, end_sec = 0.0, 0.0
    with _LOCK:
        _SEGMENTS.append({"start": start_sec, "end": end_sec, "text": cleaned})


def _segment_payload(item: dict[str, Any]) -> dict[str, Any]:
    """把内部片段转为 `LiveAsrSegmentOut` 字段（附 `MM:SS` 标签）。"""
    start = float(item.get("start") or 0.0)
    end = float(item.get("end") or start)
    return {
        "start": round(start, 2),
        "end": round(end, 2),
        "label": format_live_time_label(start),
        "text": str(item.get("text") or ""),
    }


def get_status() -> dict[str, Any]:
    """聚合实时听课状态（严格对齐 `LiveAsrStatusOut`）。"""
    pkg = audio_pkg_installed()
    engine = engine_ready()
    elapsed = _elapsed_seconds()
    with _LOCK:
        recording = bool(_STATE.get("recording"))
        installing_audio = bool(_STATE.get("installing_audio"))
        language = str(_STATE.get("language") or asr_service.DEFAULT_LANGUAGE)
        device_name = str(_STATE.get("device_name") or "")
        error = str(_STATE.get("error") or "")
        segments = list(_SEGMENTS)
    recent = [_segment_payload(item) for item in segments[-LIVE_RECENT_SEGMENTS:]]
    return {
        "audio_pkg_installed": pkg,
        "asr_engine_ready": engine,
        "ready": bool(pkg and engine),
        "installing_audio": installing_audio,
        "recording": recording,
        "language": language,
        "device_name": device_name,
        "elapsed_sec": elapsed,
        "segment_count": len(segments),
        "transcript_chars": sum(len(str(item.get("text") or "")) for item in segments),
        "recent_segments": recent,
        "error": error,
    }


def get_transcript_snapshot() -> dict[str, Any]:
    """返回当前累积逐字稿快照（录制中同样可读，绝不打断采集）。"""
    elapsed = _elapsed_seconds()
    with _LOCK:
        segments = [dict(item) for item in _SEGMENTS]
        recording = bool(_STATE.get("recording"))
    return {
        "segments": segments,
        "segment_count": len(segments),
        "elapsed_sec": elapsed,
        "recording": recording,
    }


# --------------------------------------------------------------------------------------
# 四、按需安装 97.8KB 音频模块（后台守护线程 + 幂等防重入）
# --------------------------------------------------------------------------------------

def _run_pip_install_audio() -> None:
    """真实执行 `[sys.executable, "-m", "pip", "install", "PyAudioWPatch"]`（单测整体 Mock）。"""
    proc = subprocess.run(  # noqa: S603 - 解释器与包名全部由代码常量决定，无 shell 注入面
        [sys.executable, "-m", "pip", "install", AUDIO_PACKAGE_NAME],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=AUDIO_INSTALL_TIMEOUT_SECONDS,
    )
    if proc.returncode != 0:
        tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
        raise RuntimeError(" | ".join(tail) or "pip 返回非零状态")


def _install_audio_worker() -> None:
    """后台安装音频模块：成功后刷新 import 缓存，失败写中文提示，绝不抛出线程异常。"""
    try:
        _run_pip_install_audio()
        importlib.invalidate_caches()
        logger.info("音频采集模块 PyAudioWPatch 安装完成。")
    except Exception as exc:  # noqa: BLE001 - 网络 / 超时 / 权限异常统一中文提示
        logger.warning("音频采集模块安装失败：%s", exc)
        with _LOCK:
            _STATE["error"] = INSTALL_FAILED_DETAIL
    finally:
        with _LOCK:
            _STATE["installing_audio"] = False


def install_audio_package() -> dict[str, Any]:
    """幂等触发后台安装 97.8KB 音频模块，立即返回最新状态（绝不阻塞请求）。"""
    global _INSTALL_THREAD
    with _LOCK:
        if audio_pkg_installed():
            return get_status()
        if _STATE.get("installing_audio"):
            return get_status()
        _STATE["installing_audio"] = True
        _STATE["error"] = ""
        thread = threading.Thread(
            target=_install_audio_worker,
            daemon=True,
            name="live-asr-pip",
        )
        _INSTALL_THREAD = thread
        thread.start()
    return get_status()


# --------------------------------------------------------------------------------------
# 五、环回采集 + 实时识别（真实设备路径，单测整体替换 `_run_capture_session`）
# --------------------------------------------------------------------------------------

def _resolve_vad_window_size(vad: Any, vad_config: Any) -> int:
    """兼容不同 sherpa-onnx 版本，解析 Silero VAD 的滑窗采样数（默认 512）。"""
    for owner in (vad, getattr(vad, "config", None), vad_config, getattr(vad_config, "silero_vad", None)):
        value = getattr(owner, "window_size", None) if owner is not None else None
        try:
            size = int(value)
        except (TypeError, ValueError):
            continue
        if size > 0:
            return size
    return LIVE_VAD_WINDOW_SIZE


def _drain_vad(vad: Any, recognizer: Any, offset_sec: float) -> None:
    """实时排空 VAD 队列：逐段解码 → 清洗 → 带全局时间偏移追加内存片段。"""
    while not vad.empty():
        segment = vad.front
        samples = segment.samples
        recognizer_stream = recognizer.create_stream()
        recognizer_stream.accept_waveform(LIVE_SAMPLE_RATE, samples)
        recognizer.decode_stream(recognizer_stream)
        local_start = max(float(getattr(segment, "start", 0) or 0) / LIVE_SAMPLE_RATE, 0.0)
        local_end = local_start + float(len(samples)) / LIVE_SAMPLE_RATE
        _append_segment(
            offset_sec + local_start,
            offset_sec + local_end,
            str(recognizer_stream.result.text or ""),
        )
        vad.pop()


def _run_capture_session(cancel: threading.Event, language: str, offset_sec: float) -> None:
    """真实 WASAPI 环回采集主循环（单测对本函数整体 Mock，绝不打开真实音频设备）。"""
    import numpy as np
    import pyaudiowpatch
    import sherpa_onnx

    model_dir = asr_service.get_model_dir()
    vad_config = sherpa_onnx.VadModelConfig()
    vad_config.silero_vad.model = str(model_dir / "silero_vad.onnx")
    vad_config.silero_vad.threshold = asr_service.VAD_THRESHOLD
    vad_config.silero_vad.min_silence_duration = asr_service.VAD_MIN_SILENCE_SECONDS
    vad_config.silero_vad.min_speech_duration = asr_service.VAD_MIN_SPEECH_SECONDS
    vad_config.silero_vad.max_speech_duration = asr_service.VAD_MAX_SPEECH_SECONDS
    vad_config.sample_rate = LIVE_SAMPLE_RATE
    vad_config.num_threads = 1

    vad = sherpa_onnx.VoiceActivityDetector(vad_config, buffer_size_in_seconds=30)
    window_size = _resolve_vad_window_size(vad, vad_config)
    threads = min(max((os.cpu_count() or 4) // 2, 2), 6)
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_dir / "model.int8.onnx"),
        tokens=str(model_dir / "tokens.txt"),
        language="" if language == asr_service.DEFAULT_LANGUAGE else language,
        use_itn=True,
        num_threads=threads,
        debug=False,
    )

    pending = np.zeros(0, dtype="float32")
    fed = 0

    with pyaudiowpatch.PyAudio() as pa:
        try:
            device = pa.get_default_wasapi_loopback()
        except Exception as exc:  # noqa: BLE001 - 无 WASAPI 主机 / 无输出设备时给出中文引导
            logger.info("未找到系统默认输出环回设备：%s", exc)
            raise LiveAsrError(400, DEVICE_MISSING_DETAIL) from exc
        if not device:
            raise LiveAsrError(400, DEVICE_MISSING_DETAIL)
        src_rate = int(device.get("defaultSampleRate") or 48000)
        channels = max(int(device.get("maxInputChannels") or 2), 1)
        chunk_frames = max(int(src_rate * LIVE_CHUNK_SECONDS), 160)
        with _LOCK:
            _STATE["device_name"] = str(device.get("name") or "")

        try:
            stream = pa.open(
                format=pyaudiowpatch.paInt16,
                channels=channels,
                rate=src_rate,
                frames_per_buffer=chunk_frames,
                input=True,
                input_device_index=int(device["index"]),
            )
        except Exception as exc:  # noqa: BLE001 - 设备被独占 / 采样率不支持
            logger.warning("打开系统声音环回设备失败：%s", exc)
            raise LiveAsrError(400, DEVICE_BUSY_DETAIL) from exc

        with stream:
            while not cancel.is_set():
                try:
                    raw = stream.read(chunk_frames, exception_on_overflow=False)
                except Exception as exc:  # noqa: BLE001 - 设备拔出 / 切换输出时平滑收尾
                    logger.info("系统声音环回读取中断，准备收尾：%s", exc)
                    break

                samples = resample_audio_to_16k_mono(
                    raw,
                    src_rate=src_rate,
                    channels=channels,
                    sample_width=2,
                )
                if samples.size == 0:
                    continue
                pending = np.concatenate([pending, samples])
                while pending.size >= window_size:
                    chunk = pending[:window_size]
                    pending = pending[window_size:]
                    vad.accept_waveform(chunk)
                    fed += window_size
                    _drain_vad(vad, recognizer, offset_sec)
                if fed / LIVE_SAMPLE_RATE >= LIVE_MAX_SECONDS:
                    with _LOCK:
                        _STATE["error"] = AUTO_STOP_DETAIL
                    cancel.set()
                    break

            # 停止时排空尾段，绝不丢掉最后半句话
            if pending.size:
                vad.accept_waveform(pending)
            vad.flush()
            _drain_vad(vad, recognizer, offset_sec)


def _capture_worker(cancel: threading.Event, language: str, offset_sec: float) -> None:
    """采集守护线程：统一异常翻译为中文并保证任何分支都精准收尾课时。"""
    try:
        _run_capture_session(cancel, language, offset_sec)
    except _LiveCancelled:
        pass
    except LiveAsrError as exc:
        with _LOCK:
            _STATE["error"] = exc.detail
    except Exception as exc:  # noqa: BLE001 - 任何异常都不崩溃，只落中文提示
        logger.exception("实时听课采集异常：%s", exc)
        with _LOCK:
            _STATE["error"] = "实时听课过程中出现异常，请停止后重新开启。"
    finally:
        _finalize_session()


# --------------------------------------------------------------------------------------
# 六、启停与清空
# --------------------------------------------------------------------------------------

def start(
    language: str = asr_service.DEFAULT_LANGUAGE,
    clear_previous: bool = False,
) -> dict[str, Any]:
    """开启实时听课（已在录制中幂等返回当前状态）；未装引擎或音频模块返回中文 400。"""
    lang = str(language or asr_service.DEFAULT_LANGUAGE).strip().lower()
    if lang not in asr_service.SUPPORTED_LANGUAGES:
        lang = asr_service.DEFAULT_LANGUAGE

    if not asr_service.engine_ready():
        raise LiveAsrError(400, ENGINE_MISSING_DETAIL)
    if not audio_pkg_installed():
        raise LiveAsrError(400, AUDIO_PKG_MISSING_DETAIL)

    global _THREAD, _CANCEL
    with _LOCK:
        if _STATE.get("recording"):
            return get_status()
        previous = _THREAD

    # 上一段刚停止仍在收尾：等它彻底退出（绝不并发开两条采集线程）
    if previous is not None and previous.is_alive():
        previous.join(timeout=LIVE_STOP_JOIN_SECONDS)

    with _LOCK:
        if _STATE.get("recording"):
            return get_status()
        if clear_previous:
            _SEGMENTS.clear()
            _STATE["elapsed_base"] = 0.0
        offset_sec = float(_STATE.get("elapsed_base") or 0.0)
        cancel = threading.Event()
        _CANCEL = cancel
        _STATE.update(
            recording=True,
            language=lang,
            error="",
            session_started=time.monotonic(),
        )
        thread = threading.Thread(
            target=_capture_worker,
            args=(cancel, lang, offset_sec),
            daemon=True,
            name="live-asr-capture",
        )
        _THREAD = thread
        thread.start()
    return get_status()


def stop() -> dict[str, Any]:
    """停止环回采集、`vad.flush()` 排空尾段并释放设备，返回最新状态（未在录也幂等）。"""
    global _CANCEL, _THREAD
    with _LOCK:
        cancel = _CANCEL
        thread = _THREAD
        recording = bool(_STATE.get("recording"))
    if cancel is not None:
        cancel.set()
    if recording or (thread is not None and thread.is_alive()):
        if thread is not None and thread.is_alive():
            thread.join(timeout=LIVE_STOP_JOIN_SECONDS)
    _finalize_session()
    return get_status()


def clear() -> dict[str, Any]:
    """清空内存逐字稿缓冲与累计时长（录制中返回 409 中文提示）。"""
    with _LOCK:
        if _STATE.get("recording"):
            raise LiveAsrError(409, RECORDING_CLEAR_DETAIL)
        _SEGMENTS.clear()
        _STATE["elapsed_base"] = 0.0
        _STATE["error"] = ""
    return get_status()
