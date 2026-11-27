"""品牌配置唯一真源读取模块（红线 `N-04`）。

职责：从 `app/config/app_brand.json` 读取软件代号、窗口标题、副标题与版本号，
供后端接口、桌面壳与前端共同消费；文件缺失或损坏时回退内置默认值，绝不抛异常。
"""

from __future__ import annotations

import json
import logging
from pathlib import Path
from threading import RLock
from typing import Any

# 应用根目录：backend/core/brand.py -> parents[2] 即 app/
APP_DIR = Path(__file__).resolve().parents[2]
BRAND_FILE = APP_DIR / "config" / "app_brand.json"

# 内置兜底默认值（与 app_brand.json 保持同步）
DEFAULT_BRAND: dict[str, str] = {
    "code_name": "CoveStudy",
    "display_name": "CoveStudy",
    "window_title": "CoveStudy · 个人沉浸学习伴侣",
    "tagline": "把宏大的学习愿望，拆成今天就能落地的专注时光",
    "version": "2.1.0",
}

BRAND_FIELDS: tuple[str, ...] = tuple(DEFAULT_BRAND)

logger = logging.getLogger("ai_study.brand")

_lock = RLock()
_cache: dict[str, str] | None = None
_cache_stamp: tuple[float, int] | None = None


def _file_stamp() -> tuple[float, int] | None:
    """返回配置文件的时间戳指纹，用于缓存失效判断。"""
    try:
        stat = BRAND_FILE.stat()
        return (stat.st_mtime, stat.st_size)
    except OSError:
        return None


def _normalize(raw: Any) -> dict[str, str]:
    """把任意 JSON 对象规范化为完整品牌字段（缺字段用默认值补齐）。"""
    data = raw if isinstance(raw, dict) else {}
    result: dict[str, str] = {}
    for field, default in DEFAULT_BRAND.items():
        value = data.get(field)
        text = str(value).strip() if value is not None else ""
        result[field] = text or default
    return result


def get_brand() -> dict[str, str]:
    """读取品牌配置字典（带文件指纹缓存）。

    返回字段：`code_name` / `display_name` / `window_title` / `tagline` / `version`。
    """
    global _cache, _cache_stamp
    stamp = _file_stamp()
    with _lock:
        if _cache is not None and stamp == _cache_stamp:
            return dict(_cache)

        brand = dict(DEFAULT_BRAND)
        if stamp is not None:
            try:
                brand = _normalize(json.loads(BRAND_FILE.read_text(encoding="utf-8")))
            except (OSError, json.JSONDecodeError) as exc:
                logger.warning("品牌配置读取失败，已回退默认值：%s", exc)
                brand = dict(DEFAULT_BRAND)

        _cache = brand
        _cache_stamp = stamp
        return dict(brand)


def get_version() -> str:
    """快捷读取当前软件版本号。"""
    return get_brand()["version"]
