/**
 * 首页右侧实时概览栏组件（HomeRightRail）。
 *
 * 职责：
 * 1. 卡片 1「今日专注」：展示今日已完成 / 每日目标分钟、进度条、连续天数与累计专注；
 * 2. 卡片 2「学习目标与里程碑」实时卡：呈现 `homeSummary.next_milestone`（目标色点、名称、
 *    当前阶段、温和倒计时徽标）与「管理全部目标 / 新建学习目标」入口；
 * 3. 卡片 3「今日焦点（最多 3 件事）」实时行动卡：渲染 `homeSummary.today_tasks`，支持直接勾选完成、
 *    迷你播放图标一键携带任务上下文直启专注，过往未完成项温和显示中性「顺延」标签（绝不标红字）。
 */

import { useState } from 'react';
import {
  Calendar,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  Flame,
  Flag,
  History,
  Layers,
  ListChecks,
  Loader2,
  Play,
  Plus,
  Sparkles,
  Target,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import { formatHoursHint } from '@/components/home/homeUtils';
import { formatGoalDaysLeft } from '@/components/goals/goalUtils';
import type { FocusLaunchInput, TaskOut } from '@/types/api';

export interface HomeRightRailProps {
  /** 全站专注入口（点击今日焦点右侧播放按钮时携带任务上下文直启） */
  onStartFocus?: (input?: FocusLaunchInput) => void;
  /** 勾选完成今日焦点任务后通知父级联动刷新日历 */
  onDataChanged?: () => void;
}

export function HomeRightRail({ onStartFocus, onDataChanged }: HomeRightRailProps) {
  const {
    homeSummary,
    bootstrapping,
    setActiveModuleId,
    refreshHomeSummary,
    showToast,
  } = useApp();
  const { fontScale } = useTheme();
  const isLargeFont = fontScale === 'large';

  // 记录正在提交勾选状态的任务 ID，避免重复触发
  const [completingIds, setCompletingIds] = useState<Set<number>>(new Set());

  const todayMins = homeSummary?.today_focus_mins ?? 0;
  const dailyGoal = homeSummary?.daily_goal_mins ?? 90;
  const streakDays = homeSummary?.streak_days ?? 0;
  const totalFocusMins = homeSummary?.total_focus_mins ?? 0;
  const completedSessions = homeSummary?.completed_sessions ?? 0;
  const nextMilestone = homeSummary?.next_milestone ?? null;
  const todayTasks = homeSummary?.today_tasks ?? [];

  const goalPercent = Math.min(100, Math.round((todayMins / Math.max(dailyGoal, 1)) * 100));
  const goalReached = todayMins >= dailyGoal && dailyGoal > 0;
  const remainingMins = Math.max(0, dailyGoal - todayMins);

  const milestoneDaysBadge = nextMilestone
    ? formatGoalDaysLeft(nextMilestone.days_left, nextMilestone.target_date)
    : null;

  /** 直接在首页右栏勾选完成 1 条今日焦点，并即时同步首页汇总与月历。 */
  const handleCompleteTodayTask = async (task: TaskOut) => {
    if (completingIds.has(task.id)) return;
    setCompletingIds((prev) => new Set(prev).add(task.id));
    try {
      await api.updateTask(task.id, { status: 'done' });
      showToast(`已完成「${task.title}」`, 'success');
      await refreshHomeSummary();
      onDataChanged?.();
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '标记完成失败，请稍后重试'), 'error');
    } finally {
      setCompletingIds((prev) => {
        const next = new Set(prev);
        next.delete(task.id);
        return next;
      });
    }
  };

  return (
    <aside
      aria-label="学习概览侧栏"
      className={`flex w-full shrink-0 flex-col ${
        isLargeFont ? 'lg:w-[332px] xl:w-[356px]' : 'lg:w-[310px] xl:w-[332px]'
      }`}
      style={{ gap: 'var(--space-gap)' }}
    >
      {/* 卡片 1：「今日专注」核心实时卡片 */}
      <section
        aria-label="今日专注实时进度"
        className="surface-card flex flex-col"
        style={{
          padding: 'var(--space-card)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="mb-3.5 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: goalReached ? 'var(--status-on-soft)' : 'var(--accent-soft)',
                color: goalReached ? 'var(--status-on)' : 'var(--accent)',
              }}
            >
              {goalReached ? (
                <CheckCircle2 className="h-4.5 w-4.5" strokeWidth={2} />
              ) : (
                <Target className="h-4.5 w-4.5" strokeWidth={1.9} />
              )}
            </span>
            <div className="min-w-0">
              <h3
                className="m-0 truncate text-[15px] font-semibold leading-tight"
                style={{ color: 'var(--text-primary)' }}
              >
                今日专注
              </h3>
              <span
                className="block truncate text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                每日目标 {dailyGoal} 分钟
              </span>
            </div>
          </div>

          <span
            className="shrink-0 whitespace-nowrap rounded-full px-2.5 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-semibold"
            style={{
              backgroundColor: goalReached ? 'var(--status-on-soft)' : 'var(--accent-soft)',
              border: `1px solid ${goalReached ? 'var(--status-on-border)' : 'var(--accent-border)'}`,
              color: goalReached ? 'var(--status-on)' : 'var(--accent)',
            }}
          >
            {goalReached ? '已达标' : `${goalPercent}%`}
          </span>
        </div>

        {/* 主读数与丝滑进度条 */}
        {bootstrapping && !homeSummary ? (
          <div className="flex flex-col gap-3" aria-busy="true">
            <div
              className="home-skeleton-pulse h-9 w-36 rounded"
              style={{ backgroundColor: 'var(--bg-surface-subtle)' }}
            />
            <div
              className="home-skeleton-pulse h-2 w-full rounded-full"
              style={{ backgroundColor: 'var(--bg-surface-subtle)' }}
            />
          </div>
        ) : (
          <>
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex items-baseline gap-1.5">
                <span
                  className="font-[family-name:var(--font-mono)] text-[28px] font-bold leading-none tracking-tight"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {todayMins}
                </span>
                <span
                  className="text-[length:var(--font-size-sm)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  / {dailyGoal} 分钟
                </span>
              </div>
            </div>

            <div
              className="mt-3 h-2 w-full overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--bg-surface-subtle)' }}
              role="progressbar"
              aria-valuenow={todayMins}
              aria-valuemin={0}
              aria-valuemax={dailyGoal}
              aria-label="今日专注目标完成进度"
            >
              <div
                className="h-full rounded-full transition-all duration-500"
                style={{
                  width: `${goalPercent}%`,
                  backgroundColor: goalReached ? 'var(--status-on)' : 'var(--accent)',
                }}
              />
            </div>

            <p
              className="mt-2 mb-0 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {goalReached
                ? '今日目标已圆满达成，保持从容节奏并注意劳逸结合。'
                : todayMins === 0
                  ? '尚未开启今日第一段专注，不妨先热身 15 分钟进入状态。'
                  : `距今日目标还差 ${remainingMins} 分钟，继续稳步推进。`}
            </p>
          </>
        )}

        {/* 连续专注 & 历史累计专注双格 */}
        <div
          className="mt-4 grid grid-cols-2 gap-2.5 pt-4"
          style={{ borderTop: '1px solid var(--border-subtle)' }}
        >
          <div
            className="flex flex-col justify-between p-3"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-1">
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                连续专注
              </span>
              <Flame
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--warm-wood)' }}
                strokeWidth={2}
              />
            </div>
            <div className="mt-2 flex items-baseline gap-1">
              <span
                className="font-[family-name:var(--font-mono)] text-lg font-semibold leading-none"
                style={{ color: 'var(--text-primary)' }}
              >
                {streakDays}
              </span>
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                天
              </span>
            </div>
            <span
              className="mt-1 text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              持续点亮学习节律
            </span>
          </div>

          <div
            className="flex flex-col justify-between p-3"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
            }}
          >
            <div className="flex items-center justify-between gap-1">
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                累计专注
              </span>
              <Layers
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={1.9}
              />
            </div>
            <div className="mt-2 flex items-baseline gap-1">
              <span
                className="font-[family-name:var(--font-mono)] text-lg font-semibold leading-none"
                style={{ color: 'var(--text-primary)' }}
              >
                {totalFocusMins}
              </span>
              <span
                className="text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                分钟
              </span>
            </div>
            <span
              className="mt-1 truncate text-[11px]"
              style={{ color: 'var(--text-muted)' }}
              title={`历史累计专注 ${formatHoursHint(totalFocusMins)}，共完成 ${completedSessions} 段`}
            >
              {totalFocusMins >= 60
                ? `${formatHoursHint(totalFocusMins)} · ${completedSessions} 段`
                : `已完成 ${completedSessions} 段`}
            </span>
          </div>
        </div>
      </section>

      {/* 卡片 2：「学习目标与里程碑」实时卡 */}
      <section
        aria-label="学习目标与里程碑"
        className="surface-card flex flex-col"
        style={{
          padding: 'var(--space-card)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--warm-wood-soft)',
                color: 'var(--warm-wood)',
              }}
            >
              <Flag className="h-4 w-4" strokeWidth={1.9} />
            </span>
            <h3
              className="m-0 truncate text-[14.5px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              学习目标与里程碑
            </h3>
          </div>

          <button
            type="button"
            onClick={() => setActiveModuleId('goals')}
            className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap text-[length:var(--font-size-xs)] font-medium transition-opacity hover:opacity-80"
            style={{ color: 'var(--accent)' }}
          >
            <span>管理全部目标</span>
            <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
          </button>
        </div>

        {nextMilestone ? (
          <button
            type="button"
            onClick={() => setActiveModuleId('goals')}
            className="group flex w-full cursor-pointer items-stretch gap-3 p-3 text-left transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <span
              aria-hidden="true"
              className="w-1 shrink-0 rounded-full"
              style={{ backgroundColor: nextMilestone.color || 'var(--accent)' }}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-1.5">
              <div className="flex items-start justify-between gap-2">
                <span
                  className="line-clamp-2 text-[length:var(--font-size-sm)] font-semibold leading-snug"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {nextMilestone.title}
                </span>
                {milestoneDaysBadge && (
                  <span
                    className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={
                      milestoneDaysBadge.tone === 'accent'
                        ? {
                            backgroundColor: 'var(--accent-soft)',
                            color: 'var(--accent)',
                          }
                        : milestoneDaysBadge.tone === 'warm'
                          ? {
                              backgroundColor: 'var(--warm-wood-soft)',
                              color: 'var(--warm-wood)',
                            }
                          : {
                              backgroundColor: 'var(--bg-surface)',
                              border: '1px solid var(--border-subtle)',
                              color: 'var(--text-secondary)',
                            }
                    }
                  >
                    {milestoneDaysBadge.text}
                  </span>
                )}
              </div>

              {nextMilestone.current_stage.trim() && (
                <span
                  className="truncate text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-secondary)' }}
                  title={nextMilestone.current_stage}
                >
                  {nextMilestone.current_stage}
                </span>
              )}

              <div
                className="flex items-center gap-1.5 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <Calendar className="h-3 w-3 shrink-0" strokeWidth={1.85} />
                <span>
                  {nextMilestone.target_date
                    ? `目标截止日 ${nextMilestone.target_date} · 已点亮月历`
                    : '长期持续推进 · 点击拆解下一步行动'}
                </span>
              </div>
            </div>
          </button>
        ) : (
          <div
            className="flex flex-col gap-3 p-3.5"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px dashed var(--border-default)',
            }}
          >
            <p
              className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              暂无进行中的学习目标。设定后可自动同步里程碑到左侧月历，并用 AI 30 秒拆成小步行动。
            </p>
            <button
              type="button"
              onClick={() => setActiveModuleId('goals')}
              className="inline-flex w-fit shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
              <span>新建学习目标</span>
            </button>
          </div>
        )}
      </section>

      {/* 卡片 3：「今日焦点（最多 3 件事）」实时行动卡 */}
      <section
        aria-label="今日焦点行动清单"
        className="surface-card flex flex-col"
        style={{
          padding: 'var(--space-card)',
          boxShadow: 'var(--shadow-sm)',
        }}
      >
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <ListChecks className="h-4 w-4" strokeWidth={1.9} />
            </span>
            <h3
              className="m-0 truncate text-[14.5px] font-semibold"
              style={{ color: 'var(--text-primary)' }}
            >
              今日焦点
            </h3>
          </div>
          <span
            className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] font-medium"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            最多 3 件事
          </span>
        </div>

        {todayTasks.length > 0 ? (
          <div className="flex flex-col gap-2">
            {todayTasks.map((task) => {
              const isCompleting = completingIds.has(task.id);
              return (
                <div
                  key={task.id}
                  className="group flex items-center gap-2.5 px-2.5 py-2 transition-colors hover:bg-[var(--bg-hover)]"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  {/* 左侧一键勾选完成 */}
                  <button
                    type="button"
                    disabled={isCompleting}
                    onClick={() => void handleCompleteTodayTask(task)}
                    aria-label={`完成「${task.title}」`}
                    title="勾选完成"
                    className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:border-[var(--accent)] disabled:opacity-55"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1.5px solid var(--border-strong)',
                    }}
                  >
                    {isCompleting ? (
                      <Loader2
                        className="h-3 w-3 animate-spin"
                        style={{ color: 'var(--accent)' }}
                        strokeWidth={2.2}
                      />
                    ) : (
                      <Check
                        className="h-3 w-3 opacity-0 transition-opacity group-hover:opacity-45"
                        style={{ color: 'var(--accent)' }}
                        strokeWidth={2.6}
                      />
                    )}
                  </button>

                  {/* 中部任务标题与轻量标签 */}
                  <div className="min-w-0 flex-1">
                    <div
                      className="truncate text-[length:var(--font-size-xs)] font-medium leading-snug"
                      style={{ color: 'var(--text-primary)' }}
                      title={task.title}
                    >
                      {task.title}
                    </div>
                    <div
                      className="mt-1 flex flex-wrap items-center gap-1.5 text-[10.5px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {task.goal_title && (
                        <span className="inline-flex max-w-[110px] items-center gap-1 truncate">
                          <span
                            aria-hidden="true"
                            className="h-1.5 w-1.5 shrink-0 rounded-full"
                            style={{
                              backgroundColor: task.goal_color || 'var(--accent)',
                            }}
                          />
                          <span className="truncate">{task.goal_title}</span>
                        </span>
                      )}

                      <span className="inline-flex items-center gap-0.5 font-[family-name:var(--font-mono)]">
                        <Clock className="h-2.5 w-2.5" strokeWidth={1.9} />
                        <span>{task.est_mins}m</span>
                      </span>

                      {/* 温和中性顺延标签（严禁刺眼红字） */}
                      {task.rolled_over && (
                        <span
                          className="inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                          style={{
                            backgroundColor: 'var(--bg-surface)',
                            border: '1px solid var(--border-default)',
                            color: 'var(--text-secondary)',
                          }}
                          title="过往计划日未完成，已温和顺延至今日焦点"
                        >
                          <History className="h-2.5 w-2.5" strokeWidth={2} />
                          <span>顺延</span>
                        </span>
                      )}
                    </div>
                  </div>

                  {/* 右侧迷你一键专注按钮 */}
                  {onStartFocus && (
                    <button
                      type="button"
                      onClick={() =>
                        onStartFocus({
                          taskId: task.id,
                          presetMins: task.est_mins,
                          taskTitle: task.title,
                          goalTitle: task.goal_title,
                          autoStart: true,
                        })
                      }
                      aria-label={`针对「${task.title}」开启专注`}
                      title={`一键开启 ${task.est_mins} 分钟专注`}
                      className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-all hover:brightness-105 active:scale-95"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      <Play className="ml-[1px] h-3 w-3 fill-current" strokeWidth={2} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <div
            className="px-3.5 py-4 text-center"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px dashed var(--border-default)',
            }}
          >
            <p
              className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              今日焦点暂时清空，可以轻松开启一段自由专注，或挑选下一步微行动。
            </p>
          </div>
        )}

        {/* 底部快捷入口：直达目标页添加或 AI 拆解 */}
        <button
          type="button"
          onClick={() => setActiveModuleId('goals')}
          className="mt-3 flex w-full cursor-pointer items-center justify-between gap-2 whitespace-nowrap px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--border-subtle)',
            color: 'var(--text-secondary)',
          }}
        >
          <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
            <Sparkles
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--accent)' }}
              strokeWidth={1.9}
            />
            <span className="truncate">去目标页添加或 AI 拆解</span>
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
        </button>
      </section>
    </aside>
  );
}
