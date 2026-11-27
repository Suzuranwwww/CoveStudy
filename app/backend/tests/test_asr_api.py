"""Phase 3 · T3.1d 选装离线听课引擎与单视频转写 + T3.2c WASAPI 实时听课全链路隔离测试。

隔离铁律（红线 `T-05`）：
* 全部数据目录经 `AI_STUDY_DB_PATH` 的父目录（`tmp_path`）动态解析，绝不触碰真实 `data/`；
* **零真实 pip、零真实联网下载、零真实音频解码 / 录音**：`_run_pip_install` / `_open_url` /
  `_transcribe_stream` / `_run_capture_session` / `_run_pip_install_audio` 全部本地 Mock，
  `sherpa_onnx` 与 `av` 用假模块注入 `sys.modules`。

覆盖范围：
1. 状态探测（依赖缺失 / 模型未就绪 / `install_dir` 相对展示路径）；
2. 3 文件流式安装成功、主源失败自动回退备源、幂等防重入、取消清理 `.part`、失败中文提示；
3. 卸载模型与安装 / 转写中 409 冲突；
4. 文本清洗纯函数（标签剥离、纯标点丢弃、重复短句折叠）；
5. 流式解码管线（512 采样滑窗 + 循环内排空 VAD + 流尾 flush）；
6. 流式转写进度、原子写 `.srt`、自动挂库、已有字幕秒返复用、无引擎 400、取消；
7. 删除资料只删托管 `transcripts/` 内 `.srt`，绝不碰用户自有字幕与原视频；
8. 长字幕按时间跨度均匀采样，开头 / 中段 / 结尾全覆盖；
9. T3.2c 环回 PCM 重采样纯函数、长逐字稿均匀采样、`/api/asr/live/*` 状态 / 装包 / 400 / 启停续录 / 409。
"""

from __future__ import annotations

import re
import sys
import time
import types
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import numpy as np
import pytest

from backend.services import asr_service, live_asr_service, resource_service

_CJK_RE = re.compile(r"[\u4e00-\u9fff]")

_MODEL_PAYLOAD = b"M" * (1024 * 1024 + 2048)
_TOKENS_PAYLOAD = b"t" * 4096
_VAD_PAYLOAD = b"v" * (128 * 1024)


def _assert_chinese(text: str) -> None:
    """断言提示文本包含可读中文，而非裸英文堆栈。"""
    assert _CJK_RE.search(text), f"期望中文提示，实际收到：{text!r}"


