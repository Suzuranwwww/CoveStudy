/**
 * 日历「学习时光机」单日抽屉组件（DayDetailDrawer）。
 *
 * 职责：
 * 1. 点击 42 格月历任意日期时从右侧优雅滑出，支持 ESC 键、点击遮罩与关闭按钮退出
 *    （当偏好设置弹窗打开或抽屉内 AI 费曼请求进行中时自动屏蔽 ESC 与遮罩误关）；
 * 2. 完整消费 `GET /api/calendar/day/{date_str}` 返回的 Phase 2 数据：
 *    - 当日到期目标里程碑色条区（`detail.milestones`）；
 *    - 当日专注时间轴（`detail.sessions`，展示关联目标/任务标签，自由专注温和标注「自由专注」）；
 *    - 当日学习认知沉淀区（`detail.reflections`，复用 `ReflectionCard` 与 `FeynmanCheckPanel`，
 *      支持展开费曼问答、对纯小结一键补做 AI 费曼验收、原位编辑/删除，以及为这一天内联补记学习小结）；
 * 3. 抽屉内任意认知卡新增、补验、编辑或删除后，即时同步抽屉列表并通过 `onDataChanged` 触发外部 42 格月历刷新。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CalendarDays,
  CheckCircle2,
  CircleDashed,
  Clock,
  Compass,
  Flag,
  NotebookPen,
  Play,
  Plus,
  RefreshCw,
  Target,
  Timer,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { FeynmanCheckPanel } from '@/components/reflection/FeynmanCheckPanel';
import { ReflectionCard } from '@/components/reflection/ReflectionCard';
import type {
  CalendarDayDetailOut,
  CalendarDayOut,
  FocusLaunchInput,
  ReflectionOut,
} from '@/types/api';
import {
  formatChineseFullDate,
  formatHoursHint,
  formatTimeHHMM,
  getChineseWeekday,
  getLocalTodayParts,
} from '@/components/home/homeUtils';

export interface DayDetailDrawerProps {
  /** 当前查看明细的日期字符串（`YYYY-MM-DD`）；为 null 时抽屉关闭 */
  dateStr: string | null;
  /** 来自月历格子的已知元数据（请求返回前用于即时展示日期、农历与里程碑头部） */
  dayHint?: CalendarDayOut | null;
  /** 关闭抽屉回调 */
  onClose: () => void;
  /** 外部刷新信号（专注结束后或首页右栏变化后自动拉取最新记录） */
  refreshSignal?: number;
  /** 开启专注回调（今日空状态下可一键进入专注） */
  onStartFocus?: (input?: FocusLaunchInput) => void;
  /** 抽屉内新增/编辑/补验/删除小结后回调，用于实时刷新 42 格月历认知微标 */
  onDataChanged?: () => void;
}

