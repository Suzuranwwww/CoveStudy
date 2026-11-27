"""选装本地离线听课引擎路由（`/api/asr/*`）。

严格对齐 `docs/contracts/PHASE3_ASR_SUMMARY_API.md` 第一节：
* `GET  /api/asr/status`：引擎状态（依赖探测 + 三文件校验 + 最近 20 行安装日志）；
* `POST /api/asr/install`：一键现场安装（缺包补包 → 缺模型流式下载 230.17MB）；
* `POST /api/asr/install/cancel`：取消当前安装任务；
* `DELETE /api/asr/model`：卸载本地模型释放磁盘空间（安装/转写中返回 409）。

Phase 3 · T3.2c 追加 WASAPI 系统声音实时听课（`PHASE3_EXTERNAL_LIVE_API.md` 第二节）：
* `GET  /api/asr/live/status`：实时听课状态与最近 6 条滚动字幕；
* `POST /api/asr/live/install-audio`：后台安装 97.8KB `PyAudioWPatch`（幂等防重入）；
* `POST /api/asr/live/start` / `stop` / `clear`：开启 / 停止（flush 尾段）/ 清空逐字稿（录制中 409）。

安全铁律：`install_dir` 固定返回相对展示路径，绝不向外暴露本机绝对用户名路径。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ..schemas import (
    AsrEngineStatusOut,
    AsrInstallIn,
    AsrModelDeleteOut,
    LiveAsrStartIn,
    LiveAsrStatusOut,
)
from ..services import asr_service, live_asr_service

router = APIRouter(prefix="/api/asr", tags=["asr"])


@router.get("/status", response_model=AsrEngineStatusOut, summary="离线听课引擎状态")
def read_status() -> AsrEngineStatusOut:
    """返回依赖安装情况、模型文件就绪度、安装进度与最近 20 行日志。"""
    return AsrEngineStatusOut(**asr_service.get_status())


@router.post("/install", response_model=AsrEngineStatusOut, summary="一键安装离线听课引擎（约 230MB）")
def install_engine(payload: AsrInstallIn | None = None) -> AsrEngineStatusOut:
    """后台守护线程执行安装；重复点击幂等返回当前进度，不会重复下载。"""
    model_name = (payload or AsrInstallIn()).model_name
    return AsrEngineStatusOut(**asr_service.start_install(model_name))


@router.post("/install/cancel", response_model=AsrEngineStatusOut, summary="取消离线引擎安装")
def cancel_install() -> AsrEngineStatusOut:
    """终止 pip 子进程或中断流式下载，并清理残留 `.part` 半截文件。"""
    return AsrEngineStatusOut(**asr_service.cancel_install())


@router.delete("/model", response_model=AsrModelDeleteOut, summary="卸载本地语音模型")
def delete_model() -> AsrModelDeleteOut:
    """删除 `models/asr` 下已下载的模型文件；安装或任意视频转写进行中返回中文 409。"""
    try:
        return AsrModelDeleteOut(**asr_service.delete_model())
    except asr_service.AsrServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


# --------------------------------------------------------------------------------------
# Phase 3 · T3.2c WASAPI 系统声音实时听课（只录系统声音，绝不碰麦克风）
# --------------------------------------------------------------------------------------

@router.get("/live/status", response_model=LiveAsrStatusOut, summary="实时听课状态与滚动字幕")
def read_live_status() -> LiveAsrStatusOut:
    """返回音频模块 / 引擎就绪度、录制时长、句数与最近 6 条实时字幕。"""
    return LiveAsrStatusOut(**live_asr_service.get_status())


@router.post(
    "/live/install-audio",
    response_model=LiveAsrStatusOut,
    summary="一键安装 97.8KB 音频采集模块（PyAudioWPatch）",
)
def install_live_audio() -> LiveAsrStatusOut:
    """后台安装 97.8KB 官方音频轮子；重复点击幂等返回当前状态，绝不重复拉起 pip。"""
    return LiveAsrStatusOut(**live_asr_service.install_audio_package())


@router.post("/live/start", response_model=LiveAsrStatusOut, summary="开启系统声音实时听课")
def start_live(payload: LiveAsrStartIn | None = None) -> LiveAsrStatusOut:
    """打开默认输出设备环回流开始实时听写；已在录时幂等返回当前状态。"""
    body = payload or LiveAsrStartIn()
    try:
        return LiveAsrStatusOut(
            **live_asr_service.start(language=body.language, clear_previous=body.clear_previous)
        )
    except live_asr_service.LiveAsrError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc


@router.post("/live/stop", response_model=LiveAsrStatusOut, summary="停止实时听课并排空尾段")
def stop_live() -> LiveAsrStatusOut:
    """停止环回采集、`vad.flush()` 排空尾句并释放音频设备与识别器内存。"""
    return LiveAsrStatusOut(**live_asr_service.stop())


@router.post("/live/clear", response_model=LiveAsrStatusOut, summary="清空实时听写逐字稿")
def clear_live() -> LiveAsrStatusOut:
    """清空内存逐字稿与累计时长；正在录制时返回中文 409，避免边录边清导致内容错乱。"""
    try:
        return LiveAsrStatusOut(**live_asr_service.clear())
    except live_asr_service.LiveAsrError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
