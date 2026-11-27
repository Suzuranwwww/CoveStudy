"""农历换算与节日名（1900–2099），零第三方依赖。

数据表为常见的位打包年表：
    bit16 = 闰月是否大月；bit4..15 = 正月至十二月是否大月；低 4 位 = 闰月月份（0 表示无闰月）。
算法：以 1900-01-31（农历 1900 年正月初一）为起点，按年扣减天数定位农历年，再逐月扣减定位月日。
"""

from __future__ import annotations

from datetime import date, timedelta

_YEAR_INFOS = (
    0x04BD8, 0x04AE0, 0x0A570, 0x054D5, 0x0D260, 0x0D950, 0x16554, 0x056A0, 0x09AD0, 0x055D2,
    0x04AE0, 0x0A5B6, 0x0A4D0, 0x0D250, 0x1D255, 0x0B540, 0x0D6A0, 0x0ADA2, 0x095B0, 0x14977,
    0x04970, 0x0A4B0, 0x0B4B5, 0x06A50, 0x06D40, 0x1AB54, 0x02B60, 0x09570, 0x052F2, 0x04970,
    0x06566, 0x0D4A0, 0x0EA50, 0x06E95, 0x05AD0, 0x02B60, 0x186E3, 0x092E0, 0x1C8D7, 0x0C950,
    0x0D4A0, 0x1D8A6, 0x0B550, 0x056A0, 0x1A5B4, 0x025D0, 0x092D0, 0x0D2B2, 0x0A950, 0x0B557,
    0x06CA0, 0x0B550, 0x15355, 0x04DA0, 0x0A5D0, 0x14573, 0x052B0, 0x0A9A8, 0x0E950, 0x06AA0,
    0x0AEA6, 0x0AB50, 0x04B60, 0x0AAE4, 0x0A570, 0x05260, 0x0F263, 0x0D950, 0x05B57, 0x056A0,
    0x096D0, 0x04DD5, 0x04AD0, 0x0A4D0, 0x0D4D4, 0x0D250, 0x0D558, 0x0B540, 0x0B5A0, 0x195A6,
    0x095B0, 0x049B0, 0x0A974, 0x0A4B0, 0x0B27A, 0x06A50, 0x06D40, 0x0AF46, 0x0AB60, 0x09570,
    0x04AF5, 0x04970, 0x064B0, 0x074A3, 0x0EA50, 0x06B58, 0x05AC0, 0x0AB60, 0x096D5, 0x092E0,
    0x0C960, 0x0D954, 0x0D4A0, 0x0DA50, 0x07552, 0x056A0, 0x0ABB7, 0x025D0, 0x092D0, 0x0CAB5,
    0x0A950, 0x0B4A0, 0x0BAA4, 0x0AD50, 0x055D9, 0x04BA0, 0x0A5B0, 0x15176, 0x052B0, 0x0A930,
    0x07954, 0x06AA0, 0x0AD50, 0x05B52, 0x04B60, 0x0A6E6, 0x0A4E0, 0x0D260, 0x0EA65, 0x0D530,
    0x05AA0, 0x076A3, 0x096D0, 0x04AFB, 0x04AD0, 0x0A4D0, 0x1D0B6, 0x0D250, 0x0D520, 0x0DD45,
    0x0B5A0, 0x056D0, 0x055B2, 0x049B0, 0x0A577, 0x0A4B0, 0x0AA50, 0x1B255, 0x06D20, 0x0ADA0,
    0x14B63, 0x09370, 0x049F8, 0x04970, 0x064B0, 0x168A6, 0x0EA50, 0x06AA0, 0x1A6C4, 0x0AAE0,
    0x092E0, 0x0D2E3, 0x0C960, 0x0D557, 0x0D4A0, 0x0DA50, 0x05D55, 0x056A0, 0x0A6D0, 0x055D4,
    0x052D0, 0x0A9B8, 0x0A950, 0x0B4A0, 0x0B6A6, 0x0AD50, 0x055A0, 0x0ABA4, 0x0A5B0, 0x052B0,
    0x0B273, 0x06930, 0x07337, 0x06AA0, 0x0AD50, 0x14B55, 0x04B60, 0x0A570, 0x054E4, 0x0D160,
    0x0E968, 0x0D520, 0x0DAA0, 0x16AA6, 0x056D0, 0x04AE0, 0x0A9D4, 0x0A2D0, 0x0D150, 0x0F252,
)

