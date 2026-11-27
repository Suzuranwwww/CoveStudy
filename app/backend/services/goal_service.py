"""学习目标服务：目标 CRUD、任务/专注聚合与「下一个里程碑」抽取。

对外返回的字典与 `schemas.GoalOut` 严格 1:1 对齐（红线 `N-02`）。
"""

from __future__ import annotations

from typing import Any

from ..core import db_manager
from . import study_common

DEFAULT_GOAL_COLOR = db_manager.DEFAULT_GOAL_COLOR


def _with_stats(goal: dict[str, Any], stats: dict[int, dict[str, int]], today: str) -> dict[str, Any]:
    """给单个目标补上任务进度、累计专注时长与剩余天数。"""
    item = dict(goal)
    detail = stats.get(goal["id"], {})
    item["total_tasks"] = int(detail.get("total_tasks", 0))
    item["completed_tasks"] = int(detail.get("completed_tasks", 0))
    item["total_focus_mins"] = int(detail.get("total_focus_mins", 0))
    item["days_left"] = study_common.days_until(goal.get("target_date"), today)
    return item


def list_goals(status: str = "active", today: str | None = None) -> list[dict[str, Any]]:
    """按状态返回目标列表；`status='all'` 返回全部，按 `sort_order ASC, id DESC` 排序。"""
    day = today or study_common.today_str()
    goals = db_manager.list_goals(status)
    stats = db_manager.get_goal_task_stats([item["id"] for item in goals])
    return [_with_stats(goal, stats, day) for goal in goals]


def get_goal_out(goal_id: int, today: str | None = None) -> dict[str, Any] | None:
    """读取单个目标的完整输出（含聚合字段），不存在返回 None。"""
    goal = db_manager.get_goal(goal_id)
    if goal is None:
        return None
    stats = db_manager.get_goal_task_stats([goal["id"]])
    return _with_stats(goal, stats, today or study_common.today_str())


def create_goal(payload: dict[str, Any]) -> dict[str, Any]:
    """新建学习目标并返回完整输出；截止日格式非法时抛中文 ValueError。"""
    target_date = study_common.normalize_optional_date(payload.get("target_date"), "截止日期")
    goal_id = db_manager.create_goal(
        title=payload.get("title", ""),
        description=payload.get("description") or "",
        color=payload.get("color") or DEFAULT_GOAL_COLOR,
        target_date=target_date,
        current_stage=payload.get("current_stage") or "",
    )
    created = get_goal_out(goal_id)
    if created is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ValueError("学习目标创建失败，请稍后重试。")
    return created


def update_goal(goal_id: int, payload: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新学习目标；`target_date` 传空串表示清空截止日，不存在返回 None。"""
    fields: dict[str, Any] = {}
    for key in ("title", "description", "color", "current_stage", "status", "sort_order"):
        if key in payload and payload[key] is not None:
            fields[key] = payload[key]
    if "target_date" in payload:
        fields["target_date"] = study_common.normalize_optional_date(payload["target_date"], "截止日期")
    updated = db_manager.update_goal(goal_id, fields)
    if updated is None:
        return None
    return get_goal_out(goal_id)


def delete_goal(goal_id: int) -> bool:
    """删除目标（内部已按铁律保护历史专注与认知卡），不存在返回 False。"""
    return db_manager.delete_goal(goal_id)


def next_milestone(today: str | None = None) -> dict[str, Any] | None:
    """取「下一个里程碑」：优先最近一个未来截止日的活跃目标，否则退回排序第一的活跃目标。"""
    day = today or study_common.today_str()
    goals = db_manager.list_goals("active")
    if not goals:
        return None
    future = [item for item in goals if item.get("target_date") and item["target_date"] >= day]
    if future:
        future.sort(key=lambda item: (item["target_date"], item["sort_order"], -item["id"]))
        chosen = future[0]
    else:
        chosen = goals[0]
    return {
        "id": chosen["id"],
        "title": chosen["title"],
        "target_date": chosen["target_date"],
        "days_left": study_common.days_until(chosen["target_date"], day),
        "color": chosen["color"],
        "current_stage": chosen["current_stage"],
    }


def milestones_on(day: str) -> list[dict[str, Any]]:
    """取某一天截止的活跃目标色条（`[{id, title, color}]`），供单日明细展示。"""
    return db_manager.get_goal_milestones_between(day, day).get(day, [])
