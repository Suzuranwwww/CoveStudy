"""设置路由：结构化读取与局部更新（密钥只出脱敏字段）。"""

from __future__ import annotations

from fastapi import APIRouter

from ..schemas import SettingsOut, SettingsUpdateIn
from ..services import settings_service

router = APIRouter(prefix="/api/settings", tags=["settings"])


@router.get("", response_model=SettingsOut, summary="读取全部设置")
def read_settings() -> SettingsOut:
    """返回 `ui / focus / llm` 三段设置；模型配置只含 `api_key_masked` 与 `has_api_key`。"""
    return SettingsOut(**settings_service.get_settings())


@router.put("", response_model=SettingsOut, summary="局部更新设置")
def update_settings(payload: SettingsUpdateIn) -> SettingsOut:
    """只写入传入的区块/字段；模型配置未传非空 `api_key` 时保留原密钥。"""
    return SettingsOut(**settings_service.update_settings(payload))
