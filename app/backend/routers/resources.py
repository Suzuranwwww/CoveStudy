"""学习舱资料路由：资料库 CRUD、HTTP `206` 本地流式播放、WebVTT 字幕与 0 Token 上下文抽取。

路由划分（严格对齐 `docs/contracts/PHASE3_CABIN_API.md` 第二节）：
* `/api/resources*`：资料登记、列表、详情、局部更新、断点保存、删除、流式播放、字幕、上下文；
* `/api/resources/{id}/transcribe*`：单视频离线语音转写字幕（T3.1d，选装 SenseVoice 引擎）；
* `/api/resources/{id}/notes` 与 `/api/notes/{id}`：时间戳 / 页码笔记 CRUD。

安全铁律：`/stream` 与 `/subtitle` **绝不接受任何前端传入的路径参数**，只读数据库登记的路径。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response

from ..schemas import (
    PdfPagesTextOut,
    PurifyDomainRuleIn,
    PurifyDomainRuleOut,
    PurifyPresetsOut,
    ResourceContextOut,
    ResourceCreateIn,
    ResourceDeleteOut,
    ResourceHandoutBindIn,
    ResourceHandoutOut,
    ResourceNoteCreateIn,
    ResourceNoteDeleteOut,
    ResourceNoteOut,
    ResourceNoteUpdateIn,
    ResourceOut,
    ResourceProgressIn,
    ResourceSummaryCacheOut,
    ResourceSummaryDeleteOut,
    ResourceTranscribeIn,
    ResourceType,
    ResourceUpdateIn,
    TranscribeJobOut,
)
from ..services import asr_service, resource_service

router = APIRouter(prefix="/api/resources", tags=["resources"])
notes_router = APIRouter(prefix="/api/notes", tags=["resources"])


def _error(exc: Exception) -> HTTPException:
    """把服务层异常翻译成 404（不存在）或 400（参数不合法）中文提示。"""
    if isinstance(exc, LookupError):
        return HTTPException(status_code=404, detail=str(exc))
    return HTTPException(status_code=400, detail=str(exc))


# --------------------------------------------------------------------------------------
# 一、资料库 CRUD
# --------------------------------------------------------------------------------------

@router.get("", response_model=list[ResourceOut], summary="学习资料列表")
def read_resources(
    resource_type: ResourceType | None = Query(None, description="video / pdf / web，不传返回全部"),
    goal_id: int | None = Query(None, description="按关联学习目标过滤"),
) -> list[ResourceOut]:
    """按最近打开时间倒序返回资料（含目标色标、笔记条数与文件存在性）。"""
    return [ResourceOut(**item) for item in resource_service.list_resources(resource_type, goal_id)]


@router.post("", response_model=ResourceOut, summary="登记学习资料")
def create_resource(payload: ResourceCreateIn) -> ResourceOut:
    """登记本地视频 / PDF / 网页资料；同路径重复登记自动刷新最近打开时间而非重复添加。"""
    try:
        return ResourceOut(**resource_service.create_resource(payload.model_dump()))
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc


# --------------------------------------------------------------------------------------
# 一（续）、T3.2a 网页净化规则预设库与域名自定义覆盖
# 致命顺序红线：这两个静态前缀路由必须注册在 `GET /{resource_id}` 之前，
# 否则 FastAPI 会把 "purify-presets" 当成整数 resource_id 解析并直接 422。
# --------------------------------------------------------------------------------------

@router.get(
    "/purify-presets",
    response_model=PurifyPresetsOut,
    summary="网页净化规则预设库（5 套内置 + 域名自定义覆盖）",
)
def read_purify_presets() -> PurifyPresetsOut:
    """返回内置净化预设与全部域名自定义覆盖规则（纯常量，0 外网请求）。"""
    return PurifyPresetsOut(**resource_service.list_purify_presets())


@router.put(
    "/purify-presets/{domain}",
    response_model=PurifyDomainRuleOut,
    summary="保存或清空域名自定义净化规则",
)
def save_purify_preset(domain: str, payload: PurifyDomainRuleIn) -> PurifyDomainRuleOut:
    """保存域名自定义 CSS 覆盖；`css` 传空串即删除覆盖并恢复内置预设。"""
    try:
        data = resource_service.save_purify_domain_rule(domain, payload.css)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return PurifyDomainRuleOut(**data)


@router.get("/{resource_id}", response_model=ResourceOut, summary="学习资料详情")
def read_resource(resource_id: int) -> ResourceOut:
    """读取单个资料完整信息，不存在返回中文 404。"""
    try:
        return ResourceOut(**resource_service.get_resource(resource_id))
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc


@router.put("/{resource_id}", response_model=ResourceOut, summary="局部更新学习资料")
def update_resource(resource_id: int, payload: ResourceUpdateIn) -> ResourceOut:
    """局部更新资料；`goal_id` 传 null 解绑目标，`subtitle_path` 传空串清除外挂字幕。"""
    try:
        updated = resource_service.update_resource(resource_id, payload.model_dump(exclude_unset=True))
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceOut(**updated)


@router.put("/{resource_id}/progress", response_model=ResourceOut, summary="断点进度保存")
def save_progress(resource_id: int, payload: ResourceProgressIn) -> ResourceOut:
    """高频轻量保存播放进度 / 阅读页码（只写必要字段，绝不动标题与目标归属）。"""
    try:
        updated = resource_service.save_progress(resource_id, payload.progress_value, payload.total_value)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceOut(**updated)


@router.delete("/{resource_id}", response_model=ResourceDeleteOut, summary="删除学习资料书签")
def delete_resource(resource_id: int) -> ResourceDeleteOut:
    """只删除数据库书签与名下笔记，**绝不删除硬盘上的原始视频 / PDF 文件**。"""
    try:
        resource_service.delete_resource(resource_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceDeleteOut(deleted=True, id=resource_id)


# --------------------------------------------------------------------------------------
# 二、本地零拷贝流式播放（HTTP 206）与 WebVTT 字幕
# --------------------------------------------------------------------------------------

@router.get("/{resource_id}/stream", response_class=FileResponse, summary="本地视频 / PDF 分片流式读取")
def stream_resource(resource_id: int) -> FileResponse:
    """按数据库登记路径返回本地文件，原生支持 `Range` 分片请求（206 Partial Content）。

    安全铁律：不接受任何路径查询参数，杜绝越权读取任意磁盘文件。
    """
    try:
        path, media_type = resource_service.resolve_stream_target(resource_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return FileResponse(path, media_type=media_type, headers={"Accept-Ranges": "bytes"})


@router.get("/{resource_id}/subtitle", summary="外挂字幕（统一 WebVTT）")
def read_subtitle(resource_id: int) -> Response:
    """返回标准 `text/vtt` 字幕；`.srt` 在内存中实时转换，无字幕或文件缺失返回中文 404。"""
    try:
        vtt_text = resource_service.build_subtitle_vtt(resource_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return Response(content=vtt_text, media_type="text/vtt; charset=utf-8")


# --------------------------------------------------------------------------------------
# 三、0 Token 上下文抽取（供学习舱助教与一键摘录）
# --------------------------------------------------------------------------------------

@router.get("/{resource_id}/context", response_model=ResourceContextOut, summary="字幕时间窗 / PDF 逐页文本抽取")
def read_context(
    resource_id: int,
    at: float = Query(0, ge=0, description="视频秒数或 PDF 1-based 页码"),
    window: float | None = Query(
        None,
        ge=0,
        description="视频前后秒数（默认 90，限 10~300）；PDF 为前后邻页数（默认 1，限 0~2）",
    ),
) -> ResourceContextOut:
    """返回纯文本上下文；无字幕 / 扫描页 / 损坏 PDF 全部安全返回，绝不抛 500。"""
    try:
        resource = resource_service.get_resource(resource_id)
        context = resource_service.build_context(resource, at, window)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceContextOut(**context)


# --------------------------------------------------------------------------------------
# 三（续）、T3.1d 单视频离线语音转写字幕（选装 SenseVoice 引擎）
# --------------------------------------------------------------------------------------

@router.post(
    "/{resource_id}/transcribe",
    response_model=TranscribeJobOut,
    summary="单视频离线语音转写为 .srt 字幕",
)
def transcribe_resource(
    resource_id: int,
    payload: ResourceTranscribeIn | None = None,
) -> TranscribeJobOut:
    """启动后台流式离线转写；已有可用字幕且 `force=false` 时秒返复用态，引擎未装返回中文 400。"""
    body = payload or ResourceTranscribeIn()
    try:
        job = asr_service.start_transcribe(resource_id, body.language, body.force)
    except asr_service.AsrServiceError as exc:
        raise HTTPException(status_code=exc.status_code, detail=exc.detail) from exc
    return TranscribeJobOut(**job)


@router.get(
    "/{resource_id}/transcribe/status",
    response_model=TranscribeJobOut,
    summary="查询单视频转写任务状态",
)
def read_transcribe_status(resource_id: int) -> TranscribeJobOut:
    """返回当前 / 最近一次转写进度（从未启动返回 `status="idle"`）。"""
    return TranscribeJobOut(**asr_service.get_transcribe_status(resource_id))


@router.post(
    "/{resource_id}/transcribe/cancel",
    response_model=TranscribeJobOut,
    summary="取消单视频转写任务",
)
def cancel_transcribe(resource_id: int) -> TranscribeJobOut:
    """请求取消后台转写任务并立即返回最新状态（不删除已落盘的旧字幕）。"""
    return TranscribeJobOut(**asr_service.cancel_transcribe(resource_id))


# --------------------------------------------------------------------------------------
# 三（续）、T3.1c 配套 PDF 讲义绑定、全篇总结缓存与 PDF 区间 0 Token 文本抽取
# --------------------------------------------------------------------------------------

@router.get("/{resource_id}/handout", response_model=ResourceHandoutOut, summary="查询视频配套 PDF 讲义")
def read_handout(resource_id: int) -> ResourceHandoutOut:
    """查询指定视频绑定的配套 PDF 讲义；视频不存在 404，绑定的 PDF 已删自动返回空。"""
    try:
        data = resource_service.get_handout(resource_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceHandoutOut(**data)


@router.put("/{resource_id}/handout", response_model=ResourceHandoutOut, summary="绑定或解绑配套 PDF 讲义")
def bind_handout(resource_id: int, payload: ResourceHandoutBindIn) -> ResourceHandoutOut:
    """为视频课程绑定配套 PDF 讲义（`handout_id` 传 null 表示解绑）。"""
    try:
        data = resource_service.bind_handout(resource_id, payload.handout_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceHandoutOut(**data)


@router.get(
    "/{resource_id}/summary",
    response_model=ResourceSummaryCacheOut | None,
    summary="查询单条资料全篇总结本地缓存",
)
def read_summary(resource_id: int) -> ResourceSummaryCacheOut | None:
    """返回持久化保存在本地数据库的全篇课程总结；未生成时返回 null。"""
    try:
        cached = resource_service.get_summary_cache(resource_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceSummaryCacheOut(**cached) if cached is not None else None


@router.delete(
    "/{resource_id}/summary",
    response_model=ResourceSummaryDeleteOut,
    summary="清空单条资料全篇总结本地缓存",
)
def delete_summary(resource_id: int) -> ResourceSummaryDeleteOut:
    """清空该资料的全篇总结本地缓存，不影响资料与笔记本体。"""
    try:
        resource_service.delete_summary_cache(resource_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceSummaryDeleteOut(deleted=True, resource_id=resource_id)


@router.get(
    "/{resource_id}/pdf-pages-text",
    response_model=PdfPagesTextOut,
    summary="PDF 区间 0 Token 文本抽取（最多 30 页 / 6000 字）",
)
def read_pdf_pages_text(
    resource_id: int,
    start_page: int = Query(1, ge=1, description="起始页码（1-based）"),
    end_page: int = Query(30, ge=1, description="结束页码（单次最多抽取 30 页）"),
) -> PdfPagesTextOut:
    """用 pypdf 按页码区间抽取纯文本并识别扫描页，损坏或加密文档优雅降级不抛 500。"""
    try:
        resource = resource_service.get_resource(resource_id)
        data = resource_service.extract_pdf_pages_text(resource, start_page, end_page)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return PdfPagesTextOut(**data)


# --------------------------------------------------------------------------------------
# 四、时间戳 / 页码笔记 CRUD
# --------------------------------------------------------------------------------------

@router.get("/{resource_id}/notes", response_model=list[ResourceNoteOut], summary="资料笔记列表")
def read_notes(resource_id: int) -> list[ResourceNoteOut]:
    """按 `anchor_value ASC, id ASC` 返回该资料全部笔记；资料不存在返回中文 404。"""
    try:
        return [ResourceNoteOut(**item) for item in resource_service.list_notes(resource_id)]
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc


@router.post("/{resource_id}/notes", response_model=ResourceNoteOut, summary="新建资料笔记")
def create_note(resource_id: int, payload: ResourceNoteCreateIn) -> ResourceNoteOut:
    """新建时间戳 / 页码笔记；标签为空时后端自动格式化为 `MM:SS` 或 `第 N 页`。"""
    try:
        note = resource_service.create_note(resource_id, payload.model_dump())
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceNoteOut(**note)


@notes_router.put("/{note_id}", response_model=ResourceNoteOut, summary="更新资料笔记")
def update_note(note_id: int, payload: ResourceNoteUpdateIn) -> ResourceNoteOut:
    """局部更新笔记正文 / 锚点 / 原文摘录，锚点变动时自动重算展示标签。"""
    try:
        note = resource_service.update_note(note_id, payload.model_dump(exclude_unset=True))
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceNoteOut(**note)


@notes_router.delete("/{note_id}", response_model=ResourceNoteDeleteOut, summary="删除资料笔记")
def delete_note(note_id: int) -> ResourceNoteDeleteOut:
    """删除单条笔记，资料本体与磁盘文件不受影响；不存在返回中文 404。"""
    try:
        resource_service.delete_note(note_id)
    except (LookupError, ValueError) as exc:
        raise _error(exc) from exc
    return ResourceNoteDeleteOut(deleted=True, id=note_id)
