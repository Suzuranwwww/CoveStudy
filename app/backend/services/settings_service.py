"""系统设置读写服务：规范化 `app_settings` 键名、局部更新与密钥脱敏保活。

职责：
1. 把扁平的 `key -> value` 配置聚合成前端友好的 `ui / focus / llm` 三段结构；
2. 任何字段缺失、类型异常、取值越界都回落到契约默认值，保证接口永不 500；
3. 写入时对模型配置做「空 key 不覆盖」合并，读取时只返回 `api_key_masked` + `has_api_key`。
"""

from __future__ import annotations

import json
import re
from typing import Any

from ..core import db_manager
from ..schemas import (
    APP_BG_BLUR_DEFAULT,
    APP_BG_BLUR_MAX,
    APP_BG_BLUR_MIN,
    APP_BG_OPACITY_DEFAULT,
    APP_BG_OPACITY_MAX,
    APP_BG_OPACITY_MIN,
    SettingsUpdateIn,
)

THEMES: tuple[str, ...] = ("warm-paper", "minimal-crisp", "quiet-dark")
DENSITIES: tuple[str, ...] = ("comfortable", "compact")
FONT_SCALES: tuple[str, ...] = ("standard", "large")
HERO_MODES: tuple[str, ...] = ("auto-time", "custom")
APP_BG_MODES: tuple[str, ...] = ("none", "custom")
APP_BG_GALLERY_MAX = 12
# Phase 3 · T3.1d：五档思考强度（旧配置缺省自动回落 auto）
THINKING_EFFORTS: tuple[str, ...] = ("auto", "none", "low", "high", "max")

DEFAULT_UI: dict[str, Any] = {
    "theme": "warm-paper",
    "accent": "",
    "density": "comfortable",
    "font_scale": "standard",
    "hero_bg_mode": "auto-time",
    "hero_custom_bg": "",
    "app_bg_mode": "none",
    "app_bg_image": "",
    "app_bg_gallery": [],
    "app_bg_opacity": APP_BG_OPACITY_DEFAULT,
    "app_bg_blur": APP_BG_BLUR_DEFAULT,
}
DEFAULT_FOCUS: dict[str, int] = {"daily_goal_mins": 90, "default_mins": 25}

_ACCENT_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_APP_BG_URL_RE = re.compile(
    r"^/uploads/app_bg_[A-Za-z0-9_-]+\.(?:webp|png|jpg|jpeg)$",
    re.IGNORECASE,
)


# --------------------------------------------------------------------------------------
# 一、小工具
# --------------------------------------------------------------------------------------

def _as_int(value: Any, default: int, low: int, high: int) -> int:
    """把存储值转成合法整数：非法回落默认，越界收敛到边界。"""
    try:
        parsed = int(str(value).strip())
    except (TypeError, ValueError):
        return default
    return min(max(parsed, low), high)


def mask_api_key(key: str) -> str:
    """密钥脱敏：保留前缀 3 位与后缀 4 位，中间打星号。"""
    text = (key or "").strip()
    if not text:
        return ""
    if len(text) <= 8:
        return "****" + text[-2:]
    return text[:3] + "****" + text[-4:]


def normalize_thinking_effort(value: Any) -> str:
    """把任意存储值规范化为五档之一；空值 / 非法值 / 旧配置一律回落 `"auto"`。"""
    text = str(value or "").strip().lower()
    return text if text in THINKING_EFFORTS else "auto"


def sanitize_app_bg_url(value: Any) -> str:
    """仅放行受管 `/uploads/app_bg_*.{webp,png,jpg,jpeg}` 路径，阻断外链与路径穿越。"""
    text = str(value or "").strip()
    return text if _APP_BG_URL_RE.match(text) else ""


def load_app_bg_gallery(settings: dict[str, str] | None = None) -> list[str]:
    """读取并规范化软件全局背景壁纸图库列表（去重保序，最多 12 张）。"""
    raw = (settings if settings is not None else db_manager.get_all_settings()).get(
        "ui.app_bg_gallery", ""
    )
    if not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in data:
        url = sanitize_app_bg_url(item)
        if url and url not in seen:
            seen.add(url)
            cleaned.append(url)
            if len(cleaned) >= APP_BG_GALLERY_MAX:
                break
    return cleaned