export function DayDetailDrawer({
  dateStr,
  dayHint,
  onClose,
  refreshSignal = 0,
  onStartFocus,
  onDataChanged,
}: DayDetailDrawerProps) {
  const { settingsOpen } = useApp();

  const [detail, setDetail] = useState<CalendarDayDetailOut | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef<number>(0);

  // 为这一天补记一条学习小结的内联面板展开状态
  const [composerOpen, setComposerOpen] = useState<boolean>(false);
  // 追踪内联补记面板与各认知卡补验的 AI 请求忙碌态，防止请求中按 Esc 误关抽屉
  const [composerAiBusy, setComposerAiBusy] = useState<boolean>(false);
  const [busyCardIds, setBusyCardIds] = useState<Set<number>>(() => new Set());

  const today = useMemo(() => getLocalTodayParts(), []);
  const isOpen = dateStr !== null;
  const isToday = dateStr === today.dateStr;
  const isAnyAiBusy = composerAiBusy || busyCardIds.size > 0;

  const fetchDayDetail = useCallback(async (targetDate: string) => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);

    try {
      const res = await api.getCalendarDay(targetDate);
      if (seq !== requestSeqRef.current) return;
      setDetail(res);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(getFriendlyErrorMessage(err, '单日学习明细加载失败，请稍后重试'));
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  // 打开或切换日期时重置局部编辑态并拉取明细；关闭时递增序号放弃在途响应
  useEffect(() => {
    setComposerOpen(false);
    setComposerAiBusy(false);
    setBusyCardIds(new Set());
  }, [dateStr]);

  useEffect(() => {
    if (!dateStr) {
      requestSeqRef.current += 1;
      setDetail(null);
      setError(null);
      setLoading(false);
      return;
    }
    // 切换不同日期时先清掉旧日期详情，避免短暂显示错日明细
    setDetail((prev) => (prev && prev.date === dateStr ? prev : null));
    void fetchDayDetail(dateStr);
  }, [dateStr, refreshSignal, fetchDayDetail]);

  // 监听 ESC 快捷关闭（设置弹窗打开或 AI 费曼请求进行中时自动屏蔽）
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || settingsOpen) return;
      if (event.key === 'Escape') {
        if (isAnyAiBusy) {
          event.preventDefault();
          return;
        }
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isAnyAiBusy, onClose, settingsOpen]);

  /** 内联新增小结或完成费曼评估后：即时刷新本抽屉明细并通知外部月历更新认知微标。 */
  const handleComposerDataChanged = useCallback(() => {
    if (dateStr) {
      void fetchDayDetail(dateStr);
    }
    onDataChanged?.();
  }, [dateStr, fetchDayDetail, onDataChanged]);

  /** 单张认知卡编辑保存或补做 AI 费曼验收完成后的即时同步。 */
  const handleReflectionUpdated = useCallback(
    (updated: ReflectionOut) => {
      setDetail((prev) => {
        if (!prev) return prev;
        const exists = prev.reflections.some((item) => item.id === updated.id);
        return {
          ...prev,
          reflections: exists
            ? prev.reflections.map((item) => (item.id === updated.id ? updated : item))
            : [updated, ...prev.reflections],
        };
      });
      if (dateStr) {
        void fetchDayDetail(dateStr);
      }
      onDataChanged?.();
    },
    [dateStr, fetchDayDetail, onDataChanged],
  );

  /** 单张认知卡删除后的即时同步。 */
  const handleReflectionDeleted = useCallback(
    (deletedId: number) => {
      setDetail((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          reflections: prev.reflections.filter((item) => item.id !== deletedId),
        };
      });
      setBusyCardIds((prev) => {
        if (!prev.has(deletedId)) return prev;
        const next = new Set(prev);
        next.delete(deletedId);
        return next;
      });
      onDataChanged?.();
    },
    [onDataChanged],
  );

  /** 汇总各卡片补做费曼时的 AI 忙碌态。 */
  const handleCardAiBusyChange = useCallback((reflectionId: number, busy: boolean) => {
    setBusyCardIds((prev) => {
      const has = prev.has(reflectionId);
      if (busy && has) return prev;
      if (!busy && !has) return prev;
      const next = new Set(prev);
      if (busy) {
        next.add(reflectionId);
      } else {
        next.delete(reflectionId);
      }
      return next;
    });
  }, []);

  if (!dateStr) {
    return null;
  }

  // 优先展示后端已返回的当日本体详情，加载中回落至月历格子的即时摘要
  const lunarLabel = detail?.lunar_label ?? dayHint?.lunar_label ?? '';
  const isFestival = detail?.is_festival ?? dayHint?.is_festival ?? false;
  const holidayType = detail?.holiday_type ?? dayHint?.holiday_type ?? '';
  const holidayName = detail?.holiday_name ?? dayHint?.holiday_name ?? '';
  const totalFocusMins = detail?.total_focus_mins ?? dayHint?.focus_mins ?? 0;
  const completedSessions = detail?.completed_sessions ?? dayHint?.completed_sessions ?? 0;
  const sessions = detail?.sessions ?? [];
  const milestones = detail?.milestones ?? dayHint?.milestones ?? [];
  const reflections = detail?.reflections ?? [];
  const weekdayLabel = getChineseWeekday(dateStr);
  const fullDateLabel = formatChineseFullDate(dateStr);

  return (
    <div
      className="fixed inset-0 z-[44] flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-label={`${fullDateLabel} 学习时光机快照`}
    >
      {/* 半透明柔和遮罩（AI 费曼请求进行中屏蔽遮罩点击防误关） */}
      <div
        className="home-backdrop-enter absolute inset-0"
        style={{ backgroundColor: 'var(--bg-overlay)' }}
        onClick={() => {
          if (!isAnyAiBusy) {
            onClose();
          }
        }}
        aria-hidden="true"
      />

      {/* 右侧滑出学习时光机抽屉 */}
      <aside
        className="home-drawer-enter relative z-10 flex h-full w-full max-w-[468px] flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface-elevated)',
          borderLeft: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
        }}
      >
        {/* 抽屉顶部：日期标题、农历/节假日徽章、关闭按钮 */}
        <header
          className="flex shrink-0 items-start justify-between gap-3 px-5 py-4"
          style={{
            borderBottom: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface)',
          }}
        >
          <div className="min-w-0">
            <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
              <span
                className="inline-flex items-center gap-1 text-[length:var(--font-size-xs)] font-medium"
                style={{ color: 'var(--text-muted)' }}
              >
                <CalendarDays className="h-3.5 w-3.5" strokeWidth={1.9} />
                <span>学习时光机 · 单日快照</span>
              </span>
              {isToday && (
                <span
                  className="rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  今天
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-baseline gap-2">
              <h2
                className="m-0 font-semibold tracking-tight"
                style={{
                  fontSize: 'var(--font-size-title)',
                  color: 'var(--text-primary)',
                }}
              >
                {fullDateLabel}
              </h2>
              {weekdayLabel && (
                <span
                  className="text-[length:var(--font-size-sm)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {weekdayLabel}
                </span>
              )}
            </div>

            {/* 农历与法定节假日信息行 */}
            {(lunarLabel || holidayName || holidayType) && (
              <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[length:var(--font-size-xs)]">
                {lunarLabel && (
                  <span
                    className="rounded-full px-2.5 py-0.5"
                    style={{
                      backgroundColor: isFestival
                        ? 'var(--warm-wood-soft)'
                        : 'var(--bg-surface-subtle)',
                      color: isFestival ? 'var(--warm-wood)' : 'var(--text-secondary)',
                      fontWeight: isFestival ? 600 : 400,
                    }}
                  >
                    农历 {lunarLabel}
                  </span>
                )}

                {(holidayName || holidayType) && (
                  <span
                    className="rounded-full px-2.5 py-0.5 font-medium"
                    style={{
                      backgroundColor:
                        holidayType === 'off'
                          ? 'var(--holiday-off-soft)'
                          : holidayType === 'work'
                            ? 'var(--holiday-work-soft)'
                            : 'var(--bg-surface-subtle)',
                      color:
                        holidayType === 'off'
                          ? 'var(--holiday-off)'
                          : holidayType === 'work'
                            ? 'var(--holiday-work)'
                            : 'var(--text-secondary)',
                    }}
                  >
                    {holidayName ? `${holidayName}` : '法定安排'}
                    {holidayType === 'off'
                      ? ' · 法定休'
                      : holidayType === 'work'
                        ? ' · 调休班'
                        : ''}
                  </span>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="关闭单日学习快照"
            title={isAnyAiBusy ? '关闭抽屉（AI 请求进行中已屏蔽 ESC 防误关）' : '关闭（ESC）'}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-sm)',
              color: 'var(--text-secondary)',
            }}
          >
            <X className="h-4.5 w-4.5" strokeWidth={2} />
          </button>
        </header>

        {/* 抽屉主滚动内容区 */}
        <div className="flex flex-1 flex-col gap-5 overflow-y-auto px-5 py-5">
          {/* 当日汇总双指标卡 */}
          <div className="grid grid-cols-2 gap-3">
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
                  className="text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  当日总专注
                </span>
                <Clock
                  className="h-4 w-4"
                  style={{ color: 'var(--accent)' }}
                  strokeWidth={1.9}
                />
              </div>
              <div className="mt-2 flex items-baseline gap-1">
                <span
                  className="font-[family-name:var(--font-mono)] text-xl font-semibold leading-none"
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
                className="mt-1 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {totalFocusMins >= 60 ? `约 ${formatHoursHint(totalFocusMins)}` : '后端时间戳实算'}
              </span>
            </div>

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
                  className="text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  完成专注段数
                </span>
                <CheckCircle2
                  className="h-4 w-4"
                  style={{ color: 'var(--status-on)' }}
                  strokeWidth={1.9}
                />
              </div>
              <div className="mt-2 flex items-baseline gap-1">
                <span
                  className="font-[family-name:var(--font-mono)] text-xl font-semibold leading-none"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {completedSessions}
                </span>
                <span
                  className="text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  段
                </span>
              </div>
              <span
                className="mt-1 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {detail && detail.sessions.length > completedSessions
                  ? `当日共记录 ${detail.sessions.length} 段`
                  : '按期完成专注次数'}
              </span>
            </div>
          </div>

          {/* 1. 当日目标里程碑区（仅当该日存在到期学习目标时柔和呈现） */}
          {milestones.length > 0 && (
            <section aria-label="当日目标里程碑" className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <h3
                  className="m-0 inline-flex items-center gap-1.5 text-[length:var(--font-size-sm)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Flag
                    className="h-3.5 w-3.5"
                    strokeWidth={2}
                    style={{ color: 'var(--warm-wood)' }}
                  />
                  <span>当日到期目标里程碑</span>
                </h3>
                <span
                  className="text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  {milestones.length} 项
                </span>
              </div>

              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {milestones.map((ms) => {
                  const barColor = ms.color?.trim() || 'var(--accent)';
                  return (
                    <li
                      key={ms.id}
                      className="relative flex items-center justify-between gap-2.5 overflow-hidden px-3.5 py-2.5"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: `color-mix(in srgb, ${barColor} 10%, var(--bg-surface))`,
                        border: `1px solid color-mix(in srgb, ${barColor} 28%, var(--border-subtle))`,
                      }}
                    >
                      <span
                        aria-hidden="true"
                        className="absolute inset-y-0 left-0 w-1"
                        style={{ backgroundColor: barColor }}
                      />
                      <div className="flex min-w-0 items-center gap-2 pl-1">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: barColor }}
                        />
                        <span
                          className="truncate text-[length:var(--font-size-xs)] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                          title={ms.title}
                        >
                          {ms.title}
                        </span>
                      </div>
                      <span
                        className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        目标截止日
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {/* 2. 当日专注时间轴（升级展示关联目标/任务或自由专注标签） */}
          <section aria-label="当日专注时间轴" className="flex flex-col">
            <div className="mb-3 flex items-center justify-between">
              <h3
                className="m-0 text-[length:var(--font-size-sm)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                专注时间轴
              </h3>
              {!loading && detail && (
                <span
                  className="text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  共 {sessions.length} 段记录
                </span>
              )}
            </div>

            {loading && !detail ? (
              <div className="flex flex-col gap-2.5" aria-busy="true" aria-label="加载单日专注明细">
                {[0, 1].map((idx) => (
                  <div
                    key={idx}
                    className="home-skeleton-pulse h-[72px] w-full"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  />
                ))}
              </div>
            ) : error ? (
              <div
                className="flex flex-col items-center justify-center gap-2.5 px-4 py-7 text-center"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <AlertCircle
                  className="h-5 w-5"
                  style={{ color: 'var(--status-bad)' }}
                  strokeWidth={1.9}
                />
                <p
                  className="m-0 text-[length:var(--font-size-xs)]"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  {error}
                </p>
                <button
                  type="button"
                  onClick={() => void fetchDayDetail(dateStr)}
                  className="mt-1 flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-opacity hover:opacity-85"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent)',
                    color: 'var(--text-on-accent)',
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>重新加载</span>
                </button>
              </div>
            ) : sessions.length === 0 ? (
              <div
                className="flex flex-col items-center justify-center px-5 py-7 text-center"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              >
                <span
                  className="mb-2.5 flex h-10 w-10 items-center justify-center rounded-full"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-muted)',
                  }}
                >
                  <BookOpen className="h-4.5 w-4.5" strokeWidth={1.75} />
                </span>
                <p
                  className="m-0 text-[length:var(--font-size-sm)] font-medium"
                  style={{ color: 'var(--text-primary)' }}
                >
                  这一天还没有专注记录
                </p>
                <p
                  className="mt-1 mb-0 max-w-[260px] text-[length:var(--font-size-xs)] leading-relaxed"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  随时可以从今天重新出发，哪怕先安静专注 15 分钟，也是一段踏实的积累。
                </p>

                {isToday && onStartFocus && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onStartFocus();
                    }}
                    className="mt-3.5 inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-all hover:brightness-105"
                    style={{
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: 'var(--accent)',
                      color: 'var(--text-on-accent)',
                    }}
                  >
                    <Play className="h-3.5 w-3.5 fill-current" strokeWidth={2} />
                    <span>现在开启一段专注</span>
                  </button>
                )}
              </div>
            ) : (
              <ol className="m-0 flex list-none flex-col gap-2.5 p-0">
                {sessions.map((session, idx) => {
                  const isRunning = session.ended_at === null;
                  const startHHMM = formatTimeHHMM(session.started_at);
                  const endHHMM = isRunning ? '进行中' : formatTimeHHMM(session.ended_at);
                  const sessionTaskTitle = session.task_title?.trim() ?? '';
                  const sessionGoalTitle = session.goal_title?.trim() ?? '';
                  const hasBinding = Boolean(sessionTaskTitle || sessionGoalTitle);

                  const statusStyle = isRunning
                    ? {
                        label: '进行中',
                        color: 'var(--status-idle)',
                        bg: 'var(--status-idle-soft)',
                        border: 'var(--status-idle-border)',
                      }
                    : session.completed
                      ? {
                          label: '已完成',
                          color: 'var(--status-on)',
                          bg: 'var(--status-on-soft)',
                          border: 'var(--status-on-border)',
                        }
                      : {
                          label: '提前结束',
                          color: 'var(--status-off)',
                          bg: 'var(--status-off-soft)',
                          border: 'var(--status-off-border)',
                        };

                  return (
                    <li
                      key={session.id}
                      className="flex flex-col gap-2 px-3.5 py-3"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                        boxShadow: 'var(--shadow-xs)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          {/* 序号与状态色点 */}
                          <div className="flex flex-col items-center gap-1">
                            <span
                              className={`h-2.5 w-2.5 rounded-full ${isRunning ? 'animate-breathe' : ''}`}
                              style={{ backgroundColor: statusStyle.color }}
                            />
                            <span
                              className="font-[family-name:var(--font-mono)] text-[10px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              #{String(idx + 1).padStart(2, '0')}
                            </span>
                          </div>

                          <div className="min-w-0">
                            <div
                              className="font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-semibold"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              {startHHMM} – {endHHMM}
                            </div>
                            <div
                              className="mt-0.5 flex flex-wrap items-center gap-2 text-[length:var(--font-size-xs)]"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <span>
                                实际{' '}
                                <strong
                                  className="font-[family-name:var(--font-mono)] font-semibold"
                                  style={{ color: 'var(--text-primary)' }}
                                >
                                  {session.actual_mins}
                                </strong>{' '}
                                分钟
                              </span>
                              <span style={{ color: 'var(--border-strong)' }}>·</span>
                              <span style={{ color: 'var(--text-muted)' }}>
                                计划 {session.planned_mins} 分钟
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* 柔和状态徽标 */}
                        <span
                          className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
                          style={{
                            backgroundColor: statusStyle.bg,
                            border: `1px solid ${statusStyle.border}`,
                            color: statusStyle.color,
                          }}
                        >
                          {isRunning ? (
                            <Timer className="h-3 w-3" strokeWidth={2} />
                          ) : session.completed ? (
                            <CheckCircle2 className="h-3 w-3" strokeWidth={2} />
                          ) : (
                            <CircleDashed className="h-3 w-3" strokeWidth={2} />
                          )}
                          <span>{statusStyle.label}</span>
                        </span>
                      </div>

                      {/* 关联任务/目标标签（自由专注温和标注「自由专注」） */}
                      <div className="flex flex-wrap items-center gap-1.5 pl-6">
                        {hasBinding ? (
                          <>
                            {sessionGoalTitle && (
                              <span
                                className="inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                                style={{
                                  backgroundColor: 'var(--accent-soft)',
                                  color: 'var(--accent)',
                                }}
                                title={`所属目标：${sessionGoalTitle}`}
                              >
                                <Target className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
                                <span className="truncate">{sessionGoalTitle}</span>
                              </span>
                            )}
                            {sessionTaskTitle && (
                              <span
                                className="inline-flex max-w-full items-center rounded-full px-2 py-0.5 text-[10.5px]"
                                style={{
                                  backgroundColor: 'var(--bg-surface-subtle)',
                                  border: '1px solid var(--border-subtle)',
                                  color: 'var(--text-secondary)',
                                }}
                                title={`专注任务：${sessionTaskTitle}`}
                              >
                                <span className="truncate">{sessionTaskTitle}</span>
                              </span>
                            )}
                          </>
                        ) : (
                          <span
                            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px]"
                            style={{
                              backgroundColor: 'var(--bg-surface-subtle)',
                              color: 'var(--text-muted)',
                            }}
                          >
                            <Compass className="h-2.5 w-2.5 shrink-0" strokeWidth={1.9} />
                            <span>自由专注</span>
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>

          {/* 3. 当日学习认知沉淀区（彻底替换 Phase 2 占位槽，完整接入认知卡与补记/补验闭环） */}
          <section
            aria-label="当日学习认知沉淀"
            className="flex flex-col gap-3 pt-1"
            style={{ borderTop: '1px solid var(--border-subtle)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 pt-3">
              <div className="flex items-center gap-1.5">
                <NotebookPen
                  className="h-4 w-4 shrink-0"
                  style={{ color: 'var(--warm-wood)' }}
                  strokeWidth={1.9}
                />
                <h3
                  className="m-0 text-[length:var(--font-size-sm)] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  当日学习认知沉淀
                </h3>
                {reflections.length > 0 && (
                  <span
                    className="rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--warm-wood-soft)',
                      color: 'var(--warm-wood)',
                    }}
                  >
                    {reflections.length} 条
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={composerAiBusy}
                onClick={() => setComposerOpen((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1 px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: composerOpen
                    ? 'var(--bg-surface-subtle)'
                    : 'var(--accent-soft)',
                  border: composerOpen
                    ? '1px solid var(--border-default)'
                    : '1px solid var(--accent-border)',
                  color: composerOpen ? 'var(--text-secondary)' : 'var(--accent)',
                }}
              >
                {composerOpen ? (
                  <>
                    <X className="h-3 w-3" strokeWidth={2} />
                    <span>收起补记</span>
                  </>
                ) : (
                  <>
                    <Plus className="h-3.5 w-3.5" strokeWidth={2.1} />
                    <span>为这一天补记一条学习小结</span>
                  </>
                )}
              </button>
            </div>

            {/* 内联补记面板（绑定当前抽屉日期 dateStr） */}
            {composerOpen && (
              <FeynmanCheckPanel
                key={`drawer-composer-${dateStr}`}
                variant="drawer"
                dateStr={dateStr}
                onBusyChange={setComposerAiBusy}
                onDataChanged={handleComposerDataChanged}
                onCancel={() => setComposerOpen(false)}
              />
            )}

            {/* 当日认知卡 / 纯小结列表 */}
            {loading && !detail ? (
              <div
                className="home-skeleton-pulse h-[86px] w-full"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                }}
              />
            ) : reflections.length === 0 ? (
              !composerOpen && (
                <div
                  className="flex flex-col items-center justify-center px-4 py-6 text-center"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px dashed var(--border-default)',
                  }}
                >
                  <p
                    className="m-0 text-[length:var(--font-size-xs)] font-medium"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    这一天还没有收工小结或费曼认知卡
                  </p>
                  <p
                    className="mt-1 mb-0 max-w-[280px] text-[11px] leading-relaxed"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    点击右上角按钮，随时补记 1~2 句大白话心得，或触发 AI 费曼拷打提炼核心认知卡。
                  </p>
                </div>
              )
            ) : (
              <div className="flex flex-col gap-3">
                {reflections.map((item) => (
                  <ReflectionCard
                    key={item.id}
                    reflection={item}
                    compact
                    onUpdated={handleReflectionUpdated}
                    onDeleted={handleReflectionDeleted}
                    onAiBusyChange={(busy) => handleCardAiBusyChange(item.id, busy)}
                  />
                ))}
              </div>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}
