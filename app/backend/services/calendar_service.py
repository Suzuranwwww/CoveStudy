"""日历聚合服务：把 SQLite 专注数据、目标里程碑、认知卡、农历与法定节假日组装成前端可直接渲染的结构。

职责：
1. `get_month(year, month)`：固定 42 格（周一为每周第一天），补齐前后跨月日期，
   真实点亮活跃目标截止日的 `milestones`，并补上每格 `reflection_count`；
2. `get_day(date_str)`：单日明细（学习时光机），含专注会话（左连接任务/目标标题）、
   当日认知卡与当日截止的目标里程碑。
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from typing import Any

from ..core import cn_holidays, db_manager, lunar_calendar

DATE_FMT = "%Y-%m-%d"
GRID_DAYS = 42


def parse_date_str(date_str: str) -> date:
    """严格解析 `YYYY-MM-DD`；格式不合法时抛 ValueError（由接口层转中文 422）。"""
    try:
        return datetime.strptime(str(date_str).strip(), DATE_FMT).date()
    except (TypeError, ValueError) as exc:
        raise ValueError("日期格式不正确，应为 YYYY-MM-DD") from exc


def _build_day(
    day: date,
    today: date,
    stats: dict[str, dict[str, int]],
    goal_mins: int,
    current_month: int,
    milestones_map: dict[str, list[dict[str, Any]]] | None = None,
    reflection_counts: dict[str, int] | None = None,
) -> dict:
    """组装单个日历格子：农历、节日、休/班角标、专注时长、目标完成度、里程碑与认知卡数。"""
    lunar_label, is_festival = lunar_calendar.lunar_label(day)
    holiday_type, holiday_name = cn_holidays.day_info(day)
    key = day.isoformat()
    daily = stats.get(key, {})
    focus_mins = int(daily.get("focus_mins", 0))
    completed_sessions = int(daily.get("completed_sessions", 0))
    progress = min(round(focus_mins / goal_mins, 4), 1.0) if goal_mins > 0 else 0.0

    return {
        "date": key,
        "day": day.day,
        "in_current_month": day.month == current_month,
        "is_today": day == today,
        "is_weekend": day.weekday() >= 5,
        "lunar_label": lunar_label,
        "is_festival": is_festival,
        "holiday_type": holiday_type,
        "holiday_name": holiday_name,
        "focus_mins": focus_mins,
        "completed_sessions": completed_sessions,
        "goal_progress": progress,
        "milestones": list((milestones_map or {}).get(key, [])),
        "reflection_count": int((reflection_counts or {}).get(key, 0)),
    }


def get_month(year: int, month: int, today: date | None = None) -> dict:
    """生成某年某月的 42 格日历数据（周一为第一天，前后补跨月日期）。"""
    today = today or date.today()
    goal_mins = db_manager.get_daily_goal_mins()

    first_day = date(year, month, 1)
    grid_start = first_day - timedelta(days=first_day.weekday())  # 回退到所在周的周一
    grid_end = grid_start + timedelta(days=GRID_DAYS - 1)

    activity = db_manager.get_daily_activity(grid_start, grid_end)
    stats = {
        row["date"]: {
            "focus_mins": row.get("focus_mins", 0),
            "completed_sessions": row.get("completed_sessions", 0),
        }
        for row in activity
    }
    milestones_map = db_manager.get_goal_milestones_between(grid_start, grid_end)
    reflection_counts = db_manager.get_reflection_counts_between(grid_start, grid_end)

    days = [
        _build_day(
            grid_start + timedelta(days=offset),
            today,
            stats,
            goal_mins,
            month,
            milestones_map,
            reflection_counts,
        )
        for offset in range(GRID_DAYS)
    ]

    return {
        "year": year,
        "month": month,
        "holiday_covered": cn_holidays.year_covered(year),
        "daily_goal_mins": goal_mins,
        "days": days,
    }


def get_day(date_str: str) -> dict:
    """生成某一天的明细数据（学习时光机）：专注会话、认知卡与当日目标里程碑。"""
    day = parse_date_str(date_str)
    lunar_label, is_festival = lunar_calendar.lunar_label(day)
    holiday_type, holiday_name = cn_holidays.day_info(day)
    sessions = db_manager.get_day_sessions_detailed(day.isoformat())

    return {
        "date": day.isoformat(),
        "lunar_label": lunar_label,
        "is_festival": is_festival,
        "holiday_type": holiday_type,
        "holiday_name": holiday_name,
        "total_focus_mins": sum(int(item["actual_mins"]) for item in sessions),
        "completed_sessions": sum(1 for item in sessions if item["completed"]),
        "sessions": sessions,
        "reflections": db_manager.get_reflections_by_date(day.isoformat()),
        "milestones": db_manager.get_goal_milestones_between(day.isoformat(), day.isoformat()).get(
            day.isoformat(), []
        ),
    }
