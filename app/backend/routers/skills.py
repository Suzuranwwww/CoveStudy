"""Skill 路由：技能库 CRUD、本地上传解析预览与 Git / GitHub 链接拉取预览（`/api/skills`）。

分工（严格对齐 `docs/contracts/PHASE2_SKILLS_API.md` 与 `docs/contracts/V2_1_SKILL_PACKAGE_API.md`）：
* 解析与拉取接口**只读不写库也不写盘**，前端确认后再调用 `POST /api/skills` 落盘；
* 完整技能包（Skill 2.0）提供两个只读浏览端点，供前端抽屉式预览主纲与参考文档；
* 激活上限与目标不存在由服务层抛业务异常，此处统一翻译成 HTTP 400 / 404 中文提示。
"""

from __future__ import annotations

from fastapi import APIRouter, File, HTTPException, Query, UploadFile

from ..core import db_manager
from ..schemas import (
    SkillCreateIn,
    SkillDeleteOut,
    SkillFetchGitIn,
    SkillFileContentOut,
    SkillOut,
    SkillPackageFilesOut,
    SkillPreviewOut,
    SkillUpdateIn,
)
from ..services import skill_service

router = APIRouter(prefix="/api/skills", tags=["skills"])


def _http_error(exc: Exception) -> HTTPException:
    """把服务层业务异常翻译成 400 / 404 / 502 通俗中文提示。"""
    if isinstance(exc, db_manager.SkillLimitError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, LookupError):
        return HTTPException(status_code=404, detail=str(exc))
    if isinstance(exc, skill_service.SkillFetchError):
        return HTTPException(status_code=502, detail=str(exc))
    return HTTPException(status_code=400, detail=str(exc))


@router.get("", response_model=list[SkillOut], summary="技能库列表")
def read_skills() -> list[SkillOut]:
    """按 `updated_at DESC, id DESC` 返回技能库全部 Skill（含字数、绑定目标与完整包摘要）。"""
    return [SkillOut(**item) for item in skill_service.list_skills()]


@router.post("", response_model=SkillOut, summary="新建 Skill（可选一步绑定目标）")
def create_skill(payload: SkillCreateIn) -> SkillOut:
    """新建 Skill；传 `bind_goal_id` 时同事务校验目标存在且未超 2 个激活上限。"""
    try:
        return SkillOut(**skill_service.create_skill(payload.model_dump()))
    except (LookupError, ValueError) as exc:
        raise _http_error(exc) from exc


@router.post("/parse-file", response_model=SkillPreviewOut, summary="本地上传解析预览（只读不写库）")
async def parse_skill_file(file: UploadFile = File(..., description=".md / .txt / .json / .zip 技能文件")) -> SkillPreviewOut:
    """纯内存解析上传文件：ZIP 绝不落盘、绝不读取脚本，返回可确认的预览结构。"""
    try:
        raw = await file.read(skill_service.MAX_ARCHIVE_BYTES + 1)
        return SkillPreviewOut(**skill_service.parse_upload(file.filename or "skill.md", raw))
    except (LookupError, ValueError) as exc:
        raise _http_error(exc) from exc
    finally:
        await file.close()


@router.post("/fetch-git", response_model=SkillPreviewOut, summary="Git 命令 / GitHub 链接拉取预览")
def fetch_git_skill(payload: SkillFetchGitIn) -> SkillPreviewOut:
    """识别 6 类 Git/GitHub 粘贴内容：仓库链接优先整包拉取归档，失败回退 raw 单文件（只读不写库）。"""
    try:
        return SkillPreviewOut(**skill_service.fetch_git_preview(payload.command_or_url))
    except (LookupError, ValueError, RuntimeError) as exc:
        raise _http_error(exc) from exc


@router.get("/{skill_id}/files", response_model=SkillPackageFilesOut, summary="完整技能包文件清单")
def read_skill_files(skill_id: int) -> SkillPackageFilesOut:
    """只读返回主纲字数、参考文档清单、斜杠命令与已忽略脚本；Skill 不存在返回 404。"""
    try:
        return SkillPackageFilesOut(**skill_service.get_skill_package_files(skill_id))
    except (LookupError, ValueError) as exc:
        raise _http_error(exc) from exc


@router.get("/{skill_id}/files/content", response_model=SkillFileContentOut, summary="读取技能包单份文件")
def read_skill_file_content(
    skill_id: int,
    path: str = Query(..., min_length=1, max_length=300, description="技能包内相对路径，如 references/xingce.md"),
) -> SkillFileContentOut:
    """按相对路径读取正文；越界路径返回 400，文件不存在返回 404（均为通俗中文）。"""
    try:
        return SkillFileContentOut(**skill_service.read_skill_package_file(skill_id, path))
    except (LookupError, ValueError) as exc:
        raise _http_error(exc) from exc


@router.put("/{skill_id}", response_model=SkillOut, summary="更新 Skill")
def update_skill(skill_id: int, payload: SkillUpdateIn) -> SkillOut:
    """局部更新 `name` / `description` / `instructions`；不存在返回中文 404。"""
    try:
        updated = skill_service.update_skill(skill_id, payload.model_dump(exclude_unset=True))
    except (LookupError, ValueError) as exc:
        raise _http_error(exc) from exc
    if updated is None:
        raise HTTPException(status_code=404, detail="该 Skill 不存在，可能已被删除。")
    return SkillOut(**updated)


@router.delete("/{skill_id}", response_model=SkillDeleteOut, summary="删除 Skill")
def delete_skill(skill_id: int) -> SkillDeleteOut:
    """删除 Skill 并同步清理其全部目标绑定行与托管目录（技能本体删除，不残留文件）。"""
    if not skill_service.delete_skill(skill_id):
        raise HTTPException(status_code=404, detail="该 Skill 不存在，可能已被删除。")
    return SkillDeleteOut(deleted=True, id=skill_id)
