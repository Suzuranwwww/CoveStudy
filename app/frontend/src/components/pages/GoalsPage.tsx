/**
 * Phase 2 「目标与计划」核心页面（GoalsPage）。
 *
 * 职责：
 * 1. 反内耗极简双栏布局：桌面端左栏目标清单（316px）+ 右栏极简两层行动清单，窄屏流畅堆叠；
 * 2. 管理学习目标生命周期（新建、编辑、完成、归档、恢复、安心删除）与独立临时微任务；
 * 3. 挂载王牌「AI 30 秒拆计划（勾删选择题）」弹窗，支持勾删编辑后原子批量落盘；
 * 4. 任意目标或行动项变更后立即同步 `refreshHomeSummary()` 并通知全局递增刷新信号，
 *    确保首页大厅「一键续学」、右侧焦点卡与 42 格日历里程碑实时联动。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import {
  GoalListPanel,
  type GoalSelection,
} from '@/components/goals/GoalListPanel';
import { TaskActionPanel } from '@/components/goals/TaskActionPanel';
import { GoalFormModal } from '@/components/goals/GoalFormModal';
import { AiPlanBreakdownModal } from '@/components/goals/AiPlanBreakdownModal';
import {
  GoalSkillDrawer,
  type GoalSkillDrawerView,
} from '@/components/skills/GoalSkillDrawer';
import {
  SKILL_ACTIVE_LIMIT,
  type FocusLaunchInput,
  type GoalOut,
  type GoalSkillOut,
  type GoalStatus,
  type TaskCreateIn,
  type TaskOut,
  type TaskUpdateIn,
} from '@/types/api';

export interface GoalsPageProps {
  /** 全站专注入口（支持带 taskId / taskTitle 一键直启沉浸专注） */
  onStartFocus?: (input?: FocusLaunchInput) => void;
  /** 目标或行动项发生数据变更时触发，供 App 联动刷新日历里程碑 */
  onDataChanged?: () => void;
}

