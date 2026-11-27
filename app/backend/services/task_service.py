"""行动项服务：极简任务增删改查、批量原子落盘与今日限流队列。

业务错误约定：目标/任务不存在抛 `LookupError`（接口层转 404 中文提示），
日期格式非法抛 `ValueError`（接口层转 422 中文提示）。
"""

from __future__ import annotations

from typing import Any

from ..core import db_manager
from . import study_common

DEFAULT_EST_MINS = 25


def _ensure_goal_exists(goal_id: int) -> None:
    """校验目标存在，否则抛中文 `LookupError`（接口层 404）。"""
    if db_manager.get_goal(goal_id) is None:
        raise LookupError("该学习目标不存在，可能已被删除。")


def to_task_out(row: dict[str, Any], today: str | None = None) -> dict[str, Any]:
    """给数据库行补上 `rolled_over`（温和顺延）标记，得到 `TaskOut` 结构。"""
    item = dict(row)
    item["rolled_over"] = study_common.is_rolled_over(
        item.get("status", "todo"), item.get("planned_date"), today
    )
    return item


def list_tasks(goal_id: int | None = None, status: str = "all", today: str | None = None) -> list[dict[str, Any]]:
    """按目标与状态返回行动项列表。"""
    day = today or study_common.today_str()
    rows = db_manager.list_tasks(goal_id=goal_id, status=status)
    return [to_task_out(row, day) for row in rows]


def create_task(payload: dict[str, Any], today: str | None = None) -> dict[str, Any]:
    """新建单条行动项；`goal_id` 非空时校验目标存在。"""
    goal_id = payload.get("goal_id")
    if goal_id is not None:
        _ensure_goal_exists(goal_id)
    task_id = db_manager.create_task(
        title=payload.get("title", ""),
        goal_id=goal_id,
        stage_label=payload.get("stage_label") or "",
        planned_date=study_common.normalize_optional_date(payload.get("planned_date"), "计划日期"),
        est_mins=payload.get("est_mins", DEFAULT_EST_MINS),
    )
    created = db_manager.get_task(task_id)
    if created is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ValueError("行动项创建失败，请稍后重试。")
    return to_task_out(created, today)


def create_batch(payload: dict[str, Any], today: str | None = None) -> list[dict[str, Any]]:
    """批量落盘行动项（单事务原子写入），返回按写入顺序排列的完整输出。"""
    goal_id = payload.get("goal_id")
    if goal_id is not None:
        _ensure_goal_exists(goal_id)
    items = payload.get("tasks") or []
    normalized: list[dict[str, Any]] = []
    for item in items:
        normalized.append(
            {
                "title": item.get("title", ""),
                "stage_label": item.get("stage_label") or "",
                "planned_date": study_common.normalize_optional_date(item.get("planned_date"), "计划日期"),
                "est_mins": item.get("est_mins", DEFAULT_EST_MINS),
                "sort_order": len(normalized),
            }
        )
    ids = db_manager.create_tasks_batch(goal_id, normalized)
    result: list[dict[str, Any]] = []
    for task_id in ids:
        row = db_manager.get_task(task_id)
        if row is not None:
            result.append(to_task_out(row, today))
    return result


def update_task(task_id: int, payload: dict[str, Any], today: str | None = None) -> dict[str, Any] | None:
    """局部更新行动项；切换完成态时由数据底座自动维护 `completed_at`。"""
    fields: dict[str, Any] = {}
    for key in ("title", "stage_label", "est_mins", "status", "sort_order"):
        if key in payload and payload[key] is not None:
            fields[key] = payload[key]
    if "goal_id" in payload:
        goal_id = payload["goal_id"]
        if goal_id is not None:
            _ensure_goal_exists(goal_id)
        fields["goal_id"] = goal_id
    if "planned_date" in payload:
        fields["planned_date"] = study_common.normalize_optional_date(payload["planned_date"], "计划日期")
    updated = db_manager.update_task(task_id, fields)
    return to_task_out(updated, today) if updated is not None else None


def delete_task(task_id: int) -> bool:
    """删除行动项（历史专注记录与认知卡仅置空外键，绝不删除），不存在返回 False。"""
    return db_manager.delete_task(task_id)


def today_queue(limit: int = 3, today: str | None = None) -> dict[str, Any]:
    """今日限流队列：今日计划优先 → 过往计划日温和顺延 → 无日期下一步微任务。"""
    day = today or study_common.today_str()
    queue = db_manager.get_today_task_queue(limit=limit, today=day)
    queue["items"] = [to_task_out(row, day) for row in queue.get("items", [])]
    return queue


def home_blocks(limit: int = 3, today: str | None = None) -> dict[str, Any]:
    """首页扩展区块：今日 3 件事 + 「一键续学」提示（取队列第 1 条待办）。"""
    queue = today_queue(limit=limit, today=today)
    items = queue["items"]
    resume_hint = None
    if items:
        first = items[0]
        resume_hint = {
            "task_id": first["id"],
            "task_title": first["title"],
            "goal_id": first["goal_id"],
            "goal_title": first["goal_title"],
            "est_mins": first["est_mins"],
        }
    return {"today_tasks": items, "resume_hint": resume_hint}
