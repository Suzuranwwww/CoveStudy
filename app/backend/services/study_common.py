"""Phase 2 学习闭环公共服务：日期清洗、剩余天数与「温和顺延」判定。

被 `goal_service` / `task_service` / `reflection_service` 共同复用，保证
日期格式、顺延语义与 404/422 中文提示在全站完全一致。
"""

from __future__ import annotations

from datetime import date, datetime

DATE_FMT = "%Y-%m-%d"


def today_str() -> str:
    """返回今天的日期字符串（`YYYY-MM-DD`）。"""
    return date.today().isoformat()


def normalize_optional_date(
    value: str | None,
    field_label: str = "日期",
    allow_empty: bool = True,
) -> str | None:
    """把可选日期归一为 `YYYY-MM-DD`；空串/None 返回 None，非法格式抛中文 ValueError。"""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        if allow_empty:
            return None
        raise ValueError(f"{field_label}不能为空")
    try:
        return datetime.strptime(text[:10], DATE_FMT).date().isoformat()
    except (TypeError, ValueError) as exc:
        raise ValueError(f"{field_label}格式不正确，应为 YYYY-MM-DD") from exc


def is_rolled_over(status: str, planned_date: str | None, today: str | None = None) -> bool:
    """判断待办是否属于「温和顺延」：未完成且计划日早于今天（前端温和展示，不标逾期）。"""
    if status != "todo" or not planned_date:
        return False
    return planned_date < (today or today_str())


def days_until(target_date: str | None, today: str | None = None) -> int | None:
    """计算距截止日的剩余天数（允许 0 或负数）；无截止日或格式非法返回 None。"""
    if not target_date:
        return None
    try:
        target = datetime.strptime(str(target_date)[:10], DATE_FMT).date()
    except (TypeError, ValueError):
        return None
    base = datetime.strptime(today, DATE_FMT).date() if today else date.today()
    return (target - base).days
