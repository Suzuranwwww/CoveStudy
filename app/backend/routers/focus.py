"""专注计时路由：开始与结束（时长由后端反算且幂等，红线 `T-06`）。"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException

from ..core import db_manager
from ..schemas import FocusEndIn, FocusSessionOut, FocusStartIn, FocusStartOut

router = APIRouter(prefix="/api/focus", tags=["focus"])


@router.post("/start", response_model=FocusStartOut, summary="开始一段专注")
def start_focus(payload: FocusStartIn) -> FocusStartOut:
    """写入一条未结束的专注记录，返回会话 id 与后端记录的起始时间。"""
    session_id = db_manager.start_focus_session(
        task_id=payload.task_id, planned_mins=payload.planned_mins
    )
    session = db_manager.get_focus_session(session_id)
    if session is None:
        raise HTTPException(status_code=500, detail="专注会话创建失败，请稍后重试。")
    return FocusStartOut(
        id=session["id"],
        task_id=session["task_id"],
        started_at=session["started_at"],
        planned_mins=session["planned_mins"],
    )


@router.post("/{session_id}/end", response_model=FocusSessionOut, summary="结束一段专注")
def end_focus(session_id: int, payload: FocusEndIn | None = None) -> FocusSessionOut:
    """结束专注并由后端按本地起止时间反算真实分钟（重复调用幂等，不改写结果）。"""
    completed = payload.completed if payload is not None else True
    session = db_manager.end_focus_session(session_id, completed=completed)
    if session is None:
        raise HTTPException(status_code=404, detail="该专注记录不存在，可能已被删除。")
    return FocusSessionOut(**session)
