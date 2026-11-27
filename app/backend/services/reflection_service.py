"""收工小结与认知卡服务：写入 / 查询 / 局部更新 / 删除，并自动补全目标关联。

`ai_questions_json` 的 JSON 序列化与反序列化统一由数据底座完成，接口层始终面对
强类型数组 `ai_questions: [{question, user_answer, feedback}]`（红线 `N-02`）。
"""

from __future__ import annotations

from typing import Any

from ..core import db_manager
from . import study_common


def _normalize_qa(items: Any) -> list[dict[str, str]]:
    """把 Pydantic 模型或字典列表统一成 `[{question, user_answer, feedback}]`。"""
    result: list[dict[str, str]] = []
    for item in items or []:
        if isinstance(item, dict):
            data = item
        else:
            data = item.model_dump() if hasattr(item, "model_dump") else {}
        result.append(
            {
                "question": str(data.get("question") or ""),
                "user_answer": str(data.get("user_answer") or ""),
                "feedback": str(data.get("feedback") or ""),
            }
        )
    return result


def list_reflections(
    goal_id: int | None = None,
    date_str: str | None = None,
    limit: int | None = 30,
) -> list[dict[str, Any]]:
    """按目标/日期查询收工小结，默认按创建时间倒序返回 30 条。"""
    target_date = study_common.normalize_optional_date(date_str, "日期") if date_str else None
    return db_manager.list_reflections(goal_id=goal_id, date_str=target_date, limit=limit)


def get_reflection(reflection_id: int) -> dict[str, Any] | None:
    """读取单条收工小结，不存在返回 None。"""
    return db_manager.get_reflection(reflection_id)


def create_reflection(payload: dict[str, Any]) -> dict[str, Any]:
    """新建收工小结；仅传 `task_id` 时自动补全该任务所属的 `goal_id`。"""
    task_id = payload.get("task_id")
    goal_id = payload.get("goal_id")
    if task_id is not None:
        task = db_manager.get_task(task_id)
        if task is None:
            raise LookupError("该行动项不存在，可能已被删除。")
        if goal_id is None:
            goal_id = task.get("goal_id")
    if goal_id is not None and db_manager.get_goal(goal_id) is None:
        raise LookupError("该学习目标不存在，可能已被删除。")

    date_str = study_common.normalize_optional_date(payload.get("date"), "小结日期") or study_common.today_str()
    reflection_id = db_manager.create_reflection(
        date_str=date_str,
        user_note=payload.get("user_note") or "",
        session_id=payload.get("session_id"),
        goal_id=goal_id,
        task_id=task_id,
        ai_questions=_normalize_qa(payload.get("ai_questions")),
        knowledge_card=payload.get("knowledge_card") or "",
        mastery_level=payload.get("mastery_level") or 0,
    )
    created = db_manager.get_reflection(reflection_id)
    if created is None:  # pragma: no cover - 写入后立即读取不应失败
        raise ValueError("学习小结保存失败，请稍后重试。")
    return created


def update_reflection(reflection_id: int, payload: dict[str, Any]) -> dict[str, Any] | None:
    """局部更新收工小结（大白话心得 / 认知卡 / 掌握度 / 问答），不存在返回 None。"""
    fields: dict[str, Any] = {}
    for key in ("user_note", "knowledge_card", "mastery_level"):
        if key in payload and payload[key] is not None:
            fields[key] = payload[key]
    if "ai_questions" in payload and payload["ai_questions"] is not None:
        fields["ai_questions"] = _normalize_qa(payload["ai_questions"])
    return db_manager.update_reflection(reflection_id, fields)


def delete_reflection(reflection_id: int) -> bool:
    """删除收工小结，不存在返回 False。"""
    return db_manager.delete_reflection(reflection_id)


def list_by_date(date_str: str | None = None) -> list[dict[str, Any]]:
    """取某天（默认今天）的全部认知卡，按创建时间正序，供「学习时光机」时间线使用。"""
    day = study_common.normalize_optional_date(date_str, "日期") or study_common.today_str()
    return db_manager.get_reflections_by_date(day)


def list_all_for_export() -> list[dict[str, Any]]:
    """导出用：一次性取出全部认知卡（`ai_questions` 已反序列化为数组）。"""
    return db_manager.get_all_reflections()
