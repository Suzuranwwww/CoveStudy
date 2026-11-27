/**
 * 右侧当前选中目标 / 独立微任务行动清单工作区组件（TaskActionPanel）。
 *
 * 职责：
 * 1. 展示当前学习目标头部信息、任务进度与累计专注，并提供「AI 帮我拆计划」、编辑、
 *    标记完成/归档/恢复、以及带安心历史保留说明的内联删除确认；
 * 2. 提供零摩擦「极速单行输入框」（输入标题按 Enter 秒加 1 条微行动，估时与计划日均可选）；
 * 3. 严格执行两层上限：按 `stage_label` 轻分组（无标签归入「行动清单」），每条行动支持
 *    一键勾选/撤销、温和中性「顺延」徽标（绝不标红字“逾期”）、内联轻编辑/删除，
 *    以及一键携带 `task_id` 与 `est_mins` 直启沉浸专注的「专注」快捷按钮。
 */

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  Archive,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  History,
  Inbox,
  ListChecks,
  Loader2,
  Pencil,
  Play,
  Plus,
  Puzzle,
  RotateCcw,
  Sparkles,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { getLocalTodayParts } from '@/components/home/homeUtils';
import {
  clampTaskEstMins,
  formatGoalDaysLeft,
  formatShortPlanDate,
  groupTasksByStage,
} from '@/components/goals/goalUtils';
import {
  SKILL_ACTIVE_LIMIT,
  type FocusLaunchInput,
  type GoalOut,
  type GoalSkillOut,
  type GoalStatus,
  type TaskCreateIn,
  type TaskOut,
  type TaskStatusFilter,
  type TaskUpdateIn,
} from '@/types/api';

export interface TaskActionPanelProps {
  /** 当前展示模式：具体目标或独立临时微任务 */
  mode: 'goal' | 'standalone';
  /** 当前选中的目标（mode === 'goal' 时有效） */
  goal: GoalOut | null;
  /** 当前视图下的全部行动项 */
  tasks: TaskOut[];
  /** 是否正在加载行动项 */
  loading: boolean;
  /** 当前目标已激活的专属 Skill（最多 2 个） */
  goalSkills?: GoalSkillOut[];
  /** 当前目标专属 Skill 是否加载中 */
  goalSkillsLoading?: boolean;
  /** 打开共享的「目标专属 Skill 管理与安装中心」抽屉 */
  onOpenSkillDrawer?: (view?: 'manage' | 'import') => void;
  /** 打开新建目标弹窗（空状态引导用） */
  onOpenCreateGoal: () => void;
  /** 打开编辑当前目标弹窗 */
  onEditGoal: (goal: GoalOut) => void;
  /** 打开 AI 30 秒拆计划弹窗 */
  onOpenAiBreakdown: (goal: GoalOut) => void;
  /** 更新目标状态（active / completed / archived） */
  onChangeGoalStatus: (goal: GoalOut, nextStatus: GoalStatus) => Promise<void>;
  /** 删除目标 */
  onDeleteGoal: (goal: GoalOut) => Promise<void>;
  /** 快速新增单条行动项 */
  onCreateTask: (payload: TaskCreateIn) => Promise<boolean>;
  /** 切换行动项完成状态 */
  onToggleTaskStatus: (task: TaskOut) => Promise<void>;
  /** 局部更新行动项（内联轻编辑） */
  onUpdateTask: (taskId: number, payload: TaskUpdateIn) => Promise<boolean>;
  /** 删除行动项 */
  onDeleteTask: (taskId: number) => Promise<void>;
  /** 一键带任务上下文开启专注 */
  onStartFocus?: (input?: FocusLaunchInput) => void;
}

const EST_MINS_QUICK_OPTIONS = [15, 25, 45, 60] as const;

