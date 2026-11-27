"""大模型路由：四态健康灯与连通性测试。"""

from __future__ import annotations

from fastapi import APIRouter

from ..schemas import LlmHealthOut, LlmTestIn, LlmTestOut
from ..services import llm_service

router = APIRouter(prefix="/api/llm", tags=["llm"])


@router.get("/health", response_model=LlmHealthOut, summary="模型健康灯状态")
def read_llm_health() -> LlmHealthOut:
    """返回 off / idle / on / bad 四态，前端直接消费，无需再自行推断。"""
    return LlmHealthOut(**llm_service.get_health())


@router.post("/test", response_model=LlmTestOut, summary="测试模型连通性")
def test_llm(payload: LlmTestIn | None = None) -> LlmTestOut:
    """强制 15 秒超时测试模型；成功失败均写心跳日志，失败也返回 200 + 中文提示。"""
    return LlmTestOut(**llm_service.test_connection(payload))