def save_app_bg_gallery(urls: list[str]) -> list[str]:
    """持久化软件全局背景壁纸图库列表，返回去重限流后的干净列表。"""
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in urls:
        url = sanitize_app_bg_url(item)
        if url and url not in seen:
            seen.add(url)
            cleaned.append(url)
            if len(cleaned) >= APP_BG_GALLERY_MAX:
                break
    db_manager.set_setting("ui.app_bg_gallery", json.dumps(cleaned, ensure_ascii=False))
    return cleaned


def _load_profiles(settings: dict[str, str] | None = None) -> list[dict[str, str]]:
    """读取并规范化模型配置列表（含明文 key，仅服务层内部使用）。"""
    raw = (settings or db_manager.get_all_settings()).get("llm.profiles", "")
    if not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return []
    if not isinstance(data, list):
        return []

    profiles: list[dict[str, str]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        pid = str(item.get("id") or "").strip()
        if not pid:
            continue
        profiles.append(
            {
                "id": pid,
                "name": str(item.get("name") or "").strip(),
                "provider": str(item.get("provider") or "").strip(),
                "base_url": str(item.get("base_url") or "").strip(),
                "model": str(item.get("model") or "").strip(),
                "api_key": str(item.get("api_key") or "").strip(),
                "thinking_effort": normalize_thinking_effort(item.get("thinking_effort")),
            }
        )
    return profiles


def _save_profiles(profiles: list[dict[str, str]]) -> None:
    """把模型配置列表序列化为 JSON 字符串写库。"""
    db_manager.set_setting("llm.profiles", json.dumps(profiles, ensure_ascii=False))


# --------------------------------------------------------------------------------------
# 二、读取
# --------------------------------------------------------------------------------------

def get_llm_profiles_raw() -> list[dict[str, str]]:
    """返回含明文密钥的模型配置（仅供 llm_service 内部连接使用，禁止直接出接口）。"""
    return _load_profiles()


def get_active_profile_id() -> str:
    """读取当前启用的模型配置 id（空字符串表示未启用）。"""
    return db_manager.get_setting("llm.active_profile_id", "").strip()


def get_settings() -> dict[str, Any]:
    """聚合读取全部设置，返回 `ui / focus / llm` 三段结构（密钥已脱敏）。"""
    settings = db_manager.get_all_settings()

    theme = settings.get("ui.theme", "").strip()
    density = settings.get("ui.density", "").strip()
    font_scale = settings.get("ui.font_scale", "").strip()
    hero_mode = settings.get("ui.hero_bg_mode", "").strip()
    accent = settings.get("ui.accent", "").strip()
    app_bg_mode_raw = settings.get("ui.app_bg_mode", "").strip()
    app_bg_image = sanitize_app_bg_url(settings.get("ui.app_bg_image", ""))
    app_bg_gallery = load_app_bg_gallery(settings)
    if app_bg_image and app_bg_image not in app_bg_gallery:
        app_bg_gallery = [app_bg_image, *app_bg_gallery][:APP_BG_GALLERY_MAX]
    app_bg_mode = app_bg_mode_raw if app_bg_mode_raw in APP_BG_MODES else DEFAULT_UI["app_bg_mode"]
    if app_bg_mode == "custom" and not app_bg_image:
        if app_bg_gallery:
            app_bg_image = app_bg_gallery[0]
        else:
            app_bg_mode = "none"

    ui = {
        "theme": theme if theme in THEMES else DEFAULT_UI["theme"],
        "accent": accent if _ACCENT_RE.match(accent) else "",
        "density": density if density in DENSITIES else DEFAULT_UI["density"],
        "font_scale": font_scale if font_scale in FONT_SCALES else DEFAULT_UI["font_scale"],
        "hero_bg_mode": hero_mode if hero_mode in HERO_MODES else DEFAULT_UI["hero_bg_mode"],
        "hero_custom_bg": settings.get("ui.hero_custom_bg", "").strip(),
        "app_bg_mode": app_bg_mode,
        "app_bg_image": app_bg_image,
        "app_bg_gallery": app_bg_gallery,
        "app_bg_opacity": _as_int(
            settings.get("ui.app_bg_opacity"),
            APP_BG_OPACITY_DEFAULT,
            APP_BG_OPACITY_MIN,
            APP_BG_OPACITY_MAX,
        ),
        "app_bg_blur": _as_int(
            settings.get("ui.app_bg_blur"),
            APP_BG_BLUR_DEFAULT,
            APP_BG_BLUR_MIN,
            APP_BG_BLUR_MAX,
        ),
    }

    focus = {
        "daily_goal_mins": _as_int(settings.get("focus.daily_goal_mins"), 90, 15, 720),
        "default_mins": _as_int(settings.get("focus.default_mins"), 25, 5, 180),
    }

    llm = {
        "active_profile_id": get_active_profile_id(),
        "profiles": [
            {
                "id": item["id"],
                "name": item["name"],
                "provider": item["provider"],
                "base_url": item["base_url"],
                "model": item["model"],
                "thinking_effort": item["thinking_effort"],
                "has_api_key": bool(item["api_key"]),
                "api_key_masked": mask_api_key(item["api_key"]),
            }
            for item in _load_profiles(settings)
        ],
    }
    return {"ui": ui, "focus": focus, "llm": llm}


# --------------------------------------------------------------------------------------
# 三、写入（局部更新）
# --------------------------------------------------------------------------------------

def update_settings(payload: SettingsUpdateIn) -> dict[str, Any]:
    """局部更新设置：只写传入的字段，模型配置未传 api_key 时保留原密钥。"""
    if payload.ui is not None:
        for field, value in payload.ui.model_dump(exclude_none=True).items():
            if field == "app_bg_image":
                cleaned_url = sanitize_app_bg_url(value) if str(value).strip() else ""
                db_manager.set_setting("ui.app_bg_image", cleaned_url)
            elif field == "app_bg_opacity":
                db_manager.set_setting(
                    "ui.app_bg_opacity",
                    _as_int(value, APP_BG_OPACITY_DEFAULT, APP_BG_OPACITY_MIN, APP_BG_OPACITY_MAX),
                )
            elif field == "app_bg_blur":
                db_manager.set_setting(
                    "ui.app_bg_blur",
                    _as_int(value, APP_BG_BLUR_DEFAULT, APP_BG_BLUR_MIN, APP_BG_BLUR_MAX),
                )
            else:
                db_manager.set_setting(f"ui.{field}", value)

    if payload.focus is not None:
        for field, value in payload.focus.model_dump(exclude_none=True).items():
            db_manager.set_setting(f"focus.{field}", int(value))

    if payload.llm is not None:
        if payload.llm.profiles is not None:
            existing = {item["id"]: item for item in _load_profiles()}
            merged: list[dict[str, str]] = []
            for item in payload.llm.profiles:
                old = existing.get(item.id, {})
                new_key = (item.api_key or "").strip()
                # 未显式提交 thinking_effort 时保留旧档位，避免前端半量提交把深度档重置为 auto
                if "thinking_effort" in item.model_fields_set:
                    effort = normalize_thinking_effort(item.thinking_effort)
                else:
                    effort = normalize_thinking_effort(old.get("thinking_effort", "auto"))
                merged.append(
                    {
                        "id": item.id.strip(),
                        "name": item.name.strip(),
                        "provider": item.provider.strip(),
                        "base_url": item.base_url.strip(),
                        "model": item.model.strip(),
                        # 传入非空新密钥才覆盖；否则原样保留（兼容本地 Ollama 无密钥）
                        "api_key": new_key or old.get("api_key", ""),
                        "thinking_effort": effort,
                    }
                )
            _save_profiles(merged)

        if payload.llm.active_profile_id is not None:
            db_manager.set_setting("llm.active_profile_id", payload.llm.active_profile_id.strip())

    return get_settings()