export function TaskActionPanel({
  mode,
  goal,
  tasks,
  loading,
  goalSkills = [],
  goalSkillsLoading = false,
  onOpenSkillDrawer,
  onOpenCreateGoal,
  onEditGoal,
  onOpenAiBreakdown,
  onChangeGoalStatus,
  onDeleteGoal,
  onCreateTask,
  onToggleTaskStatus,
  onUpdateTask,
  onDeleteTask,
  onStartFocus,
}: TaskActionPanelProps) {
  const todayStr = useMemo(() => getLocalTodayParts().dateStr, []);

  // 任务状态过滤
  const [taskFilter, setTaskFilter] = useState<TaskStatusFilter>('all');

  // 极速单行新增条状态
  const [quickTitle, setQuickTitle] = useState<string>('');
  const [quickEstMins, setQuickEstMins] = useState<number>(25);
  const [quickPlannedDate, setQuickPlannedDate] = useState<string>('');
  const [quickStageLabel, setQuickStageLabel] = useState<string>('');
  const [creatingTask, setCreatingTask] = useState<boolean>(false);
  const quickInputRef = useRef<HTMLInputElement | null>(null);

  // 目标操作与删除确认状态
  const [confirmDeleteGoal, setConfirmDeleteGoal] = useState<boolean>(false);
  const [goalActionBusy, setGoalActionBusy] = useState<boolean>(false);

  // 单条任务操作状态（防连点、内联编辑、迷你删除确认）
  const [togglingTaskIds, setTogglingTaskIds] = useState<Set<number>>(new Set());
  const [editingTaskId, setEditingTaskId] = useState<number | null>(null);
  const [editTitle, setEditTitle] = useState<string>('');
  const [editEstMins, setEditEstMins] = useState<number>(25);
  const [editPlannedDate, setEditPlannedDate] = useState<string>('');
  const [editStageLabel, setEditStageLabel] = useState<string>('');
  const [savingTaskEdit, setSavingTaskEdit] = useState<boolean>(false);
  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<number | null>(null);
  const [deletingTaskId, setDeletingTaskId] = useState<number | null>(null);

  // 切换目标/视图时重置轻量临时状态
  useEffect(() => {
    setConfirmDeleteGoal(false);
    setEditingTaskId(null);
    setConfirmDeleteTaskId(null);
    setQuickStageLabel('');
  }, [mode, goal?.id]);

  // 统计数字
  const todoCount = useMemo(
    () => tasks.filter((item) => item.status === 'todo').length,
    [tasks],
  );
  const doneCount = tasks.length - todoCount;

  const filteredTasks = useMemo(() => {
    if (taskFilter === 'todo') return tasks.filter((t) => t.status === 'todo');
    if (taskFilter === 'done') return tasks.filter((t) => t.status === 'done');
    return tasks;
  }, [tasks, taskFilter]);

  const stageGroups = useMemo(
    () => groupTasksByStage(filteredTasks),
    [filteredTasks],
  );

  // 已有阶段快捷标签（便于新增时点选复用，不强迫填写）
  const existingStageLabels = useMemo(() => {
    const labels = new Set<string>();
    if (mode === 'goal' && goal?.current_stage.trim()) {
      labels.add(goal.current_stage.trim());
    }
    for (const item of tasks) {
      if (item.stage_label.trim()) {
        labels.add(item.stage_label.trim());
      }
    }
    return Array.from(labels).slice(0, 6);
  }, [mode, goal?.current_stage, tasks]);

  // 空状态：目标模式下当前没有任何可选目标
  if (mode === 'goal' && !goal) {
    return (
      <section
        data-tour="goals-tasks"
        aria-label="行动清单空状态"
        className="surface-card flex min-h-[380px] flex-1 flex-col items-center justify-center gap-4 px-6 py-12 text-center"
        style={{ boxShadow: 'var(--shadow-sm)' }}
      >
        <span
          className="flex h-12 w-12 items-center justify-center rounded-full"
          style={{
            backgroundColor: 'var(--accent-soft)',
            color: 'var(--accent)',
          }}
        >
          <ListChecks className="h-6 w-6" strokeWidth={1.85} />
        </span>
        <div className="max-w-[380px]">
          <h3
            className="m-0 text-[16px] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            先定一个清晰的学习方向
          </h3>
          <p
            className="mt-1.5 mb-0 text-[length:var(--font-size-sm)] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            创建一个学习目标后，你可以手写微行动，也可以让 AI 在 30 秒内生成可勾删的小步行动建议，并直接一键开启专注。
          </p>
        </div>
        <button
          type="button"
          onClick={onOpenCreateGoal}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-5 py-2.5 text-[length:var(--font-size-sm)] font-semibold transition-all hover:brightness-105"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          <Plus className="h-4 w-4" strokeWidth={2.2} />
          <span>新建学习目标</span>
        </button>
      </section>
    );
  }

  const handleQuickCreateSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = quickTitle.trim();
    if (!trimmed || creatingTask) return;

    setCreatingTask(true);
    try {
      const ok = await onCreateTask({
        title: trimmed.slice(0, 120),
        goal_id: mode === 'goal' && goal ? goal.id : null,
        stage_label: quickStageLabel.trim(),
        planned_date: quickPlannedDate.trim() || null,
        est_mins: clampTaskEstMins(quickEstMins, 25),
      });
      if (ok) {
        setQuickTitle('');
        quickInputRef.current?.focus();
      }
    } finally {
      setCreatingTask(false);
    }
  };

  const handleToggle = async (task: TaskOut) => {
    if (togglingTaskIds.has(task.id)) return;
    setTogglingTaskIds((prev) => new Set(prev).add(task.id));
    try {
      await onToggleTaskStatus(task);
    } finally {
      setTogglingTaskIds((prev) => {
        const next = new Set(prev);
        next.delete(task.id);
        return next;
      });
    }
  };

  const beginEditTask = (task: TaskOut) => {
    setConfirmDeleteTaskId(null);
    setEditingTaskId(task.id);
    setEditTitle(task.title);
    setEditEstMins(task.est_mins);
    setEditPlannedDate(task.planned_date ?? '');
    setEditStageLabel(task.stage_label ?? '');
  };

  const commitEditTask = async (task: TaskOut) => {
    const trimmed = editTitle.trim();
    if (!trimmed || savingTaskEdit) return;
    setSavingTaskEdit(true);
    try {
      const ok = await onUpdateTask(task.id, {
        title: trimmed.slice(0, 120),
        est_mins: clampTaskEstMins(editEstMins, task.est_mins),
        // 显式传空串以支持清空原计划日
        planned_date: editPlannedDate.trim(),
        stage_label: editStageLabel.trim(),
      });
      if (ok) {
        setEditingTaskId(null);
      }
    } finally {
      setSavingTaskEdit(false);
    }
  };

  const handleConfirmDeleteTask = async (taskId: number) => {
    setDeletingTaskId(taskId);
    try {
      await onDeleteTask(taskId);
      setConfirmDeleteTaskId(null);
    } finally {
      setDeletingTaskId(null);
    }
  };

  const handleGoalStatusAction = async (nextStatus: GoalStatus) => {
    if (!goal || goalActionBusy) return;
    setGoalActionBusy(true);
    try {
      await onChangeGoalStatus(goal, nextStatus);
    } finally {
      setGoalActionBusy(false);
    }
  };

  const handleConfirmDeleteGoalAction = async () => {
    if (!goal || goalActionBusy) return;
    setGoalActionBusy(true);
    try {
      await onDeleteGoal(goal);
      setConfirmDeleteGoal(false);
    } finally {
      setGoalActionBusy(false);
    }
  };

  const daysBadge =
    mode === 'goal' && goal && goal.status === 'active'
      ? formatGoalDaysLeft(goal.days_left, goal.target_date)
      : null;

  const canQuickAdd = mode === 'standalone' || (goal !== null && goal.status !== 'archived');
  const onlyDefaultGroup =
    stageGroups.length === 1 && stageGroups[0].stageLabel === '行动清单';

  return (
    <section
      data-tour="goals-tasks"
      aria-label="行动清单工作区"
      className="surface-card flex min-w-0 flex-1 flex-col"
      style={{
        padding: 'var(--space-card)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      {/* ---------------- 一、顶部目标/独立任务头部 ---------------- */}
      {mode === 'goal' && goal ? (
        <div
          className="pb-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 rounded-full"
                  style={{ backgroundColor: goal.color || 'var(--accent)' }}
                />
                <h2
                  className="m-0 text-[18px] font-semibold leading-snug tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                  data-selectable="true"
                >
                  {goal.title}
                </h2>

                {goal.status === 'completed' && (
                  <span
                    className="rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--status-on-soft)',
                      border: '1px solid var(--status-on-border)',
                      color: 'var(--status-on)',
                    }}
                  >
                    已完成
                  </span>
                )}

                {goal.status === 'archived' && (
                  <span
                    className="rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-default)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    已归档
                  </span>
                )}

                {daysBadge && (
                  <span
                    className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
                    style={
                      daysBadge.tone === 'accent'
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            border: '1px solid var(--accent-border)',
                            color: 'var(--accent)',
                          }
                        : daysBadge.tone === 'warm'
                          ? {
                              backgroundColor: 'var(--warm-wood-soft)',
                              color: 'var(--warm-wood)',
                            }
                          : {
                              backgroundColor: 'var(--bg-surface-subtle)',
                              border: '1px solid var(--border-subtle)',
                              color: 'var(--text-secondary)',
                            }
                    }
                  >
                    <Calendar className="h-3 w-3" strokeWidth={1.9} />
                    <span>
                      {goal.target_date} · {daysBadge.text}
                    </span>
                  </span>
                )}
              </div>

              {(goal.current_stage.trim() || goal.description.trim()) && (
                <div className="mt-2 flex flex-col gap-1">
                  {goal.current_stage.trim() && (
                    <div
                      className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-medium"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      <Tag className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                      <span>当前阶段：{goal.current_stage}</span>
                    </div>
                  )}
                  {goal.description.trim() && (
                    <p
                      className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
                      style={{ color: 'var(--text-muted)' }}
                      data-selectable="true"
                    >
                      {goal.description}
                    </p>
                  )}
                </div>
              )}

              {/* 目标核心统计行 */}
              <div
                className="mt-2.5 flex flex-wrap items-center gap-3 text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <span>
                  已完成{' '}
                  <strong
                    className="font-[family-name:var(--font-mono)] font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    {goal.completed_tasks}
                  </strong>{' '}
                  / {goal.total_tasks} 项行动
                </span>
                <span style={{ color: 'var(--border-strong)' }}>·</span>
                <span className="inline-flex items-center gap-1">
                  <Clock className="h-3.5 w-3.5" strokeWidth={1.9} />
                  <span>
                    累计专注{' '}
                    <strong
                      className="font-[family-name:var(--font-mono)] font-semibold"
                      style={{ color: 'var(--accent)' }}
                    >
                      {goal.total_focus_mins}
                    </strong>{' '}
                    分钟
                  </span>
                </span>
              </div>

              {/* 目标已激活专属 Skill 轻展示（有绑定时才占用一行，零视觉冗余） */}
              {goalSkills.length > 0 && onOpenSkillDrawer && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span
                    className="inline-flex items-center gap-1 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Puzzle
                      className="h-3 w-3"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                    <span>已启用 Skill：</span>
                  </span>
                  {goalSkills.map(({ skill }) => (
                    <button
                      key={skill.id}
                      type="button"
                      onClick={() => onOpenSkillDrawer('manage')}
                      title={`管理目标专属 Skill「${skill.name}」`}
                      className="inline-flex max-w-[200px] cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors hover:brightness-95"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      <span className="truncate">{skill.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 目标头操作按钮组 */}
            <div data-tour="goals-actions" className="flex flex-wrap items-center gap-2">
              {goal.status === 'active' && (
                <button
                  type="button"
                  onClick={() => onOpenAiBreakdown(goal)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3.5 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 active:scale-[0.985]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent)',
                    color: 'var(--text-on-accent)',
                    boxShadow: 'var(--shadow-xs)',
                  }}
                >
                  <Sparkles className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                  <span>AI 帮我拆计划</span>
                </button>
              )}

              {onOpenSkillDrawer && (
                <button
                  type="button"
                  disabled={goalActionBusy}
                  onClick={() => onOpenSkillDrawer('manage')}
                  title="管理当前目标的专属 Skill（最多同时启用 2 个，切目标自动换装）"
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor:
                      goalSkills.length > 0 ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                    border: `1px solid ${goalSkills.length > 0 ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    color: goalSkills.length > 0 ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  {goalSkillsLoading ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={2} />
                  ) : (
                    <Puzzle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                  )}
                  <span>
                    专属 Skill（{goalSkills.length}/{SKILL_ACTIVE_LIMIT}）
                  </span>
                </button>
              )}

              <button
                type="button"
                disabled={goalActionBusy}
                onClick={() => onEditGoal(goal)}
                title="编辑目标"
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Pencil className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                <span>编辑</span>
              </button>

              {goal.status === 'active' ? (
                <>
                  <button
                    type="button"
                    disabled={goalActionBusy}
                    onClick={() => void handleGoalStatusAction('completed')}
                    title="标记为已完成"
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                    <span>标记完成</span>
                  </button>
                  <button
                    type="button"
                    disabled={goalActionBusy}
                    onClick={() => void handleGoalStatusAction('archived')}
                    title="暂缓并归档目标"
                    className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <Archive className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                    <span>归档</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={goalActionBusy}
                  onClick={() => void handleGoalStatusAction('active')}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  <RotateCcw className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
                  <span>恢复进行中</span>
                </button>
              )}

              <button
                type="button"
                disabled={goalActionBusy}
                onClick={() => setConfirmDeleteGoal((prev) => !prev)}
                title="删除该目标"
                aria-label="删除目标"
                className="flex h-8 w-8 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: confirmDeleteGoal
                    ? 'var(--status-bad-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1px solid ${confirmDeleteGoal ? 'var(--status-bad-border)' : 'var(--border-subtle)'}`,
                  color: confirmDeleteGoal ? 'var(--status-bad)' : 'var(--text-muted)',
                }}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={1.9} />
              </button>
            </div>
          </div>

          {/* 删除目标内联轻量确认条（明确历史专注与认知卡完整保留） */}
          {confirmDeleteGoal && (
            <div
              role="region"
              aria-label="确认删除学习目标"
              className="mt-3.5 flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--status-bad-border)',
              }}
            >
              <p
                className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
                style={{ color: 'var(--text-primary)' }}
              >
                确定删除目标「<strong>{goal.title}</strong>」及其下属行动清单吗？
                <span style={{ color: 'var(--text-secondary)' }}>
                  {' '}
                  历史专注记录与认知卡将完整保留，不会丢失。
                </span>
              </p>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={goalActionBusy}
                  onClick={() => setConfirmDeleteGoal(false)}
                  className="shrink-0 cursor-pointer whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={goalActionBusy}
                  onClick={() => void handleConfirmDeleteGoalAction()}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:opacity-55"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-bad)',
                    color: 'var(--text-on-accent)',
                  }}
                >
                  {goalActionBusy && (
                    <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2.2} />
                  )}
                  <span>确认删除</span>
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div
          className="flex items-center gap-3 pb-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <span
            className="flex h-9 w-9 shrink-0 items-center justify-center"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--warm-wood-soft)',
              color: 'var(--warm-wood)',
            }}
          >
            <Inbox className="h-5 w-5" strokeWidth={1.9} />
          </span>
          <div>
            <h2
              className="m-0 text-[18px] font-semibold leading-snug"
              style={{ color: 'var(--text-primary)' }}
            >
              独立临时微任务
            </h2>
            <p
              className="mt-0.5 mb-0 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--text-muted)' }}
            >
              不归属长期目标的随手微行动，同样会自动进入首页「今日焦点」队列并支持一键专注
            </p>
          </div>
        </div>
      )}

      {/* ---------------- 二、极速单行新增条（Enter 秒加 1 条微行动） ---------------- */}
      {canQuickAdd ? (
        <form
          onSubmit={(e) => void handleQuickCreateSubmit(e)}
          className="mt-4 flex flex-col gap-2.5 p-3"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <div className="flex items-center gap-2">
            <input
              ref={quickInputRef}
              type="text"
              maxLength={120}
              disabled={creatingTask}
              value={quickTitle}
              onChange={(e) => setQuickTitle(e.target.value)}
              placeholder="输入 1 条最小可执行微行动，按 Enter 秒速添加…"
              aria-label="快速添加微行动标题"
              className="min-w-0 flex-1 px-3 py-2 text-[length:var(--font-size-sm)] outline-none"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="submit"
              disabled={creatingTask || !quickTitle.trim()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-4 py-2 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
              }}
            >
              {creatingTask ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
              ) : (
                <Plus className="h-3.5 w-3.5" strokeWidth={2.4} />
              )}
              <span>添加</span>
            </button>
          </div>

          {/* 轻量可选参数行：估时 / 计划日 / 阶段标签 */}
          <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
            {/* 估时快捷组 */}
            <div
              className="inline-flex items-center gap-1 px-2 py-1"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <Clock className="h-3 w-3 shrink-0" strokeWidth={1.9} />
              <input
                type="number"
                min={5}
                max={240}
                step={5}
                value={quickEstMins}
                onChange={(e) => setQuickEstMins(Number(e.target.value) || 25)}
                aria-label="预估时长分钟"
                className="w-10 bg-transparent text-center font-[family-name:var(--font-mono)] font-medium outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
              <span>分</span>
              <span
                aria-hidden="true"
                className="mx-0.5 h-3 w-px"
                style={{ backgroundColor: 'var(--border-subtle)' }}
              />
              {EST_MINS_QUICK_OPTIONS.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  onClick={() => setQuickEstMins(mins)}
                  className="cursor-pointer rounded px-1 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] transition-colors"
                  style={{
                    backgroundColor:
                      quickEstMins === mins ? 'var(--accent-soft)' : 'transparent',
                    color:
                      quickEstMins === mins ? 'var(--accent)' : 'var(--text-muted)',
                  }}
                >
                  {mins}
                </button>
              ))}
            </div>

            {/* 计划日期 */}
            <div
              className="inline-flex items-center gap-1 px-2 py-1"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <Calendar className="h-3 w-3 shrink-0" strokeWidth={1.9} />
              <input
                type="date"
                value={quickPlannedDate}
                onChange={(e) => setQuickPlannedDate(e.target.value)}
                aria-label="可选计划日期"
                className="bg-transparent text-[11.5px] outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
              {quickPlannedDate ? (
                <button
                  type="button"
                  onClick={() => setQuickPlannedDate('')}
                  title="清空计划日"
                  className="cursor-pointer hover:opacity-75"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <X className="h-3 w-3" strokeWidth={2} />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setQuickPlannedDate(todayStr)}
                  className="shrink-0 cursor-pointer whitespace-nowrap rounded px-1 font-medium transition-colors hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--accent)' }}
                >
                  今天
                </button>
              )}
            </div>

            {/* 轻量阶段分组标签（可选） */}
            {mode === 'goal' && (
              <div
                className="inline-flex items-center gap-1 px-2 py-1"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Tag className="h-3 w-3 shrink-0" strokeWidth={1.9} />
                <input
                  type="text"
                  maxLength={40}
                  value={quickStageLabel}
                  onChange={(e) => setQuickStageLabel(e.target.value)}
                  placeholder="阶段分组（可选）"
                  aria-label="可选阶段分组标签"
                  className="w-[118px] bg-transparent text-[11.5px] outline-none"
                  style={{ color: 'var(--text-primary)' }}
                />
              </div>
            )}

            {/* 点击已有阶段标签快速填入 */}
            {mode === 'goal' &&
              existingStageLabels.length > 0 &&
              existingStageLabels.slice(0, 3).map((label) => (
                <button
                  key={label}
                  type="button"
                  onClick={() =>
                    setQuickStageLabel((prev) => (prev === label ? '' : label))
                  }
                  className="max-w-[130px] cursor-pointer truncate rounded-full px-2 py-0.5 text-[10.5px] transition-colors"
                  style={{
                    backgroundColor:
                      quickStageLabel === label
                        ? 'var(--accent-soft)'
                        : 'var(--bg-surface)',
                    border: `1px solid ${quickStageLabel === label ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    color:
                      quickStageLabel === label
                        ? 'var(--accent)'
                        : 'var(--text-muted)',
                  }}
                >
                  {label}
                </button>
              ))}
          </div>
        </form>
      ) : (
        <div
          className="mt-4 px-3.5 py-2.5 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface-subtle)',
            color: 'var(--text-muted)',
          }}
        >
          当前目标已归档收纳；如需继续添加或调整行动项，可点击上方「恢复进行中」。
        </div>
      )}

      {/* ---------------- 三、轻状态过滤栏 ---------------- */}
      <div className="mt-4 mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {(
            [
              { id: 'all', label: `全部 (${tasks.length})` },
              { id: 'todo', label: `待办 (${todoCount})` },
              { id: 'done', label: `已完成 (${doneCount})` },
            ] as Array<{ id: TaskStatusFilter; label: string }>
          ).map((item) => {
            const active = taskFilter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTaskFilter(item.id)}
                className="shrink-0 cursor-pointer whitespace-nowrap rounded-full px-3 py-1 text-[length:var(--font-size-xs)] font-medium transition-colors"
                style={{
                  backgroundColor: active
                    ? 'var(--accent-soft)'
                    : 'var(--bg-surface-subtle)',
                  border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                  color: active ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        <span
          className="text-[11.5px]"
          style={{ color: 'var(--text-muted)' }}
        >
          点击「专注」将带着行动标题一键开启计时
        </span>
      </div>

      {/* ---------------- 四、两层上限轻分组行动清单 ---------------- */}
      {loading && tasks.length === 0 ? (
        <div className="flex flex-col gap-2 py-2">
          {Array.from({ length: 4 }, (_, idx) => (
            <div
              key={idx}
              className="h-14 animate-pulse"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
              }}
            />
          ))}
        </div>
      ) : filteredTasks.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-2.5 px-6 py-12 text-center"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px dashed var(--border-default)',
          }}
        >
          <ListChecks
            className="h-7 w-7"
            style={{ color: 'var(--text-muted)' }}
            strokeWidth={1.65}
          />
          <p
            className="m-0 text-[length:var(--font-size-sm)] font-medium"
            style={{ color: 'var(--text-primary)' }}
          >
            {tasks.length === 0
              ? '还没有行动项，从小步开始最轻松'
              : taskFilter === 'todo'
                ? '待办行动已全部清空，干得漂亮'
                : '暂未勾选已完成的行动项'}
          </p>
          <p
            className="m-0 max-w-[360px] text-[length:var(--font-size-xs)] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {tasks.length === 0 && mode === 'goal' && goal?.status === 'active'
              ? '可以在上方直接敲一句微行动回车添加，或点击「AI 帮我拆计划」30 秒生成可勾删清单。'
              : '随时在上方单行输入框按 Enter 添加下一条 15~45 分钟的小步行动。'}
          </p>
          {tasks.length === 0 && mode === 'goal' && goal?.status === 'active' && (
            <button
              type="button"
              onClick={() => onOpenAiBreakdown(goal)}
              className="mt-1 inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
              <span>试试 AI 30 秒拆计划</span>
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {stageGroups.map((group) => (
            <div key={group.stageLabel} className="flex flex-col gap-2">
              {!onlyDefaultGroup && (
                <div className="flex items-center justify-between gap-2 px-1">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{
                        backgroundColor:
                          mode === 'goal' && goal?.color
                            ? goal.color
                            : 'var(--accent)',
                      }}
                    />
                    <span
                      className="text-[length:var(--font-size-xs)] font-semibold"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {group.stageLabel}
                    </span>
                  </div>
                  <span
                    className="font-[family-name:var(--font-mono)] text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    {group.doneCount}/{group.totalCount}
                  </span>
                </div>
              )}

              <div className="flex flex-col gap-1.5">
                {group.tasks.map((task) => {
                  const isDone = task.status === 'done';
                  const isToggling = togglingTaskIds.has(task.id);
                  const isEditing = editingTaskId === task.id;
                  const isConfirmingDelete = confirmDeleteTaskId === task.id;
                  const shortDate = formatShortPlanDate(task.planned_date, todayStr);

                  if (isEditing) {
                    return (
                      <div
                        key={task.id}
                        className="flex flex-col gap-2.5 p-3"
                        style={{
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--bg-surface-subtle)',
                          border: '1px solid var(--accent-border)',
                        }}
                      >
                        <input
                          type="text"
                          maxLength={120}
                          autoFocus
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void commitEditTask(task);
                            } else if (e.key === 'Escape') {
                              setEditingTaskId(null);
                            }
                          }}
                          aria-label="编辑行动项标题"
                          className="w-full px-3 py-1.5 text-[length:var(--font-size-sm)] font-medium outline-none"
                          style={{
                            borderRadius: 'var(--radius-sm)',
                            backgroundColor: 'var(--bg-surface)',
                            border: '1px solid var(--border-default)',
                            color: 'var(--text-primary)',
                          }}
                        />

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                            <label
                              className="inline-flex items-center gap-1 px-2 py-1"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border-subtle)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              <Clock className="h-3 w-3" strokeWidth={1.9} />
                              <input
                                type="number"
                                min={5}
                                max={240}
                                step={5}
                                value={editEstMins}
                                onChange={(e) =>
                                  setEditEstMins(Number(e.target.value) || 25)
                                }
                                className="w-10 bg-transparent text-center font-[family-name:var(--font-mono)] outline-none"
                                style={{ color: 'var(--text-primary)' }}
                              />
                              <span>分</span>
                            </label>

                            <div
                              className="inline-flex items-center gap-1 px-2 py-1"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border-subtle)',
                              }}
                            >
                              <input
                                type="date"
                                value={editPlannedDate}
                                onChange={(e) => setEditPlannedDate(e.target.value)}
                                className="bg-transparent text-[11.5px] outline-none"
                                style={{ color: 'var(--text-primary)' }}
                              />
                              {editPlannedDate && (
                                <button
                                  type="button"
                                  onClick={() => setEditPlannedDate('')}
                                  title="清空计划日期"
                                  className="cursor-pointer"
                                  style={{ color: 'var(--text-muted)' }}
                                >
                                  <X className="h-3 w-3" strokeWidth={2} />
                                </button>
                              )}
                            </div>

                            {mode === 'goal' && (
                              <input
                                type="text"
                                maxLength={40}
                                value={editStageLabel}
                                onChange={(e) => setEditStageLabel(e.target.value)}
                                placeholder="阶段标签"
                                className="w-[120px] px-2 py-1 text-[11.5px] outline-none"
                                style={{
                                  borderRadius: 'var(--radius-xs)',
                                  backgroundColor: 'var(--bg-surface)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-primary)',
                                }}
                              />
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={savingTaskEdit}
                              onClick={() => setEditingTaskId(null)}
                              className="shrink-0 cursor-pointer whitespace-nowrap px-2.5 py-1 text-[length:var(--font-size-xs)]"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={savingTaskEdit || !editTitle.trim()}
                              onClick={() => void commitEditTask(task)}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-3 py-1 text-[length:var(--font-size-xs)] font-semibold disabled:opacity-50"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--accent)',
                                color: 'var(--text-on-accent)',
                              }}
                            >
                              {savingTaskEdit && (
                                <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2.2} />
                              )}
                              <span>保存</span>
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  }

                  return (
                    <div
                      key={task.id}
                      className="group flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-[var(--bg-hover)]"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: isDone
                          ? 'color-mix(in srgb, var(--bg-surface-subtle) 65%, transparent)'
                          : 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                      }}
                    >
                      {/* 左侧完成勾选按钮 */}
                      <button
                        type="button"
                        disabled={isToggling}
                        onClick={() => void handleToggle(task)}
                        aria-label={isDone ? '撤销完成标记' : '勾选完成该行动'}
                        aria-pressed={isDone}
                        className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full transition-all disabled:opacity-55"
                        style={{
                          backgroundColor: isDone ? 'var(--status-on)' : 'transparent',
                          border: `1.5px solid ${isDone ? 'var(--status-on)' : 'var(--border-strong)'}`,
                          color: 'var(--text-on-accent)',
                        }}
                      >
                        {isToggling ? (
                          <Loader2
                            className="h-3 w-3 animate-spin"
                            style={{
                              color: isDone ? 'var(--text-on-accent)' : 'var(--accent)',
                            }}
                            strokeWidth={2.2}
                          />
                        ) : (
                          isDone && <Check className="h-3 w-3" strokeWidth={3} />
                        )}
                      </button>

                      {/* 中部标题与温和元数据 */}
                      <div className="min-w-0 flex-1">
                        <div
                          className="truncate text-[length:var(--font-size-sm)] font-medium leading-snug"
                          style={{
                            color: isDone
                              ? 'var(--text-muted)'
                              : 'var(--text-primary)',
                            textDecoration: isDone ? 'line-through' : 'none',
                          }}
                          title={task.title}
                        >
                          {task.title}
                        </div>

                        <div
                          className="mt-1 flex flex-wrap items-center gap-2 text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span className="inline-flex items-center gap-1 font-[family-name:var(--font-mono)]">
                            <Clock className="h-3 w-3" strokeWidth={1.85} />
                            <span>{task.est_mins} 分钟</span>
                          </span>

                          {shortDate && (
                            <span className="inline-flex items-center gap-1">
                              <Calendar className="h-3 w-3" strokeWidth={1.85} />
                              <span>{shortDate}</span>
                            </span>
                          )}

                          {/* 温和顺延中性徽标：严禁红字与焦虑文案 */}
                          {task.rolled_over && !isDone && (
                            <span
                              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                              style={{
                                backgroundColor: 'var(--bg-surface-subtle)',
                                border: '1px solid var(--border-default)',
                                color: 'var(--text-secondary)',
                              }}
                              title="原计划日在今天之前，已自动柔和顺延至当前待办"
                            >
                              <History className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                              <span>温和顺延</span>
                            </span>
                          )}
                        </div>
                      </div>

                      {/* 右侧快捷操作区 */}
                      <div className="flex shrink-0 items-center gap-1">
                        {isConfirmingDelete ? (
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              disabled={deletingTaskId === task.id}
                              onClick={() => setConfirmDeleteTaskId(null)}
                              className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-1 text-[11px]"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              disabled={deletingTaskId === task.id}
                              onClick={() => void handleConfirmDeleteTask(task.id)}
                              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1 text-[11px] font-semibold"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--status-bad-soft)',
                                border: '1px solid var(--status-bad-border)',
                                color: 'var(--status-bad)',
                              }}
                            >
                              {deletingTaskId === task.id && (
                                <Loader2 className="h-3 w-3 animate-spin" strokeWidth={2.2} />
                              )}
                              <span>删除</span>
                            </button>
                          </div>
                        ) : (
                          <>
                            {!isDone && onStartFocus && (
                              <button
                                type="button"
                                onClick={() =>
                                  onStartFocus({
                                    taskId: task.id,
                                    presetMins: task.est_mins,
                                    taskTitle: task.title,
                                    goalTitle:
                                      mode === 'goal' && goal
                                        ? goal.title
                                        : task.goal_title,
                                    autoStart: true,
                                  })
                                }
                                title={`带着「${task.title}」开启 ${task.est_mins} 分钟专注`}
                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2.5 py-1.5 text-[11.5px] font-medium transition-all hover:brightness-105 active:scale-[0.98]"
                                style={{
                                  borderRadius: 'var(--radius-sm)',
                                  backgroundColor: 'var(--accent-soft)',
                                  border: '1px solid var(--accent-border)',
                                  color: 'var(--accent)',
                                }}
                              >
                                <Play className="h-3 w-3 fill-current" strokeWidth={2} />
                                <span>专注</span>
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => beginEditTask(task)}
                              title="编辑行动项"
                              aria-label="编辑行动项"
                              className="flex h-7 w-7 cursor-pointer items-center justify-center opacity-70 transition-all hover:bg-[var(--bg-surface-subtle)] hover:opacity-100"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              <Pencil className="h-3.5 w-3.5" strokeWidth={1.85} />
                            </button>

                            <button
                              type="button"
                              onClick={() => setConfirmDeleteTaskId(task.id)}
                              title="删除行动项"
                              aria-label="删除行动项"
                              className="flex h-7 w-7 cursor-pointer items-center justify-center opacity-70 transition-all hover:bg-[var(--bg-surface-subtle)] hover:opacity-100"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                color: 'var(--text-muted)',
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" strokeWidth={1.85} />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
