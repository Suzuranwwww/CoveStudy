/**
 * 沉浸专注工作台 —— 状态 4：温润收工回执态（FocusSummaryView）。
 *
 * 职责：
 * 1. 权威展示后端依据实际起止时间反算的 `actual_mins`（严守红线 T-06）、计划达成徽标，
 *    并优先读取 `result.task_title || taskContext?.taskTitle` 与 `result.goal_title || taskContext?.goalTitle`
 *    呈现本次攻克的任务与目标上下文徽标；
 * 2. 展示刷新后的今日累计专注进度条、连续专注天数与累计完成段数；
 * 3. 若本次专注绑定了具体任务（`result.task_id != null`），提供极低摩擦的一键「顺手标记任务已完成」动作（支持撤销）
 *    并即时同步 `refreshHomeSummary()` 与外部月历刷新信号；
 * 4. 内嵌真实可交互的 `FeynmanCheckPanel`（10 秒极简离线小结 + AI 费曼精准拷打 + 核心认知卡诞生），
 *    同时在焦点位于输入框/文本域时绝不因按 Enter 误返大厅，并在 AI 请求期间屏蔽 Esc 防误关丢回答。
 */

import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Award,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Clock,
  Flame,
  Loader2,
  RotateCcw,
  Sparkles,
  Target,
  Undo2,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { extractHHMM } from '@/components/focus/focusUtils';
import type { FocusTaskContext } from '@/components/focus/FocusWorkbench';
import { FeynmanCheckPanel } from '@/components/reflection/FeynmanCheckPanel';
import type { FocusSessionOut, HomeSummaryOut } from '@/types/api';

export interface FocusSummaryViewProps {
  /** 后端 `POST /api/focus/{id}/end` 返回的权威结算记录 */
  result: FocusSessionOut;
  /** 本次专注携带的任务/目标上下文（后端 `/end` 不做多表 join 时的优先兜底展示源） */
  taskContext?: FocusTaskContext | null;
  /** 刚刚刷新后的最新首页汇总（含今日进度与连续天数） */
  homeSummary: HomeSummaryOut | null;
  /** 返回首页学习大厅 */
  onReturnLobby: () => void;
  /** 快捷再开启一段新专注（切换回准备态） */
  onStartAnother: () => void;
  /** 小结落盘、费曼评估完成或任务快捷勾完后的外部刷新回调 */
  onDataChanged?: () => void;
}

/** 判断事件目标是否处于可编辑输入控件内，防止打字按 Enter 误触发返回大厅。 */
function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLInputElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  ) {
    return true;
  }
  return Boolean(target.closest('textarea, input, select, [contenteditable="true"]'));
}

