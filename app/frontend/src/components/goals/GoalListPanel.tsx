/**
 * 左侧学习目标清单栏组件（GoalListPanel）。
 *
 * 职责：
 * 1. 顶部提供「进行中 / 已完成 / 已归档」三态筛选胶囊与「新建目标」快捷按钮；
 * 2. 渲染目标卡片（色标竖条、标题、当前阶段、温和剩余天数徽标、完成进度条与累计专注分钟）；
 * 3. 底部固定提供「独立临时微任务」（`goal_id === null`）切换入口，保持零耗能轻管理体验。
 */

import {
  Archive,
  CheckCircle2,
  Clock,
  Inbox,
  Layers,
  Plus,
  Target,
} from 'lucide-react';
import { formatGoalDaysLeft } from '@/components/goals/goalUtils';
import { useTheme } from '@/context/ThemeContext';
import type { GoalOut, GoalStatus } from '@/types/api';

/** 当前右侧工作区选中的视图目标：具体目标或独立临时微任务。 */
export type GoalSelection =
  | { kind: 'goal'; goalId: number }
  | { kind: 'standalone' };

export interface GoalListPanelProps {
  /** 当前目标状态筛选（进行中 / 已完成 / 已归档） */
  statusFilter: GoalStatus;
  /** 切换目标状态筛选 */
  onChangeStatusFilter: (status: GoalStatus) => void;
  /** 当前筛选状态下的目标列表 */
  goals: GoalOut[];
  /** 是否正在加载目标列表 */
  loading: boolean;
  /** 当前选中项 */
  selection: GoalSelection;
  /** 选中回调 */
  onSelect: (next: GoalSelection) => void;
  /** 独立临时微任务的未完成条数 */
  standaloneTodoCount: number;
  /** 打开「新建目标」弹窗 */
  onOpenCreateGoal: () => void;
}

const STATUS_TABS: Array<{ id: GoalStatus; label: string }> = [
  { id: 'active', label: '进行中' },
  { id: 'completed', label: '已完成' },
  { id: 'archived', label: '已归档' },
];

