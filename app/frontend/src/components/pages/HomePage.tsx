/**
 * 首页主视图（HomePage · 四时段学习大厅 + 42 格时光机日历 + 右侧实时焦点概览）。
 *
 * 职责：
 * 1. 组合顶部四时段主视觉大厅（HeroLobby）与下方均衡双栏工作区（左侧 42 格 StudyCalendar + 右侧 HomeRightRail）；
 * 2. 管理月历单日选中态，驱动右侧滑出的「单日学习快照抽屉」（DayDetailDrawer）；
 * 3. 与 `AppShell` / `GoalsPage` 共享全站 `onStartFocus(input?)` 专注触发回调，
 *    并在 `homeSummary`（含里程碑与今日焦点）或外部 `refreshSignal` 变化时静默联动刷新月历与抽屉。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/context/AppContext';
import type { CalendarDayOut, FocusLaunchInput } from '@/types/api';
import { HeroLobby } from '@/components/home/HeroLobby';
import { StudyCalendar } from '@/components/home/StudyCalendar';
import { HomeRightRail } from '@/components/home/HomeRightRail';
import { DayDetailDrawer } from '@/components/home/DayDetailDrawer';
import '@/components/home/home.css';

export interface HomePageProps {
  /**
   * 专注计时触发入口（由 App.tsx 统一透传，支持自由专注、15 分钟热身与带任务上下文一键续学）。
   */
  onStartFocus?: (input?: FocusLaunchInput) => void;
  /**
   * 可选外部刷新信号（专注起止或目标变更后递增以强制刷新月历与抽屉明细）。
   */
  refreshSignal?: number;
}

export function HomePage({ onStartFocus, refreshSignal = 0 }: HomePageProps) {
  const { homeSummary } = useApp();

  // 当前在抽屉中查看的单日快照状态
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [selectedDayHint, setSelectedDayHint] = useState<CalendarDayOut | null>(null);

  // 当 homeSummary 的核心专注指标或目标里程碑发生变化时自动递增同步信号，确保月历与抽屉保持最新
  const summaryFingerprint = useMemo(() => {
    if (!homeSummary) return null;
    const ms = homeSummary.next_milestone;
    const msKey = ms ? `${ms.id}:${ms.target_date ?? ''}:${ms.color}` : 'none';
    const tasksKey = (homeSummary.today_tasks ?? [])
      .map((t) => `${t.id}:${t.status}`)
      .join(',');
    return [
      homeSummary.today_focus_mins,
      homeSummary.total_focus_mins,
      homeSummary.completed_sessions,
      homeSummary.daily_goal_mins,
      homeSummary.active_session?.id ?? 'none',
      msKey,
      tasksKey,
    ].join('|');
  }, [homeSummary]);

  const prevFingerprintRef = useRef<string | null>(null);
  const [autoSyncSeq, setAutoSyncSeq] = useState<number>(0);
  // 仅用于抽屉内变更小结/认知卡后即时同步 42 格月历微标（避免重复触发抽屉自身二次请求）
  const [calendarOnlySyncSeq, setCalendarOnlySyncSeq] = useState<number>(0);

  useEffect(() => {
    if (summaryFingerprint === null) return;
    if (
      prevFingerprintRef.current !== null &&
      prevFingerprintRef.current !== summaryFingerprint
    ) {
      setAutoSyncSeq((seq) => seq + 1);
    }
    prevFingerprintRef.current = summaryFingerprint;
  }, [summaryFingerprint]);

  const effectiveRefreshSignal = refreshSignal + autoSyncSeq;
  const calendarRefreshSignal = effectiveRefreshSignal + calendarOnlySyncSeq;

  const handleSelectDate = useCallback((dateStr: string, dayMeta: CalendarDayOut) => {
    setSelectedDate(dateStr);
    setSelectedDayHint(dayMeta);
  }, []);

  const handleCloseDrawer = useCallback(() => {
    setSelectedDate(null);
  }, []);

  const handleRightRailDataChanged = useCallback(() => {
    setAutoSyncSeq((seq) => seq + 1);
  }, []);

  const handleDrawerDataChanged = useCallback(() => {
    setCalendarOnlySyncSeq((seq) => seq + 1);
  }, []);

  return (
    <div
      className="mx-auto flex w-full max-w-[1280px] flex-col"
      style={{ gap: 'var(--space-section)' }}
    >
      {/* 顶部：四时段主视觉学习大厅 */}
      <HeroLobby onStartFocus={onStartFocus} />

      {/* 主体：桌面端均衡双栏（左宽栏 42 格学习月历 + 右侧实时焦点概览栏），窄屏流畅堆叠 */}
      <div
        className="flex flex-col lg:flex-row lg:items-start"
        style={{ gap: 'var(--space-gap)' }}
      >
        <div className="min-w-0 flex-1">
          <StudyCalendar
            selectedDate={selectedDate}
            onSelectDate={handleSelectDate}
            refreshSignal={calendarRefreshSignal}
          />
        </div>

        <HomeRightRail
          onStartFocus={onStartFocus}
          onDataChanged={handleRightRailDataChanged}
        />
      </div>

      {/* 交互抽屉：点击任意日期展开的学习时光机快照（里程碑 + 专注时间轴 + 认知卡沉淀） */}
      <DayDetailDrawer
        dateStr={selectedDate}
        dayHint={selectedDayHint}
        onClose={handleCloseDrawer}
        refreshSignal={effectiveRefreshSignal}
        onStartFocus={onStartFocus}
        onDataChanged={handleDrawerDataChanged}
      />
    </div>
  );
}
