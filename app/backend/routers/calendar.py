"""日历路由：月历 42 格与单日明细。"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query

from ..schemas import CalendarDayDetailOut, CalendarMonthOut
from ..services import calendar_service

router = APIRouter(prefix="/api/calendar", tags=["calendar"])


@router.get("/month", response_model=CalendarMonthOut, summary="月历数据（固定 42 格）")
def read_month(
    year: int = Query(..., ge=1900, le=2099, description="公历年，1900~2099"),
    month: int = Query(..., ge=1, le=12, description="月份，1~12"),
) -> CalendarMonthOut:
    """返回指定月份的 42 格日历（周一为每周第一天，补齐前后跨月日期）。"""
    return CalendarMonthOut(**calendar_service.get_month(year, month))


@router.get("/day/{date_str}", response_model=CalendarDayDetailOut, summary="单日明细")
def read_day(date_str: str) -> CalendarDayDetailOut:
    """返回某一天（YYYY-MM-DD）的农历、节日、休/班标记与全部专注会话。"""
    try:
        return CalendarDayDetailOut(**calendar_service.get_day(date_str))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
