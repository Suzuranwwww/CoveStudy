"""首页路由：大厅与右侧概览卡所需的实时汇总（Phase 2 追加里程碑与今日 3 件事）。"""

from __future__ import annotations

from fastapi import APIRouter

from ..core import db_manager
from ..schemas import HomeSummaryOut
from ..services import goal_service, task_service

router = APIRouter(prefix="/api/home", tags=["home"])


@router.get("/summary", response_model=HomeSummaryOut, summary="首页汇总数据")
def read_home_summary() -> HomeSummaryOut:
    """返回连续专注天数、今日/累计时长、会话统计、每日目标、未结束会话，
    并追加 `next_milestone`、今日限流 3 件事与「一键续学」提示（Phase 1 字段全部保留）。"""
    data = db_manager.get_home_summary()
    data.update(task_service.home_blocks(limit=3))
    data["next_milestone"] = goal_service.next_milestone()
    return HomeSummaryOut(**data)