export function GoalsPage({ onStartFocus, onDataChanged }: GoalsPageProps) {
  const { homeSummary, refreshHomeSummary, showToast } = useApp();

  // 左栏筛选与目标列表状态
  const [statusFilter, setStatusFilter] = useState<GoalStatus>('active');
  const [goals, setGoals] = useState<GoalOut[]>([]);
  const [goalsLoading, setGoalsLoading] = useState<boolean>(true);
  const [pageError, setPageError] = useState<string | null>(null);

  // 当前选中视图（目标 ID 或独立临时微任务）
  const [selection, setSelection] = useState<GoalSelection>({
    kind: 'standalone',
  });
  const hasInitializedSelectionRef = useRef<boolean>(false);

  // 右栏行动项与独立任务计数
  const [tasks, setTasks] = useState<TaskOut[]>([]);
  const [tasksLoading, setTasksLoading] = useState<boolean>(false);
  const [standaloneTodoCount, setStandaloneTodoCount] = useState<number>(0);

  // 弹窗与目标专属 Skill 抽屉状态
  const [goalModalOpen, setGoalModalOpen] = useState<boolean>(false);
  const [editingGoal, setEditingGoal] = useState<GoalOut | null>(null);
  const [aiModalGoal, setAiModalGoal] = useState<GoalOut | null>(null);
  const [goalSkills, setGoalSkills] = useState<GoalSkillOut[]>([]);
  const [goalSkillsLoading, setGoalSkillsLoading] = useState<boolean>(false);
  const [skillDrawerOpen, setSkillDrawerOpen] = useState<boolean>(false);
  const [skillDrawerView, setSkillDrawerView] = useState<GoalSkillDrawerView>('manage');

  // 请求竞态防抖序号
  const goalsReqSeqRef = useRef<number>(0);
  const tasksReqSeqRef = useRef<number>(0);
  const goalSkillsReqSeqRef = useRef<number>(0);

  /** 拉取独立临时微任务的未完成条数（前端基于无 goal_id 全量接口精确过滤）。 */
  const refreshStandaloneCount = useCallback(async () => {
    try {
      const allTodo = await api.getTasks({ status: 'todo' });
      const count = allTodo.filter((item) => item.goal_id === null).length;
      setStandaloneTodoCount(count);
    } catch {
      // 计数刷新失败不阻塞主操作
    }
  }, []);

  /** 拉取指定状态的学习目标列表，并智能维护当前选中项。 */
  const fetchGoals = useCallback(
    async (
      targetStatus: GoalStatus,
      options: { preferredGoalId?: number | null; forceSelectFirst?: boolean } = {},
    ) => {
      const seq = ++goalsReqSeqRef.current;
      setGoalsLoading(true);
      setPageError(null);

      try {
        const list = await api.getGoals(targetStatus);
        if (seq !== goalsReqSeqRef.current) return;
        setGoals(list);

        setSelection((prev) => {
          if (typeof options.preferredGoalId === 'number') {
            if (list.some((g) => g.id === options.preferredGoalId)) {
              hasInitializedSelectionRef.current = true;
              return { kind: 'goal', goalId: options.preferredGoalId };
            }
          }

          if (!hasInitializedSelectionRef.current || options.forceSelectFirst) {
            hasInitializedSelectionRef.current = true;
            if (list.length > 0) {
              return { kind: 'goal', goalId: list[0].id };
            }
            return { kind: 'goal', goalId: -1 };
          }

          if (prev.kind === 'standalone') {
            return prev;
          }

          if (list.some((g) => g.id === prev.goalId)) {
            return prev;
          }

          if (list.length > 0) {
            return { kind: 'goal', goalId: list[0].id };
          }

          return { kind: 'goal', goalId: -1 };
        });
      } catch (err) {
        if (seq !== goalsReqSeqRef.current) return;
        setPageError(
          getFriendlyErrorMessage(err, '加载学习目标列表失败，请确认本地学习服务已启动'),
        );
      } finally {
        if (seq === goalsReqSeqRef.current) {
          setGoalsLoading(false);
        }
      }
    },
    [],
  );

  /** 根据当前 selection 拉取右栏行动项列表。 */
  const fetchTasksForSelection = useCallback(async (currentSel: GoalSelection) => {
    const seq = ++tasksReqSeqRef.current;

    if (currentSel.kind === 'goal' && currentSel.goalId <= 0) {
      setTasks([]);
      setTasksLoading(false);
      return;
    }

    setTasksLoading(true);
    try {
      if (currentSel.kind === 'standalone') {
        const allTasks = await api.getTasks({ status: 'all' });
        if (seq !== tasksReqSeqRef.current) return;
        const standalone = allTasks.filter((item) => item.goal_id === null);
        setTasks(standalone);
        setStandaloneTodoCount(
          standalone.filter((item) => item.status === 'todo').length,
        );
      } else {
        const goalTasks = await api.getTasks({
          goalId: currentSel.goalId,
          status: 'all',
        });
        if (seq !== tasksReqSeqRef.current) return;
        setTasks(goalTasks);
      }
    } catch (err) {
      if (seq !== tasksReqSeqRef.current) return;
      showToast(getFriendlyErrorMessage(err, '行动清单加载失败，请稍后重试'), 'error');
    } finally {
      if (seq === tasksReqSeqRef.current) {
        setTasksLoading(false);
      }
    }
  }, [showToast]);

  // 初始与筛选切换时拉取目标和独立微任务计数
  useEffect(() => {
    void fetchGoals(statusFilter);
  }, [statusFilter, fetchGoals]);

  useEffect(() => {
    void refreshStandaloneCount();
  }, [refreshStandaloneCount]);

  // 选中项变化时加载对应行动清单
  useEffect(() => {
    void fetchTasksForSelection(selection);
  }, [selection, fetchTasksForSelection]);

  const selectedGoal = useMemo(() => {
    if (selection.kind !== 'goal') return null;
    return goals.find((g) => g.id === selection.goalId) ?? null;
  }, [goals, selection]);

  /** 拉取当前选中目标已绑定的专属 Skill（切换目标或切到独立微任务时立刻清旧防串味）。 */
  const fetchGoalSkills = useCallback(async (goalId: number | null) => {
    const seq = ++goalSkillsReqSeqRef.current;
    if (goalId === null) {
      setGoalSkills([]);
      setGoalSkillsLoading(false);
      return;
    }

    setGoalSkills([]);
    setGoalSkillsLoading(true);
    try {
      const bindings = await api.getGoalSkills(goalId);
      if (seq !== goalSkillsReqSeqRef.current) return;
      setGoalSkills(bindings);
    } catch {
      if (seq !== goalSkillsReqSeqRef.current) return;
      setGoalSkills([]);
    } finally {
      if (seq === goalSkillsReqSeqRef.current) {
        setGoalSkillsLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchGoalSkills(selectedGoal?.id ?? null);
  }, [fetchGoalSkills, selectedGoal?.id]);

  const activeGoalSkills = useMemo(
    () => goalSkills.filter((item) => item.enabled).slice(0, SKILL_ACTIVE_LIMIT),
    [goalSkills],
  );

  const handleOpenSkillDrawer = useCallback((view: GoalSkillDrawerView = 'manage') => {
    setSkillDrawerView(view);
    setSkillDrawerOpen(true);
  }, []);

  /** 统一联动刷新首页汇总与全站刷新信号。 */
  const syncGlobalState = useCallback(async () => {
    await refreshHomeSummary();
    onDataChanged?.();
  }, [refreshHomeSummary, onDataChanged]);

  const handleChangeStatusFilter = (nextStatus: GoalStatus) => {
    if (nextStatus === statusFilter) return;
    setStatusFilter(nextStatus);
    hasInitializedSelectionRef.current = false;
  };

  const handleOpenCreateGoal = () => {
    setEditingGoal(null);
    setGoalModalOpen(true);
  };

  const handleEditGoal = (goal: GoalOut) => {
    setEditingGoal(goal);
    setGoalModalOpen(true);
  };

  const handleGoalSaved = (saved: GoalOut, isEdit: boolean) => {
    showToast(
      isEdit ? `已更新目标「${saved.title}」` : `已创建目标「${saved.title}」`,
      'success',
    );
    if (!isEdit && statusFilter !== 'active') {
      setStatusFilter('active');
    }
    void fetchGoals(isEdit ? statusFilter : 'active', {
      preferredGoalId: saved.id,
    });
    void syncGlobalState();
  };

  const handleChangeGoalStatus = async (goal: GoalOut, nextStatus: GoalStatus) => {
    try {
      await api.updateGoal(goal.id, { status: nextStatus });
      const label =
        nextStatus === 'completed'
          ? '已完成'
          : nextStatus === 'archived'
            ? '已归档'
            : '进行中';
      showToast(`已将「${goal.title}」标记为${label}`, 'success');
      await fetchGoals(statusFilter, { forceSelectFirst: false });
      await syncGlobalState();
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '更新目标状态失败'), 'error');
    }
  };

  const handleDeleteGoal = async (goal: GoalOut) => {
    try {
      await api.deleteGoal(goal.id);
      showToast('已删除学习目标，历史专注与认知卡已完整保留', 'info');
      await fetchGoals(statusFilter, { forceSelectFirst: true });
      await refreshStandaloneCount();
      await syncGlobalState();
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '删除目标失败，请稍后重试'), 'error');
    }
  };

  const handleCreateTask = async (payload: TaskCreateIn): Promise<boolean> => {
    try {
      const created = await api.createTask(payload);
      setTasks((prev) => [...prev, created]);
      if (payload.goal_id === null || payload.goal_id === undefined) {
        setStandaloneTodoCount((c) => c + 1);
      } else {
        void fetchGoals(statusFilter);
      }
      void syncGlobalState();
      return true;
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '添加行动项失败，请检查输入'), 'error');
      return false;
    }
  };

  const handleToggleTaskStatus = async (task: TaskOut) => {
    const nextStatus = task.status === 'done' ? 'todo' : 'done';
    try {
      const updated = await api.updateTask(task.id, { status: nextStatus });
      setTasks((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      if (task.goal_id === null) {
        setStandaloneTodoCount((c) =>
          Math.max(0, c + (nextStatus === 'done' ? -1 : 1)),
        );
      } else {
        void fetchGoals(statusFilter);
      }
      await syncGlobalState();
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '更新行动状态失败'), 'error');
    }
  };

  const handleUpdateTask = async (
    taskId: number,
    payload: TaskUpdateIn,
  ): Promise<boolean> => {
    try {
      const updated = await api.updateTask(taskId, payload);
      setTasks((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      void syncGlobalState();
      return true;
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '保存行动项修改失败'), 'error');
      return false;
    }
  };

  const handleDeleteTask = async (taskId: number) => {
    const target = tasks.find((t) => t.id === taskId);
    try {
      await api.deleteTask(taskId);
      setTasks((prev) => prev.filter((item) => item.id !== taskId));
      if (target?.goal_id === null) {
        if (target.status === 'todo') {
          setStandaloneTodoCount((c) => Math.max(0, c - 1));
        }
      } else {
        void fetchGoals(statusFilter);
      }
      void syncGlobalState();
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '删除行动项失败'), 'error');
    }
  };

  const handleAiPlanAdopted = (adoptedCount: number, updatedStage: boolean) => {
    const suffix = updatedStage ? '，并同步更新了目标当前阶段' : '';
    showToast(`已采纳 ${adoptedCount} 条微行动${suffix}`, 'success');
    void fetchGoals(statusFilter);
    void fetchTasksForSelection(selection);
    void syncGlobalState();
  };

  const defaultDailyMins = homeSummary?.daily_goal_mins ?? 60;

  return (
    <div
      className="mx-auto flex w-full max-w-[1280px] flex-col"
      style={{ gap: 'var(--space-gap)' }}
    >
      {/* 全局加载失败重试条 */}
      {pageError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--status-bad-soft)',
            border: '1px solid var(--status-bad-border)',
            color: 'var(--status-bad)',
          }}
        >
          <span className="inline-flex items-center gap-2">
            <AlertCircle className="h-4 w-4 shrink-0" strokeWidth={2} />
            <span>{pageError}</span>
          </span>
          <button
            type="button"
            onClick={() => void fetchGoals(statusFilter)}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap font-semibold underline underline-offset-2"
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
            <span>重新加载</span>
          </button>
        </div>
      )}

      {/* 反内耗极简双栏主体：桌面端左右分栏，窄屏流畅上下堆叠 */}
      <div
        className="flex flex-col lg:flex-row lg:items-start"
        style={{ gap: 'var(--space-gap)' }}
      >
        <GoalListPanel
          statusFilter={statusFilter}
          onChangeStatusFilter={handleChangeStatusFilter}
          goals={goals}
          loading={goalsLoading}
          selection={selection}
          onSelect={setSelection}
          standaloneTodoCount={standaloneTodoCount}
          onOpenCreateGoal={handleOpenCreateGoal}
        />

        <TaskActionPanel
          mode={selection.kind}
          goal={selectedGoal}
          tasks={tasks}
          loading={tasksLoading}
          goalSkills={activeGoalSkills}
          goalSkillsLoading={goalSkillsLoading}
          onOpenSkillDrawer={handleOpenSkillDrawer}
          onOpenCreateGoal={handleOpenCreateGoal}
          onEditGoal={handleEditGoal}
          onOpenAiBreakdown={(targetGoal) => setAiModalGoal(targetGoal)}
          onChangeGoalStatus={handleChangeGoalStatus}
          onDeleteGoal={handleDeleteGoal}
          onCreateTask={handleCreateTask}
          onToggleTaskStatus={handleToggleTaskStatus}
          onUpdateTask={handleUpdateTask}
          onDeleteTask={handleDeleteTask}
          onStartFocus={onStartFocus}
        />
      </div>

      {/* 新建 / 编辑学习目标弹窗 */}
      <GoalFormModal
        open={goalModalOpen}
        editingGoal={editingGoal}
        onClose={() => setGoalModalOpen(false)}
        onSaved={handleGoalSaved}
      />

      {/* 王牌功能：AI 30 秒拆计划（勾删选择题）弹窗（自动透传 goal_id 与本目标专属 Skill） */}
      <AiPlanBreakdownModal
        open={aiModalGoal !== null}
        goal={aiModalGoal}
        activeGoalSkills={
          aiModalGoal && selectedGoal && aiModalGoal.id === selectedGoal.id
            ? activeGoalSkills
            : []
        }
        defaultDailyMins={defaultDailyMins}
        onClose={() => setAiModalGoal(null)}
        onAdopted={handleAiPlanAdopted}
      />

      {/* 共享「目标专属 Skill 管理与安装中心」抽屉 */}
      <GoalSkillDrawer
        open={skillDrawerOpen}
        goal={selectedGoal}
        allGoals={goals}
        initialView={skillDrawerView}
        onClose={() => setSkillDrawerOpen(false)}
        onChanged={() => void fetchGoalSkills(selectedGoal?.id ?? null)}
      />
    </div>
  );
}