export function GoalListPanel({
  statusFilter,
  onChangeStatusFilter,
  goals,
  loading,
  selection,
  onSelect,
  standaloneTodoCount,
  onOpenCreateGoal,
}: GoalListPanelProps) {
  const { fontScale } = useTheme();
  const isStandaloneSelected = selection.kind === 'standalone';

  return (
    <aside
      data-tour="goals-list"
      aria-label="学习目标列表"
      className={`surface-card flex w-full shrink-0 flex-col ${
        fontScale === 'large' ? 'lg:w-[336px]' : 'lg:w-[316px]'
      }`}
      style={{
        padding: 'var(--space-card)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      {/* 顶部标题与「新建目标」按钮 */}
      <div className="mb-3.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="flex h-8 w-8 shrink-0 items-center justify-center"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            <Target className="h-4.5 w-4.5" strokeWidth={2} />
          </span>
          <div className="min-w-0">
            <h2
              className="m-0 truncate text-[15px] font-semibold leading-tight"
              style={{ color: 'var(--text-primary)' }}
            >
              学习目标
            </h2>
            <span
              className="block truncate text-[11px]"
              style={{ color: 'var(--text-muted)' }}
            >
              最多两层 · 保持轻盈
            </span>
          </div>
        </div>

        <button
          type="button"
          onClick={onOpenCreateGoal}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 active:scale-[0.985]"
          style={{
            borderRadius: 'var(--radius-sm)',
            backgroundColor: 'var(--accent)',
            color: 'var(--text-on-accent)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          <Plus className="h-3.5 w-3.5 shrink-0" strokeWidth={2.4} />
          <span>新建目标</span>
        </button>
      </div>

      {/* 三态筛选分段胶囊 */}
      <div
        role="tablist"
        aria-label="目标状态筛选"
        className="mb-3.5 grid grid-cols-3 gap-1 p-1"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        {STATUS_TABS.map((tab) => {
          const active = statusFilter === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChangeStatusFilter(tab.id)}
              className="cursor-pointer whitespace-nowrap py-1.5 text-[length:var(--font-size-xs)] font-medium transition-all"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: active ? 'var(--bg-surface-elevated)' : 'transparent',
                color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                boxShadow: active ? 'var(--shadow-xs)' : 'none',
              }}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* 目标卡片列表 */}
      <div className="flex flex-col gap-2">
        {loading && goals.length === 0 ? (
          Array.from({ length: 3 }, (_, idx) => (
            <div
              key={idx}
              className="h-[88px] animate-pulse p-3"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            />
          ))
        ) : goals.length === 0 ? (
          <div
            className="flex flex-col items-center gap-2.5 px-4 py-7 text-center"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px dashed var(--border-default)',
            }}
          >
            <span
              className="flex h-9 w-9 items-center justify-center rounded-full"
              style={{
                backgroundColor: 'var(--bg-surface)',
                color: 'var(--text-muted)',
              }}
            >
              {statusFilter === 'completed' ? (
                <CheckCircle2 className="h-4.5 w-4.5" strokeWidth={1.8} />
              ) : statusFilter === 'archived' ? (
                <Archive className="h-4.5 w-4.5" strokeWidth={1.8} />
              ) : (
                <Layers className="h-4.5 w-4.5" strokeWidth={1.8} />
              )}
            </span>
            <p
              className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {statusFilter === 'active'
                ? '当前还没有进行中的学习目标，10 秒即可建好第一个。'
                : statusFilter === 'completed'
                  ? '暂无已完结的学习目标，继续稳步推进当下计划吧。'
                  : '归档区空空如也，暂缓的目标会温和收纳在这里。'}
            </p>
            {statusFilter === 'active' && (
              <button
                type="button"
                onClick={onOpenCreateGoal}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:brightness-105"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={2.2} />
                <span>新建第一个目标</span>
              </button>
            )}
          </div>
        ) : (
          goals.map((goal) => {
            const isSelected =
              selection.kind === 'goal' && selection.goalId === goal.id;
            const daysBadge =
              goal.status === 'active'
                ? formatGoalDaysLeft(goal.days_left, goal.target_date)
                : null;
            const progressPct =
              goal.total_tasks > 0
                ? Math.round((goal.completed_tasks / goal.total_tasks) * 100)
                : 0;

            return (
              <button
                key={goal.id}
                type="button"
                onClick={() => onSelect({ kind: 'goal', goalId: goal.id })}
                aria-pressed={isSelected}
                className="group relative flex w-full cursor-pointer gap-3 overflow-hidden p-3 text-left transition-all duration-150"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: isSelected
                    ? 'var(--bg-active)'
                    : 'var(--bg-surface)',
                  border: `1px solid ${isSelected ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                  boxShadow: isSelected ? 'var(--shadow-xs)' : 'none',
                }}
              >
                {/* 左侧目标色标竖条 */}
                <span
                  aria-hidden="true"
                  className="w-[3.5px] shrink-0 self-stretch rounded-full"
                  style={{
                    backgroundColor: goal.color || 'var(--accent)',
                  }}
                />

                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  {/* 标题 + 剩余天数微徽标 */}
                  <div className="flex items-start justify-between gap-2">
                    <span
                      className="line-clamp-2 text-[length:var(--font-size-sm)] font-semibold leading-snug"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      {goal.title}
                    </span>

                    {daysBadge && (
                      <span
                        className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                        style={
                          daysBadge.tone === 'accent'
                            ? {
                                backgroundColor: 'var(--accent-soft)',
                                color: 'var(--accent)',
                              }
                            : daysBadge.tone === 'warm'
                              ? {
                                  backgroundColor: 'var(--warm-wood-soft)',
                                  color: 'var(--warm-wood)',
                                }
                              : {
                                  backgroundColor: 'var(--bg-surface-subtle)',
                                  color: 'var(--text-secondary)',
                                }
                        }
                      >
                        {daysBadge.text}
                      </span>
                    )}
                  </div>

                  {/* 当前阶段简述 */}
                  {goal.current_stage.trim() && (
                    <span
                      className="truncate text-[11.5px]"
                      style={{ color: 'var(--text-secondary)' }}
                      title={goal.current_stage}
                    >
                      {goal.current_stage}
                    </span>
                  )}

                  {/* 任务进度条 */}
                  <div className="mt-0.5 flex flex-col gap-1">
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full"
                      style={{ backgroundColor: 'var(--bg-surface-subtle)' }}
                    >
                      <div
                        className="h-full rounded-full transition-all duration-300"
                        style={{
                          width: `${progressPct}%`,
                          backgroundColor:
                            progressPct === 100 && goal.total_tasks > 0
                              ? 'var(--status-on)'
                              : goal.color || 'var(--accent)',
                        }}
                      />
                    </div>

                    <div
                      className="flex items-center justify-between gap-2 text-[11px]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <span className="font-[family-name:var(--font-mono)]">
                        {goal.total_tasks > 0
                          ? `${goal.completed_tasks}/${goal.total_tasks} 项`
                          : '待拆解行动'}
                      </span>
                      <span className="inline-flex items-center gap-1 font-[family-name:var(--font-mono)]">
                        <Clock className="h-3 w-3" strokeWidth={1.9} />
                        <span>{goal.total_focus_mins} 分钟</span>
                      </span>
                    </div>
                  </div>
                </div>
              </button>
            );
          })
        )}
      </div>

      {/* 独立临时微任务入口（goal_id === null） */}
      <div
        className="mt-4 pt-3.5"
        style={{ borderTop: '1px solid var(--border-subtle)' }}
      >
        <button
          type="button"
          onClick={() => onSelect({ kind: 'standalone' })}
          aria-pressed={isStandaloneSelected}
          className="flex w-full cursor-pointer items-center justify-between gap-2.5 px-3 py-2.5 text-left transition-all hover:bg-[var(--bg-hover)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: isStandaloneSelected
              ? 'var(--bg-active)'
              : 'var(--bg-surface-subtle)',
            border: `1px solid ${isStandaloneSelected ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
          }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: isStandaloneSelected
                  ? 'var(--accent-soft)'
                  : 'var(--bg-surface)',
                color: isStandaloneSelected ? 'var(--accent)' : 'var(--warm-wood)',
              }}
            >
              <Inbox className="h-4 w-4" strokeWidth={1.9} />
            </span>
            <div className="min-w-0">
              <div
                className="truncate text-[length:var(--font-size-sm)] font-medium"
                style={{ color: 'var(--text-primary)' }}
              >
                独立临时微任务
              </div>
              <div
                className="truncate text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                不归属具体目标的随手清单
              </div>
            </div>
          </div>

          <span
            className="shrink-0 rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: standaloneTodoCount > 0 ? 'var(--accent)' : 'var(--text-muted)',
            }}
          >
            {standaloneTodoCount}
          </span>
        </button>
      </div>
    </aside>
  );
}
