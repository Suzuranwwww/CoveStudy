"""收工小结与认知卡路由：`/api/reflections`。"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query

from ..schemas import (
    ReflectionCreateIn,
    ReflectionDeleteOut,
    ReflectionOut,
    ReflectionUpdateIn,
)
from ..services import reflection_service

router = APIRouter(prefix="/api/reflections", tags=["reflections"])


def _bad_request(exc: Exception) -> HTTPException:
    """把服务层异常翻译成中文 404 / 422 业务提示。"""
    if isinstance(exc, LookupError):
        return HTTPException(status_code=404, detail=str(exc))
    return HTTPException(status_code=422, detail=str(exc))


@router.get("", response_model=list[ReflectionOut], summary="收工小结列表")
def read_reflections(
    goal_id: int | None = Query(None, description="可选：只看某个目标下的小结"),
    date: str | None = Query(None, description="可选：只看某一天（YYYY-MM-DD）"),
    limit: int = Query(30, ge=1, le=200, description="返回条数上限，1~200"),
) -> list[ReflectionOut]:
    """按目标/日期返回收工小结，默认按创建时间倒序取 30 条。"""
    try:
        items = reflection_service.list_reflections(goal_id=goal_id, date_str=date, limit=limit)
    except ValueError as exc:
        raise _bad_request(exc) from exc
    return [ReflectionOut(**item) for item in items]


@router.post("", response_model=ReflectionOut, summary="保存收工小结")
def create_reflection(payload: ReflectionCreateIn) -> ReflectionOut:
    """保存 10 秒大白话心得与认知卡；仅传 `task_id` 时自动补全所属目标。"""
    try:
        return ReflectionOut(**reflection_service.create_reflection(payload.model_dump()))
    except (LookupError, ValueError) as exc:
        raise _bad_request(exc) from exc


@router.put("/{reflection_id}", response_model=ReflectionOut, summary="更新收工小结")
def update_reflection(reflection_id: int, payload: ReflectionUpdateIn) -> ReflectionOut:
    """局部更新心得、认知卡、掌握度或费曼问答（供 AI 评估结果回写）。"""
    updated = reflection_service.update_reflection(
        reflection_id, payload.model_dump(exclude_unset=True)
    )
    if updated is None:
        raise HTTPException(status_code=404, detail="该学习小结不存在，可能已被删除。")
    return ReflectionOut(**updated)


@router.delete("/{reflection_id}", response_model=ReflectionDeleteOut, summary="删除收工小结")
def delete_reflection(reflection_id: int) -> ReflectionDeleteOut:
    """删除一条收工小结，不影响专注记录与目标/任务。"""
    if not reflection_service.delete_reflection(reflection_id):
        raise HTTPException(status_code=404, detail="该学习小结不存在，可能已被删除。")
    return ReflectionDeleteOut(deleted=True, id=reflection_id)