def _wait_until(predicate, timeout: float = 8.0) -> bool:
    """轮询等待后台线程状态收敛（绝不依赖固定 sleep 时长）。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return False


@pytest.fixture(autouse=True)
def _reset_asr_state():
    """每个用例前后重置安装状态机、任务注册表与实时听课状态，杜绝跨用例串味。"""
    asr_service._INSTALL_STATE.update(
        installing=False,
        stage="idle",
        progress_pct=0,
        downloaded_mb=0.0,
        log_tail=[],
        error="",
    )
    asr_service._INSTALL_THREAD = None
    asr_service._INSTALL_CANCEL = None
    asr_service._JOBS.clear()
    asr_service._JOB_THREADS.clear()
    asr_service._JOB_CANCELS.clear()

    _reset_live_state()
    yield
    for cancel in list(asr_service._JOB_CANCELS.values()):
        cancel.set()
    live_cancel = live_asr_service._CANCEL
    if live_cancel is not None:
        live_cancel.set()
    threads = [
        asr_service._INSTALL_THREAD,
        *asr_service._JOB_THREADS.values(),
        live_asr_service._THREAD,
        live_asr_service._INSTALL_THREAD,
    ]
    for thread in threads:
        if thread is not None and thread.is_alive():
            thread.join(timeout=3.0)
    _reset_live_state()


def _reset_live_state() -> None:
    """把实时听课模块恢复到「全新未录制」的内存态。"""
    live_asr_service._SEGMENTS.clear()
    live_asr_service._THREAD = None
    live_asr_service._CANCEL = None
    live_asr_service._INSTALL_THREAD = None
    live_asr_service._STATE.update(
        recording=False,
        language="auto",
        device_name="",
        elapsed_base=0.0,
        session_started=0.0,
        installing_audio=False,
        error="",
    )


# --------------------------------------------------------------------------------------
# 一、测试素材与 Mock 工具
# --------------------------------------------------------------------------------------

class _FakeResponse:
    """模拟 `urlopen` 返回对象：支持上下文管理与 256KB 分块读取。"""

    def __init__(self, payload: bytes, on_read=None) -> None:
        self._payload = payload
        self._offset = 0
        self._on_read = on_read

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *_exc: Any) -> None:
        return None

    def read(self, size: int = -1) -> bytes:
        end = len(self._payload) if size is None or size < 0 else min(self._offset + size, len(self._payload))
        chunk = self._payload[self._offset : end]
        self._offset = end
        if self._on_read is not None:
            self._on_read()
        return chunk


def _payload_for(url: str) -> bytes:
    """按文件名返回满足尺寸阈值的假下载内容。"""
    if url.endswith("model.int8.onnx"):
        return _MODEL_PAYLOAD
    if url.endswith("tokens.txt"):
        return _TOKENS_PAYLOAD
    return _VAD_PAYLOAD


def _install_fake_downloader(monkeypatch, *, fail_mirror: bool = False, on_read=None) -> list[str]:
    """替换 `_open_url`，记录每次尝试的主机名，绝不真实联网。"""
    visited: list[str] = []

    def _fake_open(url: str, timeout: float = 30.0):
        host = url.split("/")[2]
        visited.append(host)
        if fail_mirror and host == "hf-mirror.com":
            raise OSError("mock mirror down")
        return _FakeResponse(_payload_for(url), on_read=on_read)

    monkeypatch.setattr(asr_service, "_open_url", _fake_open)
    return visited


def _write_ready_model(data_dir: Path) -> Path:
    """在临时数据目录直接写入满足阈值的三件套，模拟「模型已就绪」。"""
    model_dir = data_dir / "models" / "asr" / "sensevoice-small"
    model_dir.mkdir(parents=True, exist_ok=True)
    (model_dir / "model.int8.onnx").write_bytes(_MODEL_PAYLOAD)
    (model_dir / "tokens.txt").write_bytes(_TOKENS_PAYLOAD)
    (model_dir / "silero_vad.onnx").write_bytes(_VAD_PAYLOAD)
    return model_dir


def _create_video_resource(client, path: Path, *, subtitle_path: str = "") -> dict[str, Any]:
    """登记一条本地视频资料（假视频字节足够通过后缀与存在性校验）。"""
    path.write_bytes(b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 2048)
    payload: dict[str, Any] = {
        "resource_type": "video",
        "source_path": str(path),
        "title": "考公资料分析第 3 讲",
    }
    if subtitle_path:
        payload["subtitle_path"] = subtitle_path
    resp = client.post("/api/resources", json=payload)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _assert_no_part_files(data_dir: Path) -> None:
    """断言模型目录下没有任何残留 `.part` 半截文件。"""
    root = data_dir / "models" / "asr"
    assert list(root.rglob("*.part")) == []


# --------------------------------------------------------------------------------------
# 二、状态探测
# --------------------------------------------------------------------------------------

def test_asr_status_is_idle_and_hides_absolute_path(client, monkeypatch):
    """全新环境：依赖未装、模型未就绪、stage=idle，且 install_dir 只返回相对展示路径。"""
    monkeypatch.setattr(asr_service, "packages_installed", lambda: False)

    resp = client.get("/api/asr/status")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ready"] is False
    assert body["packages_installed"] is False
    assert body["model_ready"] is False
    assert body["installing"] is False
    assert body["stage"] == "idle"
    assert body["install_dir"] == "data/models/asr/sensevoice-small"
    assert body["total_mb"] == 230.17
    assert body["engine_name"] == "SenseVoice-Small (ONNX int8)"
    assert body["log_tail"] == []
    assert body["error"] == ""

    # 绝不泄露本机绝对路径 / 用户名 / 盘符
    assert ":" not in body["install_dir"]
    assert "Users" not in resp.text
    assert "ai_study.db" not in resp.text


# --------------------------------------------------------------------------------------
# 三、一键安装：成功 / 回退 / 幂等 / 取消 / 失败
# --------------------------------------------------------------------------------------

def test_asr_install_downloads_three_files_streams_log_and_becomes_ready(client, monkeypatch, tmp_path):
    """缺包 + 缺模型：先补依赖再仅下载 3 个文件，进度收敛 100% 且日志保留最近 20 行。"""
    package_state = {"installed": False}
    monkeypatch.setattr(asr_service, "packages_installed", lambda: package_state["installed"])
    pip_calls: list[str] = []

    def _fake_pip(log_append, should_cancel):
        for index in range(30):
            log_append(f"pip 输出第 {index} 行")
        pip_calls.append("pip")
        package_state["installed"] = True

    monkeypatch.setattr(asr_service, "_run_pip_install", _fake_pip)
    visited = _install_fake_downloader(monkeypatch)

    resp = client.post("/api/asr/install", json={"model_name": "sensevoice-small"})
    assert resp.status_code == 200
    assert resp.json()["installing"] is True

    assert _wait_until(lambda: client.get("/api/asr/status").json()["stage"] == "ready")
    body = client.get("/api/asr/status").json()
    assert body["ready"] is True
    assert body["packages_installed"] is True
    assert body["model_ready"] is True
    assert body["progress_pct"] == 100
    assert body["downloaded_mb"] == 230.17
    assert len(body["log_tail"]) == 20
    assert any(line.startswith("pip 输出第") for line in body["log_tail"])
    assert body["log_tail"][-1] == "离线听课引擎已就绪，可直接使用语音转写。"

    model_dir = tmp_path / "models" / "asr" / "sensevoice-small"
    for name in ("model.int8.onnx", "tokens.txt", "silero_vad.onnx"):
        assert (model_dir / name).is_file()
    assert pip_calls == ["pip"]
    assert visited.count("hf-mirror.com") >= 3
    _assert_no_part_files(tmp_path)


def test_asr_install_falls_back_to_official_huggingface(client, monkeypatch, tmp_path):
    """主镜像 hf-mirror.com 全挂时，自动回退 huggingface.co 备源并成功就绪。"""
    monkeypatch.setattr(asr_service, "packages_installed", lambda: True)
    visited = _install_fake_downloader(monkeypatch, fail_mirror=True)

    resp = client.post("/api/asr/install", json={})
    assert resp.status_code == 200
    assert _wait_until(lambda: client.get("/api/asr/status").json()["stage"] == "ready")

    assert "hf-mirror.com" in visited
    assert "huggingface.co" in visited
    assert (tmp_path / "models" / "asr" / "sensevoice-small" / "model.int8.onnx").is_file()
    _assert_no_part_files(tmp_path)


def test_asr_install_is_idempotent_and_cancel_marks_cancelled(client, monkeypatch, tmp_path):
    """安装中重复点击幂等复用同一任务；取消后状态置 cancelled 且清理 `.part`。"""
    monkeypatch.setattr(asr_service, "packages_installed", lambda: False)
    started = {"count": 0}

    def _slow_pip(log_append, should_cancel):
        started["count"] += 1
        log_append("pip 正在安装…")
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            if should_cancel():
                return
            time.sleep(0.02)

    monkeypatch.setattr(asr_service, "_run_pip_install", _slow_pip)
    _install_fake_downloader(monkeypatch)

    first = client.post("/api/asr/install", json={}).json()
    second = client.post("/api/asr/install", json={}).json()
    assert first["installing"] is True
    assert second["installing"] is True
    assert started["count"] == 1

    cancelled = client.post("/api/asr/install/cancel").json()
    assert cancelled["installing"] is False
    assert cancelled["stage"] == "cancelled"
    _assert_no_part_files(tmp_path)


def test_asr_cancel_during_download_cleans_part_file(client, monkeypatch, tmp_path):
    """下载途中取消：立刻中止、删除 `.part`，绝不留下半截文件。"""
    monkeypatch.setattr(asr_service, "packages_installed", lambda: True)

    def _cancel_on_first_chunk() -> None:
        asr_service.cancel_install()

    _install_fake_downloader(monkeypatch, on_read=_cancel_on_first_chunk)

    client.post("/api/asr/install", json={})
    assert _wait_until(lambda: client.get("/api/asr/status").json()["stage"] == "cancelled")

    body = client.get("/api/asr/status").json()
    assert body["installing"] is False
    assert body["ready"] is False
    assert _CJK_RE.search(body["error"])
    _assert_no_part_files(tmp_path)
    assert not (tmp_path / "models" / "asr" / "sensevoice-small" / "model.int8.onnx").exists()


def test_asr_install_failure_reports_chinese_error(client, monkeypatch, tmp_path):
    """主源与备源全部失败：stage=failed 且 error 为通俗中文提示，不抛 500。"""
    monkeypatch.setattr(asr_service, "packages_installed", lambda: True)

    def _always_fail(url: str, timeout: float = 30.0):
        raise OSError("mock network down")

    monkeypatch.setattr(asr_service, "_open_url", _always_fail)

    client.post("/api/asr/install", json={})
    assert _wait_until(lambda: client.get("/api/asr/status").json()["stage"] == "failed")

    body = client.get("/api/asr/status").json()
    assert body["installing"] is False
    assert "下载" in body["error"]
    _assert_chinese(body["error"])
    _assert_no_part_files(tmp_path)


# --------------------------------------------------------------------------------------
# 四、卸载模型与冲突保护
# --------------------------------------------------------------------------------------

def test_asr_delete_model_conflicts_and_frees_space(client, monkeypatch, tmp_path):
    """安装 / 转写进行中返回 409 中文；空闲时可安全删除并返回释放空间。"""
    _write_ready_model(tmp_path)

    monkeypatch.setattr(asr_service, "is_installing", lambda: True)
    conflict = client.delete("/api/asr/model")
    assert conflict.status_code == 409
    _assert_chinese(conflict.json()["detail"])

    monkeypatch.setattr(asr_service, "is_installing", lambda: False)
    monkeypatch.setattr(asr_service, "any_transcribe_running", lambda: True)
    conflict2 = client.delete("/api/asr/model")
    assert conflict2.status_code == 409
    _assert_chinese(conflict2.json()["detail"])

    monkeypatch.setattr(asr_service, "any_transcribe_running", lambda: False)
    ok = client.delete("/api/asr/model")
    assert ok.status_code == 200
    body = ok.json()
    assert body["deleted"] is True
    assert body["freed_mb"] > 1.0
    assert not (tmp_path / "models" / "asr").exists()


# --------------------------------------------------------------------------------------
# 五、文本清洗纯函数
# --------------------------------------------------------------------------------------

def test_clean_segment_text_strips_tags_and_drops_punctuation_only():
    """剥离残余 `<|...|>` 标签、压缩空白，纯标点 / 空串一律丢弃。"""
    assert asr_service.clean_segment_text("<|zh|><|NEUTRAL|>洛必达法则的三个前提") == "洛必达法则的三个前提"
    assert asr_service.clean_segment_text("  <|en|>  hello   world  ") == "hello world"
    assert asr_service.clean_segment_text("。。。，！？") == ""
    assert asr_service.clean_segment_text("   ") == ""
    assert asr_service.clean_segment_text("<|nospeech|>") == ""


def test_clean_segments_collapses_repeated_short_sentences():
    """完全相同的 2~18 字短句连续重复 ≥3 次时折叠为首尾两段；正常长句不受影响。"""
    raw = [
        {"start": 0.0, "end": 1.0, "text": "<|zh|>谢谢观看"},
        {"start": 1.0, "end": 2.0, "text": "谢谢观看"},
        {"start": 2.0, "end": 3.0, "text": "谢谢观看"},
        {"start": 3.0, "end": 4.0, "text": "谢谢观看"},
        {"start": 4.0, "end": 6.0, "text": "第一句正常课程内容，讲解基期量与拉动增长率。"},
        {"start": 6.0, "end": 7.0, "text": "。。。"},
        {"start": 7.0, "end": 8.0, "text": "第一句正常课程内容，讲解基期量与拉动增长率。"},
    ]
    cleaned = asr_service.clean_segments(raw)

    texts = [item["text"] for item in cleaned]
    assert texts.count("谢谢观看") == 2
    assert texts[0] == "谢谢观看"
    assert texts[1] == "谢谢观看"
    # 纯标点段被丢弃；非连续重复的长句各自保留
    assert "。。。" not in texts
    assert texts.count("第一句正常课程内容，讲解基期量与拉动增长率。") == 2
    assert all(item["end"] >= item["start"] for item in cleaned)


# --------------------------------------------------------------------------------------
# 六、流式解码管线（512 滑窗 + 循环内排空 + 流尾 flush）
# --------------------------------------------------------------------------------------

def test_transcribe_stream_feeds_512_windows_and_flushes_vad(monkeypatch, tmp_path):
    """用假 `av` / `sherpa_onnx` 模块验证：512 采样滑窗、循环内排空 VAD、流尾 flush 全部生效。"""
    import numpy as np

    stats = {"windows": [], "flushed": False}

    class _FakeFrame:
        def __init__(self, samples) -> None:
            self._samples = samples

        def to_ndarray(self):
            return np.asarray([self._samples], dtype="float32")

    class _FakeResampler:
        def __init__(self, **kwargs: Any) -> None:
            self.kwargs = kwargs

        def resample(self, frame):
            if frame is None:
                return []
            return [_FakeFrame(frame)]

    class _FakeContainer:
        duration = 10_000_000
        streams = [SimpleNamespace(type="audio")]

        def __enter__(self):
            return self

        def __exit__(self, *_exc: Any) -> None:
            return None

        def decode(self, _stream):
            for _ in range(20):
                yield np.ones(1600, dtype="float32")

    class _FakeVad:
        def __init__(self, config, buffer_size_in_seconds: int = 60) -> None:
            self.config = config
            self.queue: list[Any] = []
            self.accepted = 0

        def accept_waveform(self, chunk) -> None:
            stats["windows"].append(int(len(chunk)))
            self.accepted += int(len(chunk))
            if self.accepted >= 2048:
                self.queue.append(
                    SimpleNamespace(start=self.accepted - 2048, samples=np.ones(2048, dtype="float32"))
                )
                self.accepted = 0

        def empty(self) -> bool:
            return not self.queue

        @property
        def front(self):
            return self.queue[0]

        def pop(self) -> None:
            self.queue.pop(0)

        def flush(self) -> None:
            stats["flushed"] = True

    class _FakeStream:
        def __init__(self) -> None:
            self.result = SimpleNamespace(text="")

        def accept_waveform(self, _rate, _samples) -> None:
            return None

        def decode_stream(self, stream) -> None:
            stream.result = SimpleNamespace(text="<|zh|>识别片段")

    class _FakeRecognizer:
        @classmethod
        def from_sense_voice(cls, **kwargs: Any):
            stats["recognizer"] = kwargs
            return cls()

        def create_stream(self):
            return _FakeStream()

        def decode_stream(self, stream) -> None:
            stream.result = SimpleNamespace(text="<|zh|>识别片段")

    class _FakeVadConfig:
        def __init__(self) -> None:
            self.silero_vad = SimpleNamespace(window_size=512)
            self.sample_rate = 0
            self.num_threads = 0

    av_module = types.SimpleNamespace(
        open=lambda _path: _FakeContainer(),
        AudioResampler=_FakeResampler,
    )
    sherpa_module = types.SimpleNamespace(
        VadModelConfig=_FakeVadConfig,
        VoiceActivityDetector=_FakeVad,
        OfflineRecognizer=_FakeRecognizer,
    )
    monkeypatch.setitem(sys.modules, "av", av_module)
    monkeypatch.setitem(sys.modules, "sherpa_onnx", sherpa_module)
    _write_ready_model(tmp_path)

    progress: list[tuple[float, float, int]] = []
    segments = asr_service._transcribe_stream(
        tmp_path / "lesson.mp4",
        "auto",
        lambda current, total, count: progress.append((current, total, count)),
        lambda: False,
    )

    assert stats["windows"]
    # 512 采样滑窗恒定喂入，仅末尾不足一窗的余量可能小于 512
    assert all(size == 512 for size in stats["windows"][:-1])
    assert 0 < stats["windows"][-1] <= 512
    assert stats["flushed"] is True
    assert len(segments) >= 5
    assert all(item["text"] == "<|zh|>识别片段" for item in segments)
    assert progress
    assert progress[-1][1] == pytest.approx(10.0)
    assert progress[-1][2] == len(segments)
    # 语种 auto 必须传空串给 SenseVoice（自动兼容中英混讲）
    assert stats["recognizer"]["language"] == ""
    assert stats["recognizer"]["use_itn"] is True
    assert 2 <= stats["recognizer"]["num_threads"] <= 6


# --------------------------------------------------------------------------------------
# 七、单视频转写：进度 / 原子落盘 / 自动挂库 / 复用 / 400 / 取消
# --------------------------------------------------------------------------------------

def _fake_transcribe_stream(segments: list[dict[str, Any]], total: float = 120.0):
    """构造带进度回调的假流式转写（模拟真实管线逐段上报）。"""

    def _inner(source_path, language, on_progress, should_cancel):
        on_progress(0.0, total, 0)
        for index, item in enumerate(segments, start=1):
            on_progress(item["end"], total, index)
        return list(segments)

    return _inner


def test_transcribe_writes_atomic_srt_and_binds_to_resource(client, monkeypatch, tmp_path):
    """流式进度实时刷新，完成后原子写 `transcripts/res_<id>.srt` 并自动挂到 `subtitle_path`。"""
    _write_ready_model(tmp_path)
    monkeypatch.setattr(asr_service, "packages_installed", lambda: True)
    video = _create_video_resource(client, tmp_path / "analysis_03.mp4")
    monkeypatch.setattr(
        asr_service,
        "_transcribe_stream",
        _fake_transcribe_stream(
            [
                {"start": 0.0, "end": 2.5, "text": "<|zh|>基期量的三种速算方法"},
                {"start": 2.5, "end": 5.0, "text": "第一个方法是化除为乘"},
                {"start": 5.0, "end": 6.0, "text": "谢谢观看"},
                {"start": 6.0, "end": 7.0, "text": "谢谢观看"},
                {"start": 7.0, "end": 8.0, "text": "谢谢观看"},
            ]
        ),
    )

    resp = client.post(f"/api/resources/{video['id']}/transcribe", json={"language": "auto"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "running"

    assert _wait_until(
        lambda: client.get(f"/api/resources/{video['id']}/transcribe/status").json()["status"] == "done"
    )
    job = client.get(f"/api/resources/{video['id']}/transcribe/status").json()
    assert job["progress_pct"] == 100
    assert job["segment_count"] == 4  # 3 条正常 + 重复段折叠后的首尾 2 条 → 共 4 条
    assert job["reused_existing"] is False

    srt_path = tmp_path / "transcripts" / f"res_{video['id']}.srt"
    assert job["subtitle_path"] == str(srt_path)
    assert srt_path.is_file()
    content = srt_path.read_text(encoding="utf-8")
    assert "<|" not in content
    assert "1\n00:00:00,000 --> 00:00:02,500\n基期量的三种速算方法" in content
    assert not list(srt_path.parent.glob("*.tmp"))

    detail = client.get(f"/api/resources/{video['id']}").json()
    assert detail["subtitle_path"] == str(srt_path)
    assert detail["has_subtitle"] is True

    # 播放器字幕接口能直出标准 WebVTT
    vtt = client.get(f"/api/resources/{video['id']}/subtitle")
    assert vtt.status_code == 200
    assert vtt.text.startswith("WEBVTT")
    assert "基期量的三种速算方法" in vtt.text


def test_transcribe_reuses_existing_subtitle_without_engine(client, tmp_path):
    """已有可用字幕且 `force=false`：无需引擎即秒返完成态并标记 `reused_existing=True`。"""
    video_file = tmp_path / "reuse.mp4"
    srt_file = tmp_path / "reuse.srt"
    srt_file.write_text("1\n00:00:01,000 --> 00:00:02,000\n已有字幕\n", encoding="utf-8")
    video = _create_video_resource(client, video_file)

    resp = client.post(
        f"/api/resources/{video['id']}/transcribe",
        json={"language": "zh", "force": False},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "done"
    assert body["reused_existing"] is True
    assert body["progress_pct"] == 100
    assert body["subtitle_path"] == str(srt_file.resolve())


def test_transcribe_requires_engine_with_exact_chinese_hint(client, tmp_path):
    """引擎未安装且无可用字幕：返回 400 与契约逐字一致的引导文案。"""
    video = _create_video_resource(client, tmp_path / "no_engine.mp4")

    resp = client.post(f"/api/resources/{video['id']}/transcribe", json={"force": True})
    assert resp.status_code == 400
    assert resp.json()["detail"] == asr_service.NOT_INSTALLED_DETAIL
    assert "一键安装精准听课引擎（约 230MB）" in resp.json()["detail"]


def test_transcribe_guards_missing_and_non_video_resources(client, tmp_path):
    """资料不存在 404；PDF 资料 400；视频原文件被移走 400，全部为中文提示。"""
    missing = client.post("/api/resources/999999/transcribe", json={})
    assert missing.status_code == 404
    _assert_chinese(missing.json()["detail"])

    pdf_file = tmp_path / "handout.pdf"
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=595, height=842)
    with pdf_file.open("wb") as handle:
        writer.write(handle)
    pdf_res = client.post(
        "/api/resources",
        json={"resource_type": "pdf", "source_path": str(pdf_file), "title": "讲义"},
    ).json()
    not_video = client.post(f"/api/resources/{pdf_res['id']}/transcribe", json={})
    assert not_video.status_code == 400
    _assert_chinese(not_video.json()["detail"])

    video_file = tmp_path / "moved.mp4"
    video = _create_video_resource(client, video_file)
    video_file.unlink()
    gone = client.post(f"/api/resources/{video['id']}/transcribe", json={})
    assert gone.status_code == 400
    _assert_chinese(gone.json()["detail"])


def test_transcribe_cancel_marks_cancelled_and_keeps_no_partial_srt(client, monkeypatch, tmp_path):
    """取消转写：状态置 cancelled，且不产生半截 `.srt` / `.tmp`。"""
    _write_ready_model(tmp_path)
    monkeypatch.setattr(asr_service, "packages_installed", lambda: True)
    video = _create_video_resource(client, tmp_path / "cancel_me.mp4")

    def _blocking_stream(source_path, language, on_progress, should_cancel):
        on_progress(1.0, 600.0, 0)
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            if should_cancel():
                raise asr_service._JobCancelled
            time.sleep(0.02)
        return []

    monkeypatch.setattr(asr_service, "_transcribe_stream", _blocking_stream)

    assert client.post(f"/api/resources/{video['id']}/transcribe", json={}).status_code == 200
    cancelled = client.post(f"/api/resources/{video['id']}/transcribe/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"

    transcripts = tmp_path / "transcripts"
    assert not (transcripts / f"res_{video['id']}.srt").exists()
    assert not list(transcripts.glob("*.tmp")) if transcripts.is_dir() else True


# --------------------------------------------------------------------------------------
# 八、删除资料联动清理（只动托管目录）
# --------------------------------------------------------------------------------------

def test_delete_resource_removes_only_managed_transcripts(client, tmp_path):
    """删资料只删 `get_data_dir()/transcripts` 内托管 `.srt`，用户自有字幕与原视频完好无损。"""
    managed_video = _create_video_resource(client, tmp_path / "managed.mp4")
    transcripts = tmp_path / "transcripts"
    transcripts.mkdir(parents=True, exist_ok=True)
    managed_srt = transcripts / f"res_{managed_video['id']}.srt"
    managed_srt.write_text("1\n00:00:01,000 --> 00:00:02,000\n托管字幕\n", encoding="utf-8")
    client.put(
        f"/api/resources/{managed_video['id']}",
        json={"subtitle_path": str(managed_srt)},
    )

    user_srt = tmp_path / "user_owned.srt"
    user_srt.write_text("1\n00:00:01,000 --> 00:00:02,000\n用户字幕\n", encoding="utf-8")
    external_video = _create_video_resource(client, tmp_path / "external.mp4", subtitle_path=str(user_srt))

    assert client.delete(f"/api/resources/{managed_video['id']}").status_code == 200
    assert client.delete(f"/api/resources/{external_video['id']}").status_code == 200

    assert not managed_srt.exists()
    assert user_srt.is_file()
    assert user_srt.read_text(encoding="utf-8")
    assert (tmp_path / "managed.mp4").is_file()
    assert (tmp_path / "external.mp4").is_file()


# --------------------------------------------------------------------------------------
# 九、长字幕按时间跨度均匀采样（开头 / 中段 / 结尾全覆盖）
# --------------------------------------------------------------------------------------

def _write_long_srt(path: Path, count: int = 400, step: float = 6.0) -> Path:
    """生成 400 句、总时长 40 分钟的长字幕（带可检索的中段标记）。"""
    blocks: list[str] = []
    for index in range(count):
        start = index * step
        end = start + step - 0.5
        blocks.append(str(index + 1))
        blocks.append(f"{_srt_ts(start)} --> {_srt_ts(end)}")
        blocks.append(f"第{index + 1}句：资料分析速算与基期量换算的讲解内容。")
        blocks.append("")
    path.write_text("\n".join(blocks), encoding="utf-8")
    return path


def _srt_ts(seconds: float) -> str:
    """秒数 → SRT 时间戳。"""
    total_ms = int(round(seconds * 1000))
    hours, remainder = divmod(total_ms, 3_600_000)
    mins, remainder = divmod(remainder, 60_000)
    secs, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{mins:02d}:{secs:02d},{millis:03d}"


def test_extract_subtitle_range_uniform_sampling_covers_head_middle_tail(tmp_path):
    """超过 `max_segments` / `max_chars` 时等间隔采样：首句、中段、末句全在，且严格按时间递增。"""
    srt = _write_long_srt(tmp_path / "long.srt")
    resource = {"id": 1, "resource_type": "video", "subtitle_path": str(srt)}

    result = resource_service.extract_subtitle_range(
        resource,
        None,
        None,
        max_chars=600,
        max_segments=40,
    )

    assert result["has_text"] is True
    assert result["segment_count"] <= 40
    assert len(result["text"]) <= 600

    lines = [line for line in result["text"].split("\n") if line.strip()]
    assert lines
    assert "第1句" in lines[0], lines[0]
    # 中段必须有采样点（绝不只保留开头或结尾）
    indexes = [int(re.search(r"第(\d+)句", line).group(1)) for line in lines]
    assert any(150 <= idx <= 250 for idx in indexes), indexes
    assert indexes[-1] == 400, indexes
    assert "按时间均匀采样" in result["source_label"]

    # 时间戳严格递增（绝不乱序或截丢后半节课）
    labels = [re.match(r"\[(\d{2}:\d{2}(?::\d{2})?)\]", line).group(1) for line in lines]
    assert labels == sorted(labels)
    assert len(set(labels)) == len(labels)


# --------------------------------------------------------------------------------------
# 十、T3.2c WASAPI 实时听课纯函数（重采样 + 长逐字稿均匀采样）
# --------------------------------------------------------------------------------------

def test_resample_audio_to_16k_mono_downmix_and_linear_resample():
    """48k 双声道 → 16k 单声道 float32：多声道混单保真、时长等价、空输入与非正采样率安全返回。"""
    src_rate = 48000
    frames = int(src_rate * 0.1)  # 100ms

    # 左 +10000 / 右 -10000 完全抵消 → 混单后为静音
    stereo = np.stack(
        [np.full(frames, 10000, dtype=np.int16), np.full(frames, -10000, dtype=np.int16)],
        axis=1,
    ).reshape(-1)
    out = live_asr_service.resample_audio_to_16k_mono(
        stereo.tobytes(), src_rate=src_rate, channels=2
    )
    assert out.dtype == np.float32
    assert out.shape == (1600,)
    assert float(np.abs(out).max()) < 1e-6

    # 单声道恒定 16384 → 0.5 幅度，重采样后仍为 0.5
    mono = np.full(frames, 16384, dtype=np.int16)
    out_mono = live_asr_service.resample_audio_to_16k_mono(
        mono.tobytes(), src_rate=src_rate, channels=1
    )
    assert out_mono.shape == (1600,)
    assert np.allclose(out_mono, 0.5, atol=0.01)
    assert float(out_mono.min()) >= -1.0 and float(out_mono.max()) <= 1.0

    # 44.1kHz 立体声同样收敛到 16k 单声道
    frames_441 = int(44100 * 0.1)
    pcm_441 = np.zeros(frames_441 * 2, dtype=np.int16).tobytes()
    out_441 = live_asr_service.resample_audio_to_16k_mono(
        pcm_441, src_rate=44100, channels=2
    )
    assert out_441.shape == (1600,)

    # 空帧 / 半帧 / 非法采样率一律返回空数组，绝不抛异常
    assert live_asr_service.resample_audio_to_16k_mono(b"", src_rate=48000, channels=2).size == 0
    assert live_asr_service.resample_audio_to_16k_mono(b"\x01", src_rate=48000, channels=2).size == 0
    assert live_asr_service.resample_audio_to_16k_mono(b"\x00" * 64, src_rate=0, channels=2).size == 0


def test_build_live_transcript_text_uniform_sampling_covers_head_middle_tail():
    """超长直播课逐字稿等间隔均匀采样：首句、中段、末句全在，时间戳严格递增且不超预算。"""
    segments = [
        {"start": idx * 6.0, "end": idx * 6.0 + 5.0, "text": f"第{idx + 1}句：资料分析速算与基期量换算讲解。"}
        for idx in range(400)
    ]
    result = live_asr_service.build_live_transcript_text(segments, max_chars=600, max_segments=40)

    assert result["has_text"] is True
    assert len(result["text"]) <= 600
    assert 0 < result["segment_count"] <= 40
    assert "按时间均匀采样" in result["source_label"]

    lines = [line for line in result["text"].split("\n") if line.strip()]
    assert "第1句" in lines[0]
    indexes = [int(re.search(r"第(\d+)句", line).group(1)) for line in lines]
    assert any(150 <= idx <= 250 for idx in indexes), indexes
    assert indexes[-1] == 400

    labels = [re.match(r"\[(\d{2}:\d{2}(?::\d{2})?)\]", line).group(1) for line in lines]
    assert labels == sorted(labels)
    assert len(set(labels)) == len(labels)

    # 默认 14,000 字硬上限：800 句超长逐字稿也绝不爆 Token
    huge = [
        {"start": idx * 30.0, "end": idx * 30.0 + 20.0, "text": f"第{idx + 1}句：这是一段很长的公考资料分析课程讲解内容。"}
        for idx in range(800)
    ]
    capped = live_asr_service.build_live_transcript_text(huge)
    assert capped["has_text"] is True
    assert len(capped["text"]) <= live_asr_service.LIVE_TRANSCRIPT_MAX_CHARS
    assert capped["segment_count"] <= live_asr_service.LIVE_TRANSCRIPT_MAX_SEGMENTS

    empty = live_asr_service.build_live_transcript_text([])
    assert empty == {
        "has_text": False,
        "text": "",
        "segment_count": 0,
        "source_label": "实时听写暂无内容",
    }
    assert live_asr_service.build_live_transcript_text([{"text": "  "}])["has_text"] is False


def test_format_live_time_label_pads_and_promotes_hours():
    """`MM:SS` 标签四舍五入到整秒，超过 1 小时自动升级 `HH:MM:SS`。"""
    assert live_asr_service.format_live_time_label(0) == "00:00"
    assert live_asr_service.format_live_time_label(64.6) == "01:05"
    assert live_asr_service.format_live_time_label(3420) == "57:00"
    assert live_asr_service.format_live_time_label(3725) == "01:02:05"
    assert live_asr_service.format_live_time_label(-5) == "00:00"
    assert live_asr_service.format_live_time_label("bad") == "00:00"


# --------------------------------------------------------------------------------------
# 十一、T3.2c `/api/asr/live/*` 状态 / 按需装包 / 400 引导 / 启停续录 / 409
# --------------------------------------------------------------------------------------

def test_live_status_defaults_and_audio_package_install(client, monkeypatch):
    """全新环境状态字段齐全；一键装 98KB 音频模块幂等、可轮询到就绪、绝不重复拉起 pip。"""
    state = {"installed": False, "pip_calls": 0}
    monkeypatch.setattr(live_asr_service, "audio_pkg_installed", lambda: state["installed"])
    monkeypatch.setattr(asr_service, "engine_ready", lambda: True)

    body = client.get("/api/asr/live/status").json()
    assert body["audio_pkg_installed"] is False
    assert body["asr_engine_ready"] is True
    assert body["ready"] is False
    assert body["installing_audio"] is False
    assert body["recording"] is False
    assert body["language"] == "auto"
    assert body["device_name"] == ""
    assert body["elapsed_sec"] == 0.0
    assert body["segment_count"] == 0
    assert body["transcript_chars"] == 0
    assert body["recent_segments"] == []
    assert body["error"] == ""

    def _fake_pip() -> None:
        state["pip_calls"] += 1
        time.sleep(0.15)  # 模拟几秒装包窗口，确保首个响应能观察到 installing_audio
        state["installed"] = True

    monkeypatch.setattr(live_asr_service, "_run_pip_install_audio", _fake_pip)

    started = client.post("/api/asr/live/install-audio")
    assert started.status_code == 200
    assert started.json()["installing_audio"] is True

    assert _wait_until(
        lambda: (
            lambda status: status["audio_pkg_installed"] and not status["installing_audio"]
        )(client.get("/api/asr/live/status").json())
    )
    done = client.get("/api/asr/live/status").json()
    assert done["ready"] is True
    assert state["pip_calls"] == 1

    # 已装好后再点：幂等直接返回，绝不重复拉起 pip
    again = client.post("/api/asr/live/install-audio")
    assert again.status_code == 200
    assert again.json()["installing_audio"] is False
    assert state["pip_calls"] == 1


def test_live_start_requires_engine_and_audio_package(client, monkeypatch):
    """未装 230MB 引擎或 98KB 音频模块均返回中文 400 引导，绝不启动采集线程。"""
    monkeypatch.setattr(live_asr_service, "audio_pkg_installed", lambda: True)
    monkeypatch.setattr(asr_service, "engine_ready", lambda: False)

    no_engine = client.post("/api/asr/live/start", json={})
    assert no_engine.status_code == 400
    assert no_engine.json()["detail"] == live_asr_service.ENGINE_MISSING_DETAIL
    assert "230MB" in no_engine.json()["detail"]
    _assert_chinese(no_engine.json()["detail"])

    monkeypatch.setattr(asr_service, "engine_ready", lambda: True)
    monkeypatch.setattr(live_asr_service, "audio_pkg_installed", lambda: False)

    no_pkg = client.post("/api/asr/live/start", json={"language": "zh"})
    assert no_pkg.status_code == 400
    assert no_pkg.json()["detail"] == live_asr_service.AUDIO_PKG_MISSING_DETAIL
    assert "98KB" in no_pkg.json()["detail"]
    assert live_asr_service._STATE["recording"] is False


def test_live_start_stop_continue_and_clear_conflict(client, monkeypatch):
    """Mock 实时听写：启停幂等、清洗纯标点、课间续录累加时间偏移、录制中清空 409、停止后可清空。"""
    monkeypatch.setattr(live_asr_service, "audio_pkg_installed", lambda: True)
    monkeypatch.setattr(asr_service, "engine_ready", lambda: True)
    sessions: list[dict[str, Any]] = []
    stats = {"cancelled": 0}

    def _fake_capture(cancel, language, offset_sec):
        sessions.append({"language": language, "offset": offset_sec})
        live_asr_service._append_segment(offset_sec + 0.5, offset_sec + 2.0, "<|zh|>基期量的三种速算方法")
        live_asr_service._append_segment(offset_sec + 2.0, offset_sec + 4.0, "第一个方法是化除为乘")
        live_asr_service._append_segment(offset_sec + 4.0, offset_sec + 5.0, "。。。")
        deadline = time.monotonic() + 8.0
        while time.monotonic() < deadline:
            if cancel.is_set():
                stats["cancelled"] += 1
                return
            time.sleep(0.02)

    monkeypatch.setattr(live_asr_service, "_run_capture_session", _fake_capture)

    first = client.post("/api/asr/live/start", json={"language": "zh", "clear_previous": True})
    assert first.status_code == 200
    assert first.json()["recording"] is True
    assert first.json()["language"] == "zh"
    assert _wait_until(lambda: client.get("/api/asr/live/status").json()["segment_count"] == 2)

    body = client.get("/api/asr/live/status").json()
    assert body["recent_segments"][0] == {
        "start": 0.5,
        "end": 2.0,
        "label": "00:01",  # 0.5s 四舍五入到整秒
        "text": "基期量的三种速算方法",
    }
    assert body["recent_segments"][-1]["label"] == "00:02"
    assert body["transcript_chars"] == len("基期量的三种速算方法") + len("第一个方法是化除为乘")

    # 录制中重复 start 幂等，不新开采集线程
    again = client.post("/api/asr/live/start", json={})
    assert again.status_code == 200
    assert again.json()["recording"] is True
    assert len(sessions) == 1

    # 录制中清空 → 409 中文提示
    conflict = client.post("/api/asr/live/clear")
    assert conflict.status_code == 409
    assert conflict.json()["detail"] == live_asr_service.RECORDING_CLEAR_DETAIL
    _assert_chinese(conflict.json()["detail"])

    time.sleep(0.15)
    stopped = client.post("/api/asr/live/stop")
    assert stopped.status_code == 200
    stopped_body = stopped.json()
    assert stopped_body["recording"] is False
    assert stopped_body["segment_count"] == 2
    assert stopped_body["elapsed_sec"] > 0
    assert stats["cancelled"] == 1

    # 课间暂停后再继续：不清空则接着续录，时间偏移自动累加
    resumed = client.post("/api/asr/live/start", json={"clear_previous": False})
    assert resumed.status_code == 200
    assert _wait_until(lambda: client.get("/api/asr/live/status").json()["segment_count"] == 4)
    resumed_body = client.get("/api/asr/live/status").json()
    assert resumed_body["recording"] is True
    assert sessions[-1]["offset"] > 0
    assert resumed_body["recent_segments"][-1]["start"] >= sessions[-1]["offset"]
    assert client.post("/api/asr/live/stop").status_code == 200

    # 停止后清空：句数 / 字数 / 累计时长全部归零
    cleared = client.post("/api/asr/live/clear")
    assert cleared.status_code == 200
    assert cleared.json()["segment_count"] == 0
    assert cleared.json()["transcript_chars"] == 0
    assert cleared.json()["elapsed_sec"] == 0.0
    assert cleared.json()["recent_segments"] == []
    assert cleared.json()["recording"] is False


def test_live_status_returns_only_six_recent_segments(client):
    """`recent_segments` 最多返回最近 6 条（供伴学条单行滚动实时字幕）。"""
    live_asr_service._append_segment(0.0, 1.0, "第1句")
    for idx in range(2, 10):
        live_asr_service._append_segment(float(idx), float(idx) + 1, f"第{idx}句")

    body = client.get("/api/asr/live/status").json()
    assert body["segment_count"] == 9
    assert len(body["recent_segments"]) == 6
    assert [item["text"] for item in body["recent_segments"]] == [f"第{idx}句" for idx in range(4, 10)]
    assert body["recent_segments"][0]["label"] == "00:04"