export function FocusSummaryView({
  result,
  taskContext = null,
  homeSummary,
  onReturnLobby,
  onStartAnother,
  onDataChanged,
}: FocusSummaryViewProps) {
  const { settingsOpen, refreshHomeSummary, showToast } = useApp();

  // 收工 10 秒小结与 AI 费曼面板：默认轻量展开，可随时收起
  const [reflectionExpanded, setReflectionExpanded] = useState<boolean>(true);
  // AI 费曼请求进行中标记：为 true 时严格屏蔽 Esc 防误关丢失作答
  const [aiBusy, setAiBusy] = useState<boolean>(false);

  // 关联任务快捷标记完成状态（按 session id 自动重置）
  const [taskDone, setTaskDone] = useState<boolean>(false);
  const [togglingTask, setTogglingTask] = useState<boolean>(false);

  useEffect(() => {
    const matchedTask =
      result.task_id != null
        ? homeSummary?.today_tasks?.find((item) => item.id === result.task_id)
        : undefined;
    setTaskDone(matchedTask?.status === 'done');
    setTogglingTask(false);
    setReflectionExpanded(true);
    setAiBusy(false);
    // 仅在切换到新的结算会话时重置局部交互状态
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result.id]);

  // 键盘防误触监听：
  // 1. 设置弹窗打开期间不拦截快捷键；
  // 2. AI 费曼请求进行中屏蔽 Esc，防止误按关闭丢失作答；
  // 3. 焦点位于 textarea / input / button 等控件内按 Enter 绝不返回大厅。
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || settingsOpen) return;

      if (event.key === 'Escape') {
        if (aiBusy) {
          event.preventDefault();
          return;
        }
        event.preventDefault();
        onReturnLobby();
        return;
      }

      if (event.key === 'Enter') {
        if (aiBusy) return;
        const target = event.target as HTMLElement | null;
        if (
          target instanceof HTMLButtonElement ||
          target?.closest('button') ||
          isEditableEventTarget(target)
        ) {
          return;
        }
        event.preventDefault();
        onReturnLobby();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [aiBusy, onReturnLobby, settingsOpen]);

  const handleToggleBoundTaskDone = useCallback(async () => {
    if (result.task_id == null || togglingTask) return;
    const nextStatus = taskDone ? 'todo' : 'done';
    setTogglingTask(true);
    try {
      await api.updateTask(result.task_id, { status: nextStatus });
      setTaskDone(nextStatus === 'done');
      await refreshHomeSummary();
      onDataChanged?.();
      showToast(
        nextStatus === 'done' ? '已顺手将该任务标记为已完成' : '已撤销完成状态，恢复为待办',
        nextStatus === 'done' ? 'success' : 'info',
      );
    } catch (error) {
      showToast(
        getFriendlyErrorMessage(error, '更新任务状态失败，请稍后在目标页重试'),
        'error',
      );
    } finally {
      setTogglingTask(false);
    }
  }, [onDataChanged, refreshHomeSummary, result.task_id, showToast, taskDone, togglingTask]);

  const startHHMM = extractHHMM(result.started_at);
  const endHHMM = extractHHMM(result.ended_at);
  const isCompleted = result.completed;
  const isFlowBonus = isCompleted && result.actual_mins > result.planned_mins;

  // 优先展示后端字段，若 `/end` 返回空串则无缝回落至保留的 taskContext
  const resolvedTaskTitle =
    result.task_title?.trim() || taskContext?.taskTitle?.trim() || '';
  const resolvedGoalTitle =
    result.goal_title?.trim() || taskContext?.goalTitle?.trim() || '';

  const todayMins = homeSummary?.today_focus_mins ?? result.actual_mins;
  const dailyGoalMins = homeSummary?.daily_goal_mins ?? 90;
  const streakDays = homeSummary?.streak_days ?? 0;
  const completedSessions = homeSummary?.completed_sessions ?? (isCompleted ? 1 : 0);
  const todayPercent = Math.min(
    100,
    dailyGoalMins > 0 ? Math.round((todayMins / dailyGoalMins) * 100) : 0,
  );
  const dailyGoalReached = todayMins >= dailyGoalMins;

  const headline = isFlowBonus
    ? '超额完成，一段酣畅的心流专注'
    : isCompleted
      ? '计划达成，稳稳收下一段好时光'
      : '已妥善记录这段专注积累';

  return (
    <div className="focus-card-enter mx-auto my-auto flex w-full max-w-[620px] flex-col py-2">
      <div
        className="flex flex-col p-6 sm:p-8"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: 'var(--shadow-lg), var(--surface-highlight)',
        }}
      >
        {/* 头部达标徽记、攻克任务上下文与回执标题 */}
        <div className="flex flex-col items-center text-center">
          <span
            className="mb-3 flex h-12 w-12 items-center justify-center rounded-full"
            style={{
              backgroundColor: isCompleted
                ? 'var(--status-on-soft)'
                : 'var(--status-idle-soft)',
              border: isCompleted
                ? '1px solid var(--status-on-border)'
                : '1px solid var(--status-idle-border)',
              color: isCompleted ? 'var(--status-on)' : 'var(--status-idle)',
            }}
          >
            {isCompleted ? (
              <Award className="h-6 w-6" strokeWidth={1.9} />
            ) : (
              <CheckCircle2 className="h-6 w-6" strokeWidth={1.9} />
            )}
          </span>

          <span
            className="mb-2 inline-flex items-center gap-1.5 rounded-full px-3 py-0.5 text-[length:var(--font-size-xs)] font-medium"
            style={{
              backgroundColor: isCompleted
                ? 'var(--status-on-soft)'
                : 'var(--status-idle-soft)',
              border: isCompleted
                ? '1px solid var(--status-on-border)'
                : '1px solid var(--status-idle-border)',
              color: isCompleted ? 'var(--status-on)' : 'var(--status-idle)',
            }}
          >
            <span>{isCompleted ? '计划达成' : '已记录专注'}</span>
            {isFlowBonus && (
              <>
                <span>·</span>
                <span>心流延展 +{result.actual_mins - result.planned_mins} 分钟</span>
              </>
            )}
          </span>

          <h2
            className="m-0 font-semibold tracking-tight"
            style={{
              fontSize: 'var(--font-size-title)',
              color: 'var(--text-primary)',
            }}
          >
            {headline}
          </h2>

          {/* 本次攻克的任务 / 目标徽标 */}
          {(resolvedTaskTitle || resolvedGoalTitle) && (
            <div
              className="mt-2.5 inline-flex max-w-full items-center gap-1.5 rounded-full px-3.5 py-1 text-[length:var(--font-size-xs)] font-medium"
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--text-primary)',
              }}
              title={
                resolvedGoalTitle && resolvedTaskTitle
                  ? `${resolvedGoalTitle} · ${resolvedTaskTitle}`
                  : resolvedTaskTitle || resolvedGoalTitle
              }
            >
              <Target
                className="h-3.5 w-3.5 shrink-0"
                strokeWidth={2}
                style={{ color: 'var(--accent)' }}
              />
              {resolvedGoalTitle && (
                <span
                  className="max-w-[160px] shrink-0 truncate"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {resolvedGoalTitle}
                </span>
              )}
              {resolvedGoalTitle && resolvedTaskTitle && (
                <span style={{ color: 'var(--accent-border)' }}>·</span>
              )}
              {resolvedTaskTitle && (
                <span className="min-w-0 max-w-[300px] truncate font-semibold">
                  {resolvedTaskTitle}
                </span>
              )}
            </div>
          )}

          <p
            className="focus-tabular-nums mt-2 mb-0 inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <Clock className="h-3.5 w-3.5" strokeWidth={1.9} />
            <span>
              {startHHMM} – {endHHMM} · 原计划 {result.planned_mins} 分钟
            </span>
          </p>
        </div>

        {/* 核心数据区：后端权威反算的实际专注分钟 */}
        <div
          className="mt-5 flex flex-col items-center justify-center px-5 py-4 text-center"
          style={{
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <span
            className="text-[length:var(--font-size-xs)] font-medium"
            style={{ color: 'var(--text-secondary)' }}
          >
            本次实际专注时长
          </span>

          <div className="mt-1 flex items-baseline gap-1.5">
            <span
              className="focus-tabular-nums text-[44px] font-semibold leading-none tracking-tight"
              style={{ color: isCompleted ? 'var(--status-on)' : 'var(--accent)' }}
            >
              {result.actual_mins}
            </span>
            <span
              className="text-[15px] font-medium"
              style={{ color: 'var(--text-secondary)' }}
            >
              分钟
            </span>
          </div>

          <span
            className="mt-1.5 text-[11px]"
            style={{ color: 'var(--text-muted)' }}
          >
            已由本地服务依据实际起止时间权威结算并同步至学习日历
          </span>
        </div>

        {/* 联动刷新后的今日累计进度与连续专注天数 */}
        <div className="mt-3.5 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {/* 今日累计进度卡 */}
          <div
            className="flex flex-col justify-between p-3.5"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className="text-[length:var(--font-size-xs)] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                今日累计进度
              </span>
              <span
                className="focus-tabular-nums text-[length:var(--font-size-xs)] font-semibold"
                style={{
                  color: dailyGoalReached ? 'var(--status-on)' : 'var(--accent)',
                }}
              >
                {todayPercent}%
              </span>
            </div>

            <div
              className="focus-tabular-nums mt-1.5 text-[15px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {todayMins}{' '}
              <span
                className="text-[length:var(--font-size-xs)] font-normal"
                style={{ color: 'var(--text-muted)' }}
              >
                / {dailyGoalMins} 分钟
              </span>
            </div>

            <div
              className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--border-subtle)' }}
            >
              <div
                className="h-full rounded-full"
                style={{
                  width: `${todayPercent}%`,
                  backgroundColor: dailyGoalReached ? 'var(--status-on)' : 'var(--accent)',
                  transition: 'width var(--duration-slow) var(--ease-out)',
                }}
              />
            </div>
          </div>

          {/* 连续专注与累计完成卡 */}
          <div
            className="flex flex-col justify-between p-3.5"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span
                className="text-[length:var(--font-size-xs)] font-medium"
                style={{ color: 'var(--text-secondary)' }}
              >
                连续专注天数
              </span>
              <Flame
                className="h-4 w-4"
                strokeWidth={2}
                style={{ color: streakDays > 0 ? 'var(--warm-wood)' : 'var(--text-muted)' }}
              />
            </div>

            <div
              className="focus-tabular-nums mt-1.5 text-[15px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              {streakDays}{' '}
              <span
                className="text-[length:var(--font-size-xs)] font-normal"
                style={{ color: 'var(--text-muted)' }}
              >
                天
              </span>
            </div>

            <div
              className="focus-tabular-nums mt-2 text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              累计已完成 {completedSessions} 段专注
            </div>
          </div>
        </div>

        {/* 若本次专注绑定了微任务，提供顺手快捷勾选动作 */}
        {result.task_id != null && (
          <div
            className="mt-3.5 flex items-center justify-between gap-3 px-3.5 py-2.5 transition-colors"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: taskDone
                ? 'var(--status-on-soft)'
                : 'var(--bg-surface-subtle)',
              border: taskDone
                ? '1px solid var(--status-on-border)'
                : '1px solid var(--border-default)',
            }}
          >
            <button
              type="button"
              disabled={togglingTask}
              onClick={() => void handleToggleBoundTaskDone()}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span
                className="flex h-5 w-5 shrink-0 items-center justify-center"
                style={{ color: taskDone ? 'var(--status-on)' : 'var(--accent)' }}
              >
                {togglingTask ? (
                  <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2} />
                ) : taskDone ? (
                  <CheckCircle2 className="h-4.5 w-4.5" strokeWidth={2.2} />
                ) : (
                  <Circle className="h-4.5 w-4.5" strokeWidth={2} />
                )}
              </span>

              <span
                className="min-w-0 truncate text-[length:var(--font-size-xs)] font-medium"
                style={{ color: 'var(--text-primary)' }}
                title={
                  resolvedTaskTitle
                    ? `顺手将任务「${resolvedTaskTitle}」标记为已完成`
                    : '顺手将本次关联任务标记为已完成'
                }
              >
                {taskDone
                  ? resolvedTaskTitle
                    ? `已将任务「${resolvedTaskTitle}」标记为已完成`
                    : '已将本次关联任务标记为已完成'
                  : resolvedTaskTitle
                    ? `顺手将任务「${resolvedTaskTitle}」标记为已完成`
                    : '顺手将本次关联任务标记为已完成'}
              </span>
            </button>

            <button
              type="button"
              disabled={togglingTask}
              onClick={() => void handleToggleBoundTaskDone()}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 px-2.5 py-1 text-[11px] font-semibold transition-all hover:brightness-105 disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: taskDone ? 'var(--bg-surface)' : 'var(--accent)',
                border: taskDone ? '1px solid var(--status-on-border)' : 'none',
                color: taskDone ? 'var(--status-on)' : 'var(--text-on-accent)',
              }}
            >
              {taskDone ? (
                <>
                  <Undo2 className="h-3 w-3" strokeWidth={2} />
                  <span>撤销</span>
                </>
              ) : (
                <span>标记完成</span>
              )}
            </button>
          </div>
        )}

        {/* 收工 10 秒小结与 AI 费曼验收（真实可交互，默认轻量展开且折叠时保留草稿状态） */}
        <section aria-label="收工 10 秒小结与 AI 费曼验收" className="mt-4 flex flex-col">
          {!reflectionExpanded && (
            <button
              type="button"
              onClick={() => setReflectionExpanded(true)}
              className="flex w-full cursor-pointer items-center justify-between gap-2 px-4 py-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-default)',
              }}
            >
              <span className="flex items-center gap-2">
                <Sparkles
                  className="h-4 w-4 shrink-0"
                  strokeWidth={2}
                  style={{ color: 'var(--warm-wood)' }}
                />
                <span
                  className="text-[length:var(--font-size-xs)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  展开收工 10 秒小结与 AI 费曼验收
                </span>
              </span>
              <ChevronDown
                className="h-4 w-4 shrink-0"
                strokeWidth={2}
                style={{ color: 'var(--text-muted)' }}
              />
            </button>
          )}

          <div className={reflectionExpanded ? 'flex flex-col' : 'hidden'}>
            <div className="mb-1.5 flex items-center justify-between px-0.5">
              <span
                className="text-[11px] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                趁热沉淀一条大白话心得，或让 AI 抽查 1~2 题巩固记忆
              </span>
              <button
                type="button"
                disabled={aiBusy}
                onClick={() => setReflectionExpanded(false)}
                title={aiBusy ? 'AI 验收进行中，完成后可收起' : '暂时收起小结区'}
                className="inline-flex cursor-pointer items-center gap-0.5 text-[11px] transition-colors hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                style={{ color: 'var(--text-muted)' }}
              >
                <span>收起</span>
                <ChevronUp className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </div>

            <FeynmanCheckPanel
              key={result.id}
              variant="summary"
              sessionId={result.id}
              taskId={result.task_id}
              taskTitle={resolvedTaskTitle || undefined}
              goalTitle={resolvedGoalTitle || undefined}
              onBusyChange={setAiBusy}
              onDataChanged={onDataChanged}
            />
          </div>
        </section>

        {/* 底部操作按钮 */}
        <div className="mt-5 flex flex-col gap-2.5 sm:flex-row">
          <button
            type="button"
            onClick={onReturnLobby}
            className="flex flex-1 cursor-pointer items-center justify-center gap-2 px-4 py-3 text-[length:var(--font-size-base)] font-semibold transition-all duration-150 hover:brightness-105"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={2.1} />
            <span>返回学习大厅</span>
          </button>

          <button
            type="button"
            onClick={onStartAnother}
            className="flex cursor-pointer items-center justify-center gap-2 px-5 py-3 text-[length:var(--font-size-base)] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          >
            <RotateCcw className="h-4 w-4" strokeWidth={2} />
            <span>再来一段</span>
          </button>
        </div>

        <div
          className="mt-3 text-center text-[11px]"
          style={{ color: 'var(--text-muted)' }}
        >
          {aiBusy
            ? 'AI 费曼验收进行中，已暂时屏蔽 Esc 键以防误关丢失回答'
            : '非输入状态下按 Esc 或 Enter 可快速返回学习大厅'}
        </div>
      </div>
    </div>
  );
}
