"""中国法定节假日（休 / 班）数据：内置打底 + 本地缓存 + 年度自动拉取。

设计目标：**零人工维护**。
    1. 先读本地缓存 `data/holidays/{year}.json`（离线可用）；
    2. 没有缓存则用内置表（2026 已与国办发明电〔2025〕7 号逐条核对）；
    3. 两者都没有时才联网拉一次（2 秒超时，成功即写缓存）。

任何一步失败都**静默降级**：该年份不显示角标，绝不抛异常、不弹提示、不阻塞页面。
数据源：https://github.com/NateScarlet/holiday-cn （每年一个 JSON，附官方原文链接）
"""

from __future__ import annotations

import json
import urllib.request
from datetime import date
from pathlib import Path

_ENABLE_AUTO_FETCH = True
_REMOTE = "https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/{year}.json"
# backend/core/cn_holidays.py -> parents[2] 即 02_AI_Copilot_App/（注意不是 backend/）
_ROOT = Path(__file__).resolve().parents[2]
_CACHE_DIR = _ROOT / "data" / "holidays"

# 内置打底（2026）：(名称, 是否放假)
_BUILTIN_2026 = {
    "2026-01-01": ("元旦", True),
    "2026-01-02": ("元旦", True),
    "2026-01-03": ("元旦", True),
    "2026-01-04": ("元旦", False),
    "2026-02-14": ("春节", False),
    "2026-02-15": ("春节", True),
    "2026-02-16": ("春节", True),
    "2026-02-17": ("春节", True),
    "2026-02-18": ("春节", True),
    "2026-02-19": ("春节", True),
    "2026-02-20": ("春节", True),
    "2026-02-21": ("春节", True),
    "2026-02-22": ("春节", True),
    "2026-02-23": ("春节", True),
    "2026-02-28": ("春节", False),
    "2026-04-04": ("清明节", True),
    "2026-04-05": ("清明节", True),
    "2026-04-06": ("清明节", True),
    "2026-05-01": ("劳动节", True),
    "2026-05-02": ("劳动节", True),
    "2026-05-03": ("劳动节", True),
    "2026-05-04": ("劳动节", True),
    "2026-05-05": ("劳动节", True),
    "2026-05-09": ("劳动节", False),
    "2026-06-19": ("端午节", True),
    "2026-06-20": ("端午节", True),
    "2026-06-21": ("端午节", True),
    "2026-09-20": ("国庆节", False),
    "2026-09-25": ("中秋节", True),
    "2026-09-26": ("中秋节", True),
    "2026-09-27": ("中秋节", True),
    "2026-10-01": ("国庆节", True),
    "2026-10-02": ("国庆节", True),
    "2026-10-03": ("国庆节", True),
    "2026-10-04": ("国庆节", True),
    "2026-10-05": ("国庆节", True),
    "2026-10-06": ("国庆节", True),
    "2026-10-07": ("国庆节", True),
    "2026-10-10": ("国庆节", False),
}

_BUILTIN = {2026: _BUILTIN_2026}
_MEMO: dict[int, dict[str, tuple[str, bool]]] = {}
_TRIED: set[int] = set()


def _parse(payload: dict) -> dict[str, tuple[str, bool]]:
    """把远程/缓存 JSON 解析为 {日期: (名称, 是否放假)}。"""
    result: dict[str, tuple[str, bool]] = {}
    for item in payload.get("days") or []:
        key = str(item.get("date") or "")[:10]
        if key:
            result[key] = (str(item.get("name") or ""), bool(item.get("isOffDay")))
    return result


def _load_cache(year: int) -> dict[str, tuple[str, bool]] | None:
    """读取本地年度缓存；文件不存在或损坏返回 None。"""
    try:
        path = _CACHE_DIR / f"{year}.json"
        if not path.exists():
            return None
        parsed = _parse(json.loads(path.read_text(encoding="utf-8")))
        return parsed or None
    except Exception:
        return None


def _fetch(year: int) -> dict[str, tuple[str, bool]] | None:
    """联网拉取（仅当无缓存且无内置时）。任何异常都吞掉，返回 None 走降级。"""
    if not _ENABLE_AUTO_FETCH:
        return None
    try:
        request = urllib.request.Request(
            _REMOTE.format(year=year),
            headers={"User-Agent": "AI-Study-Core/1.0"},
        )
        with urllib.request.urlopen(request, timeout=2) as response:
            payload = json.loads(response.read().decode("utf-8"))
        parsed = _parse(payload)
        if not parsed:
            return None
        try:
            _CACHE_DIR.mkdir(parents=True, exist_ok=True)
            (_CACHE_DIR / f"{year}.json").write_text(
                json.dumps(payload, ensure_ascii=False), encoding="utf-8"
            )
        except Exception:
            # 缓存写失败不影响本次使用
            pass
        return parsed
    except Exception:
        return None


def _data_for(year: int) -> dict[str, tuple[str, bool]]:
    """取某年节假日数据（内存缓存 -> 本地缓存 -> 内置 -> 联网）。"""
    if year in _MEMO:
        return _MEMO[year]
    data = _load_cache(year) or _BUILTIN.get(year)
    if not data and year not in _TRIED:
        _TRIED.add(year)
        data = _fetch(year)
    _MEMO[year] = data or {}
    return _MEMO[year]


def year_covered(year: int) -> bool:
    """该年是否有节假日数据（内置 / 缓存 / 联网任一命中）。

    仅用于界面上的诚实提示（"该年法定节假日未收录"），不参与任何计算。
    失败一律返回 True —— 宁可少提示，也不能因为取数失败就误报"没数据"。
    """
    try:
        return bool(_data_for(year))
    except Exception:
        return True


def day_info(day: date) -> tuple[str, str]:
    """返回 (标记, 节假日名)：标记为 "off"（放假）/ "work"（调休上班）/ ""（普通日）。"""
    try:
        entry = _data_for(day.year).get(day.isoformat())
        if not entry:
            return "", ""
        name, is_off = entry
        return ("off" if is_off else "work"), name
    except Exception:
        return "", ""
