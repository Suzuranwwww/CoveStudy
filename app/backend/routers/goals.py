"""学习目标路由：目标增删改查（`/api/goals`）与目标级 Skill 绑定（`/api/goals/{id}/skills`）。"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query

from ..core import db_manager
from ..schemas import (
    GoalCreateIn,
    GoalDeleteOut,
    GoalOut,
    GoalSkillOut,
    GoalSkillsBindIn,
    GoalSkillUnbindOut,
    GoalStatusFilter,
    GoalUpdateIn,
)
from ..services import goal_service, skill_service

router = APIRouter(prefix="/api/goals", tags=["goals"])


def _detail(exc: ValueError) -> HTTPException:
    """把服务层中文 ValueError 转成 422 业务提示。"""
    return HTTPException(status_code=422, detail=str(exc))


def _skill_error(exc: Exception) -> HTTPException:
    """把 Skill 绑定异常翻译成 400（超上限）/ 404（目标或 Skill 不存在）。"""
    if isinstance(exc, db_manager.SkillLimitError):
        return HTTPException(status_code=400, detail=str(exc))
    if isinstance(exc, LookupError):
        return HTTPException(status_code=404, detail=str(exc))
    return HTTPException(status_code=400, detail=str(exc))


@router.get("", response_model=list[GoalOut], summary="学习目标列表")
def read_goals(
    status: GoalStatusFilter = Query("active", description="active / completed / archived / all"),
) -> list[GoalOut]:
    """按状态返回学习目标（含任务进度、累计专注时长与剩余天数）。"""
    return [GoalOut(**item) for item in goal_service.list_goals(status)]


@router.post("", response_model=GoalOut, summary="新建学习目标")
def create_goal(payload: GoalCreateIn) -> GoalOut:
    """新建学习目标并返回完整输出。"""
    try:
        return GoalOut(**goal_service.create_goal(payload.model_dump()))
    except ValueError as exc:
        raise _detail(exc) from exc


@router.put("/{goal_id}", response_model=GoalOut, summary="更新学习目标")
def update_goal(goal_id: int, payload: GoalUpdateIn) -> GoalOut:
    """局部更新学习目标；`target_date` 传空串表示清空截止日。"""
    try:
        updated = goal_service.update_goal(goal_id, payload.model_dump(exclude_unset=True))
    except ValueError as exc:
        raise _detail(exc) from exc
    if updated is None:
        raise HTTPException(status_code=404, detail="该学习目标不存在，可能已被删除。")
    return GoalOut(**updated)


@router.delete("/{goal_id}", response_model=GoalDeleteOut, summary="删除学习目标")
def delete_goal(goal_id: int) -> GoalDeleteOut:
    """删除目标及下属行动项，历史专注记录与认知卡仅置空外键、完整保留。"""
    if not goal_service.delete_goal(goal_id):
        raise HTTPException(status_code=404, detail="该学习目标不存在，可能已被删除。")
    return GoalDeleteOut(deleted=True, id=goal_id)


# --------------------------------------------------------------------------------------
# 目标级 Skill 绑定（专 Skill 专办：切换目标即切换生效指令，最多同时激活 2 个）
# --------------------------------------------------------------------------------------

@router.get("/{goal_id}/skills", response_model=list[GoalSkillOut], summary="目标已绑定 Skill 列表")
def read_goal_skills(goal_id: int) -> list[GoalSkillOut]:
    """返回该目标下已绑定的 Skill（按绑定先后顺序），目标不存在返回中文 404。"""
    try:
        return [GoalSkillOut(**item) for item in skill_service.list_goal_skills(goal_id)]
    except (LookupError, ValueError) as exc:
        raise _skill_error(exc) from exc


@router.put("/{goal_id}/skills", response_model=list[GoalSkillOut], summary="原子替换目标 Skill 绑定")
def replace_goal_skills(goal_id: int, payload: GoalSkillsBindIn) -> list[GoalSkillOut]:
    """单事务原子替换绑定列表（去重保序）；超过 2 个返回 400 中文提示。"""
    try:
        items = skill_service.replace_goal_skills(goal_id, payload.skill_ids)
    except (LookupError, ValueError) as exc:
        raise _skill_error(exc) from exc
    return [GoalSkillOut(**item) for item in items]


@router.post("/{goal_id}/skills/{skill_id}", response_model=GoalSkillOut, summary="一键绑定并激活 Skill")
def bind_goal_skill(goal_id: int, skill_id: int) -> GoalSkillOut:
    """绑定并激活单个 Skill；已绑定幂等返回，未绑定且已满 2 个返回 400 中文提示。"""
    try:
        return GoalSkillOut(**skill_service.bind_goal_skill(goal_id, skill_id))
    except (LookupError, ValueError) as exc:
        raise _skill_error(exc) from exc


@router.delete("/{goal_id}/skills/{skill_id}", response_model=GoalSkillUnbindOut, summary="解绑目标与 Skill")
def unbind_goal_skill(goal_id: int, skill_id: int) -> GoalSkillUnbindOut:
    """仅解除绑定关系，绝不删除 Skill 本体。"""
    try:
        unbound = skill_service.unbind_goal_skill(goal_id, skill_id)
    except (LookupError, ValueError) as exc:
        raise _skill_error(exc) from exc
    if not unbound:
        raise HTTPException(status_code=404, detail="该目标未绑定此 Skill，可能已被解绑。")
    return GoalSkillUnbindOut(unbound=True, goal_id=goal_id, skill_id=skill_id)
