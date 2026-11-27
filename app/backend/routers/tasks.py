"""极简行动项路由：任务增删改查、批量原子落盘与今日限流队列（`/api/tasks`）。"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, Query

from ..schemas import (
    TaskBatchCreateIn,
    TaskCreateIn,
    TaskDeleteOut,
    TaskOut,
    TaskStatusFilter,
    TaskUpdateIn,
    TodayTasksOut,
)
from ..services import task_service

router = APIRouter(prefix="/api/tasks", tags=["tasks"])


def _bad_request(exc: Exception) -> HTTPException:
    """把服务层异常翻译成中文 404 / 422 业务提示。"""
    if isinstance(exc, LookupError):
        return HTTPException(status_code=404, detail=str(exc))
    return HTTPException(status_code=422, detail=str(exc))


@router.get("/today", response_model=TodayTasksOut, summary="今日限流队列（最多 3 件事）")
def read_today_tasks(limit: int = Query(3, ge=1, le=10, description="今日最多展示几件事，1~10")) -> TodayTasksOut:
    """返回今日待办队列（今日计划 → 温和顺延 → 无日期下一步微任务）与完成/积压计数。"""
    return TodayTasksOut(**task_service.today_queue(limit=limit))


@router.get("", response_model=list[TaskOut], summary="行动项列表")
def read_tasks(
    goal_id: int | None = Query(None, description="可选：只看某个目标下的行动项"),
    status: TaskStatusFilter = Query("all", description="all / todo / done"),
) -> list[TaskOut]:
    """按目标与状态返回行动项列表（含目标标题、色值与温和顺延标记）。"""
    return [TaskOut(**item) for item in task_service.list_tasks(goal_id=goal_id, status=status)]


@router.post("", response_model=TaskOut, summary="新建单条行动项")
def create_task(payload: TaskCreateIn) -> TaskOut:
    """新建一条行动项；传入 `goal_id` 时必须对应存在的目标。"""
    try:
        return TaskOut(**task_service.create_task(payload.model_dump()))
    except (LookupError, ValueError) as exc:
        raise _bad_request(exc) from exc


@router.post("/batch", response_model=list[TaskOut], summary="批量落盘行动项")
def create_tasks_batch(payload: TaskBatchCreateIn) -> list[TaskOut]:
    """在单个事务中原子写入 1~50 条行动项（任一失败整批回滚）。"""
    try:
        return [TaskOut(**item) for item in task_service.create_batch(payload.model_dump())]
    except (LookupError, ValueError) as exc:
        raise _bad_request(exc) from exc


@router.put("/{task_id}", response_model=TaskOut, summary="更新行动项")
def update_task(task_id: int, payload: TaskUpdateIn) -> TaskOut:
    """局部更新行动项；切成 `done` 自动写完成时间，切回 `todo` 自动清空。"""
    try:
        updated = task_service.update_task(task_id, payload.model_dump(exclude_unset=True))
    except (LookupError, ValueError) as exc:
        raise _bad_request(exc) from exc
    if updated is None:
        raise HTTPException(status_code=404, detail="该行动项不存在，可能已被删除。")
    return TaskOut(**updated)


@router.delete("/{task_id}", response_model=TaskDeleteOut, summary="删除行动项")
def delete_task(task_id: int) -> TaskDeleteOut:
    """删除行动项，历史专注记录与认知卡仅置空外键、完整保留。"""
    if not task_service.delete_task(task_id):
        raise HTTPException(status_code=404, detail="该行动项不存在，可能已被删除。")
    return TaskDeleteOut(deleted=True, id=task_id)