_START = date(1900, 1, 31)
_MONTH_CN = ("正", "二", "三", "四", "五", "六", "七", "八", "九", "十", "冬", "腊")
_DIGITS = ("", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十")

_SOLAR_FESTIVALS = {
    (1, 1): "元旦",
    (5, 1): "劳动节",
    (10, 1): "国庆节",
}

_LUNAR_FESTIVALS = {
    (1, 1): "春节",
    (1, 15): "元宵",
    (5, 5): "端午",
    (7, 7): "七夕",
    (8, 15): "中秋",
    (9, 9): "重阳",
    (12, 8): "腊八",
}


def _leap_month(info: int) -> int:
    """取该农历年的闰月月份（0 表示无闰月）。"""
    return info & 0xF


def _leap_month_days(info: int) -> int:
    """取闰月天数（29 或 30）。"""
    return 30 if info & 0x10000 else 29


def _month_days(info: int, month: int) -> int:
    """取指定农历月天数（29 或 30）。"""
    return 30 if info & (0x10000 >> month) else 29


def _year_days(info: int) -> int:
    """取该农历年的总天数（含闰月）。"""
    total = sum(_month_days(info, m) for m in range(1, 13))
    if _leap_month(info):
        total += _leap_month_days(info)
    return total


_YEAR_DAYS = tuple(_year_days(info) for info in _YEAR_INFOS)


def lunar_of(d: date) -> tuple[int, int, int, bool]:
    """返回 (农历年, 月, 日, 是否闰月)；超出 1900–2099 时回退为 (0, 0, 0, False)。"""
    offset = (d - _START).days
    if offset < 0:
        return 0, 0, 0, False

    year = 1900
    for days in _YEAR_DAYS:
        if offset < days:
            break
        offset -= days
        year += 1
    if year > 2099:
        return 0, 0, 0, False

    info = _YEAR_INFOS[year - 1900]
    leap = _leap_month(info)
    months: list[tuple[int, int, bool]] = []
    for m in range(1, 13):
        months.append((m, _month_days(info, m), False))
        if leap == m:
            months.append((m, _leap_month_days(info), True))

    for m, days, is_leap in months:
        if offset < days:
            return year, m, offset + 1, is_leap
        offset -= days
    return year, 12, 30, False


def _day_cn(day: int) -> str:
    """把农历日序转成中文日名（初一、十五、廿三……）。"""
    if day == 10:
        return "初十"
    if day == 20:
        return "二十"
    if day == 30:
        return "三十"
    if day < 10:
        return "初" + _DIGITS[day]
    if day < 20:
        return "十" + _DIGITS[day - 10]
    return "廿" + _DIGITS[day - 20]


def lunar_label(d: date) -> tuple[str, bool]:
    """返回 (格子里的小字, 是否节日)。

    优先级：公历节日 > 农历节日 > 农历初一显示月名 > 农历日名。
    """
    solar = _SOLAR_FESTIVALS.get((d.month, d.day))
    if solar:
        return solar, True

    year, month, day, is_leap = lunar_of(d)
    if not month:
        return "", False

    festival = _LUNAR_FESTIVALS.get((month, day))
    if festival and not is_leap:
        return festival, True

    # 除夕：腊月的最后一天（次日为正月初一）
    nxt = lunar_of(d + timedelta(days=1))
    if month == 12 and not is_leap and nxt[1] == 1 and nxt[2] == 1:
        return "除夕", True

    if day == 1:
        return ("闰" if is_leap else "") + _MONTH_CN[month - 1] + "月", False
    return _day_cn(day), False
