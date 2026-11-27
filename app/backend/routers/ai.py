"""Phase 2 低 Token AI 引擎路由：`/api/ai/*` 核心端点与 V1.6 Skill 生成/浓缩端点。

严格 1:1 对齐 `docs/contracts/PHASE2_API.md` 第三节与 `docs/contracts/PHASE2_SKILLS_API.md` 第三节，
所有异常均通过 `AiServiceError` 翻译为通俗中文 `detail` 与语义化 HTTP 状态码，绝不向外暴露英文堆栈或 500 错误。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ..schemas import (
    AiCabinAskIn,
    AiCabinAskOut,
    AiCabinSummarizeChunkIn,
    AiCabinSummarizeChunkOut,
    AiCabinSummarizeFullIn,
    AiChatIn,
    AiChatOut,
    AiFeynmanEvaluateIn,
    AiFeynmanEvaluateOut,
    AiFeynmanProbeIn,
    AiFeynmanProbeOut,
    AiFlashcardsGenerateIn,
    AiFlashcardsGenerateOut,
    AiLiveSummarizeIn,
    AiLiveSummarizeOut,
    AiPlanBreakdownIn,
    AiPlanBreakdownOut,
    AiSkillCondenseIn,
    AiSkillDraftOut,
    AiSkillGenerateIn,
    AiWeeklyReviewIn,
    AiWeeklyReviewOut,
    ResourceSummaryCacheOut,
)
from ..services import ai_service

router = APIRouter(prefix="/api/ai", tags=["ai"])


def _to_http_error(exc: ai_service.AiServiceError) -> HTTPException:
    """把 AI 服务层异常转换为携带中文 `detail` 的 HTTPException。"""
    return HTTPException(status_code=exc.status_code, detail=exc.detail)


@router.post(
    "/plan-breakdown",
    response_model=AiPlanBreakdownOut,
    summary="30 秒极简拆计划（只读不写库）",
)
def plan_breakdown(payload: AiPlanBreakdownIn) -> AiPlanBreakdownOut:
    """生成 3~10 条具体可执行的微任务建议；不自动落盘，待用户勾删确认后调用 `/api/tasks/batch`。"""
    try:
        return AiPlanBreakdownOut(**ai_service.plan_breakdown(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/feynman/probe",
    response_model=AiFeynmanProbeOut,
    summary="费曼拷打出题（1~2 题）",
)
def feynman_probe(payload: AiFeynmanProbeIn) -> AiFeynmanProbeOut:
    """根据大白话收工小结提炼简短诊断并生成 1~2 个切中盲区的追问。"""
    try:
        return AiFeynmanProbeOut(**ai_service.feynman_probe(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/feynman/evaluate",
    response_model=AiFeynmanEvaluateOut,
    summary="费曼评估与核心认知卡提炼",
)
def feynman_evaluate(payload: AiFeynmanEvaluateIn) -> AiFeynmanEvaluateOut:
    """评估掌握度、逐题简评并生成认知卡；若传 `reflection_id` 则自动回写数据库。"""
    try:
        return AiFeynmanEvaluateOut(**ai_service.feynman_evaluate(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/chat",
    response_model=AiChatOut,
    summary="目标上下文伴学答疑",
)
def ai_chat(payload: AiChatIn) -> AiChatOut:
    """支持绑定目标轻量认知卡与最近 6 条对话裁剪的低 Token 伴学答疑。"""
    try:
        return AiChatOut(**ai_service.chat(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/generate-flashcards",
    response_model=AiFlashcardsGenerateOut,
    summary="结构化 AI 拆卡（最小信息原则原子短卡，SDK v1.1）",
)
def generate_flashcards(payload: AiFlashcardsGenerateIn) -> AiFlashcardsGenerateOut:
    """把长讲义 / 笔记拆成只考单个知识点的原子短卡；只读不写库，畸形选择题自动降级为问答卡。"""
    try:
        return AiFlashcardsGenerateOut(**ai_service.generate_flashcards(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/weekly-review",
    response_model=AiWeeklyReviewOut,
    summary="学习复盘周报",
)
def weekly_review(payload: AiWeeklyReviewIn | None = None) -> AiWeeklyReviewOut:
    """Python 侧 0 Token 汇总最近 `days` 天真实学习数据，再由大模型提炼亮点、卡点与下周建议。"""
    try:
        return AiWeeklyReviewOut(**ai_service.weekly_review(payload or AiWeeklyReviewIn()))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/skills/generate",
    response_model=AiSkillDraftOut,
    summary="AI 现场定制生成目标专属 Skill 草案（只读不写库）",
)
def generate_skill(payload: AiSkillGenerateIn) -> AiSkillDraftOut:
    """根据一句话定制需求与可选目标背景生成 400~1500 字可执行指令草案，不自动落盘。"""
    try:
        return AiSkillDraftOut(**ai_service.generate_skill(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/skills/condense",
    response_model=AiSkillDraftOut,
    summary="AI 一键浓缩超长 Skill 文档（只读不写库）",
)
def condense_skill(payload: AiSkillCondenseIn) -> AiSkillDraftOut:
    """将超长第三方文档浓缩提炼为 ≤ 1500 字高密度可执行指令草案，不自动落盘。"""
    try:
        return AiSkillDraftOut(**ai_service.condense_skill(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/cabin-ask",
    response_model=AiCabinAskOut,
    summary="学习舱低 Token 多模态视觉助教",
)
def cabin_ask(payload: AiCabinAskIn) -> AiCabinAskOut:
    """结合字幕/PDF 0 Token 上下文、单张原画/框选/编号分镜图与目标专属 Skill 解答学习疑问。"""
    try:
        return AiCabinAskOut(**ai_service.cabin_ask(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/cabin-summarize-chunk",
    response_model=AiCabinSummarizeChunkOut,
    summary="长视频单段分窗提炼（只读不写库）",
)
def cabin_summarize_chunk(payload: AiCabinSummarizeChunkIn) -> AiCabinSummarizeChunkOut:
    """提炼长视频单个时间窗的 3~6 条带 `[MM:SS]` 核心要点（`max_tokens=500`）。"""
    try:
        return AiCabinSummarizeChunkOut(**ai_service.cabin_summarize_chunk(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/cabin-summarize-full",
    response_model=ResourceSummaryCacheOut,
    summary="全篇课程总结最终汇总与本地持久化缓存",
)
def cabin_summarize_full(payload: AiCabinSummarizeFullIn) -> ResourceSummaryCacheOut:
    """支持短视频一步总结、长视频分段纯文本汇总与 PDF 0 视觉 Token 区间总结，成功后自动落盘本地缓存。"""
    try:
        return ResourceSummaryCacheOut(**ai_service.cabin_summarize_full(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc


@router.post(
    "/live-summarize",
    response_model=AiLiveSummarizeOut,
    summary="实时听课下课一键复盘总结（只读不写库）",
)
def live_summarize(payload: AiLiveSummarizeIn) -> AiLiveSummarizeOut:
    """把 WASAPI 实时听写的逐字稿 + 可选 0~2 张抓图复盘为四段学霸讲义，由前端一键落盘。"""
    try:
        return AiLiveSummarizeOut(**ai_service.live_summarize(payload))
    except ai_service.AiServiceError as exc:
        raise _to_http_error(exc) from exc

