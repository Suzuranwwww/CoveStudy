"""本地数据导出路由：一键 JSON 备份，保障开源用户的数据主权。"""

from __future__ import annotations

import json
from datetime import datetime

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from ..core import brand, db_manager
from ..services import reflection_service, settings_service

router = APIRouter(prefix="/api/data", tags=["data"])


def build_export_payload() -> dict:
    """组装导出内容：专注记录、Phase 2 五张表、Phase 3 资料与笔记表及非密钥类设置。"""
    settings = settings_service.get_settings()
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    return {
        "exported_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "app": {
            "code_name": brand.get_brand()["code_name"],
            "version": brand.get_version(),
        },
        "stats": db_manager.get_focus_stats(),
        "focus_sessions": db_manager.get_all_focus_sessions(),
        "study_goals": db_manager.get_all_goals(),
        "goal_tasks": db_manager.get_all_tasks(),
        "study_reflections": reflection_service.list_all_for_export(),
        "ai_skills": db_manager.get_all_skills(),
        "goal_skill_bindings": db_manager.get_all_goal_skill_bindings(),
        "study_resources": db_manager.get_all_resources(),
        "resource_notes": db_manager.get_all_resource_notes(),
        "settings": {
            "ui": settings["ui"],
            "focus": settings["focus"],
            "llm": {
                "active_profile_id": settings["llm"]["active_profile_id"],
                "profiles": [
                    {
                        "id": item["id"],
                        "name": item["name"],
                        "provider": item["provider"],
                        "base_url": item["base_url"],
                        "model": item["model"],
                        "has_api_key": item["has_api_key"],
                    }
                    for item in settings["llm"]["profiles"]
                ],
            },
        },
        "_filename_stamp": stamp,
    }


@router.get("/export", summary="导出本地学习数据 JSON")
def export_data() -> JSONResponse:
    """返回可下载的 JSON 备份；绝不包含明文 `api_key`。"""
    payload = build_export_payload()
    stamp = payload.pop("_filename_stamp")
    filename = f"ai_study_backup_{stamp}.json"
    return JSONResponse(
        content=json.loads(json.dumps(payload, ensure_ascii=False, default=str)),
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
