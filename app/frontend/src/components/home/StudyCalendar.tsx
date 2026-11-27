/**
 * 升级版 42 格交互学习月历组件（StudyCalendar）。
 *
 * 职责：
 * 1. 对接 `GET /api/calendar/month?year=&month=`（支持 1900–2099 年），固定渲染 7 列 × 6 行（周一至周日）42 格；
 * 2. 顶部提供年月大标题 + 弹出式年月直跳 Popover、上下月切换、「回到今天」及法定节假日未收录温和提示；
 * 3. 单日格子完整呈现公历日、今天专属徽记、农历/节日点亮、法定休/调休班角标、SVG 专注完成度进度圆环、
 *    悬停精简预览浮层，以及 Phase 2 里程碑色条渲染槽（无里程碑时不占高，有数据自动点亮）；
 * 4. 点击任意日期高亮选中并触发 `onSelectDate` 打开「单日学习快照抽屉」。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Flag,
  Info,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useTheme } from '@/context/ThemeContext';
import type { CalendarDayOut, CalendarMonthOut } from '@/types/api';
import {
  CALENDAR_MAX_YEAR,
  CALENDAR_MIN_YEAR,
  clampCalendarYear,
  formatChineseFullDate,
  getChineseWeekday,
  getLocalTodayParts,
} from '@/components/home/homeUtils';

export interface StudyCalendarProps {
  /** 当前选中查看明细的日期字符串（`YYYY-MM-DD`），无选中时为 null */
  selectedDate: string | null;
  /** 点击任意日期格时回调，向父组件传出日期字符串与当前格子摘要 */
  onSelectDate: (dateStr: string, dayMeta: CalendarDayOut) => void;
  /** 外部刷新信号（T1.4 专注结束后递增即可静默刷新当前月历数据） */
  refreshSignal?: number;
}

const WEEKDAY_HEADERS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;
const MONTH_LIST = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
const SKELETON_CELLS = Array.from({ length: 42 }, (_, idx) => idx);

interface FocusProgressRingProps {
  /** 目标达成比例 0.0 ~ 1.0 */
  progress: number;
  /** 圆环像素尺寸 */
  size: number;
}

/** 细腻的 SVG 专注完成度圆环（满环 100% 切换达成质感并点亮微勾）。 */
function FocusProgressRing({ progress, size }: FocusProgressRingProps) {
  const isFull = progress >= 1;
  const strokeWidth = 2.4;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  // 只要当日有专注记录（focus_mins > 0），至少显示极小一段可见弧线
  const clamped = Math.max(0.08, Math.min(1, progress));
  const dashOffset = circumference * (1 - clamped);
  const center = size / 2;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      aria-hidden="true"
      className="shrink-0 overflow-visible"
    >
      {/* 满环柔和内底色，强化达成仪式感 */}
      {isFull && (
        <circle
          cx={center}
          cy={center}
          r={radius - 0.8}
          fill="var(--status-on-soft)"
        />
      )}

      {/* 底层轨道环 */}
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke="var(--border-default)"
        strokeWidth={strokeWidth}
        opacity={0.75}
      />

      {/* 进度弧线 */}
      <circle
        cx={center}
        cy={center}
        r={radius}
        fill="none"
        stroke={isFull ? 'var(--status-on)' : 'var(--accent)'}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${center} ${center})`}
        style={{ transition: 'stroke-dashoffset 320ms var(--ease-out)' }}
      />

      {/* 100% 达标精致微勾 */}
      {isFull && (
        <path
          d={`M ${center - 3.2} ${center + 0.2} L ${center - 0.9} ${center + 2.5} L ${center + 3.4} ${center - 2.3}`}
          fill="none"
          stroke="var(--status-on)"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

export function StudyCalendar({
  selectedDate,
  onSelectDate,
  refreshSignal = 0,
}: StudyCalendarProps) {
  const { density, fontScale } = useTheme();
  const today = useMemo(() => getLocalTodayParts(), []);

  const [viewYear, setViewYear] = useState<number>(today.year);
  const [viewMonth, setViewMonth] = useState<number>(today.month);
  const [monthData, setMonthData] = useState<CalendarMonthOut | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  // 年月直跳 Popover 状态
  const [jumpOpen, setJumpOpen] = useState<boolean>(false);
  const [pickerYear, setPickerYear] = useState<number>(today.year);
  const [yearInputText, setYearInputText] = useState<string>(String(today.year));
  const [yearInputHint, setYearInputHint] = useState<string | null>(null);
  const popoverWrapperRef = useRef<HTMLDivElement | null>(null);

  // 悬停预览日期索引（避免同时出现多个浮层）
  const [hoveredDate, setHoveredDate] = useState<string | null>(null);

  // 请求序号防竞态（快速翻月时忽略过期响应）
  const requestSeqRef = useRef<number>(0);

  const fetchMonth = useCallback(
    async (year: number, month: number, silent: boolean) => {
      const seq = ++requestSeqRef.current;
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);

      try {
        const res = await api.getCalendarMonth(year, month);
        if (seq !== requestSeqRef.current) return;
        setMonthData(res);
      } catch (err) {
        if (seq !== requestSeqRef.current) return;
        setError(getFriendlyErrorMessage(err, '月历数据加载失败，请检查本地学习服务后重试'));
      } finally {
        if (seq === requestSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [],
  );

  // 切换年月时加载数据（切换月份展示柔和骨架屏）
  useEffect(() => {
    const isSameLoadedMonth =
      monthData !== null && monthData.year === viewYear && monthData.month === viewMonth;
    void fetchMonth(viewYear, viewMonth, isSameLoadedMonth);
    // 仅在年月或外部刷新信号变化时触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewYear, viewMonth, refreshSignal, fetchMonth]);

  // 打开直跳浮层时同步输入态，并监听外部点击与 ESC 关闭
  useEffect(() => {
    if (!jumpOpen) return;
    setPickerYear(viewYear);
    setYearInputText(String(viewYear));
    setYearInputHint(null);

    const handlePointerDown = (event: MouseEvent) => {
      if (
        popoverWrapperRef.current &&
        !popoverWrapperRef.current.contains(event.target as Node)
      ) {
        setJumpOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setJumpOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [jumpOpen, viewYear]);

  const isAtMinBound = viewYear <= CALENDAR_MIN_YEAR && viewMonth <= 1;
  const isAtMaxBound = viewYear >= CALENDAR_MAX_YEAR && viewMonth >= 12;
  const isViewingCurrentMonth = viewYear === today.year && viewMonth === today.month;

  const handlePrevMonth = () => {
    if (isAtMinBound) return;
    setHoveredDate(null);
    if (viewMonth === 1) {
      setViewYear((y) => Math.max(CALENDAR_MIN_YEAR, y - 1));
      setViewMonth(12);
    } else {
      setViewMonth((m) => m - 1);
    }
  };

  const handleNextMonth = () => {
    if (isAtMaxBound) return;
    setHoveredDate(null);
    if (viewMonth === 12) {
      setViewYear((y) => Math.min(CALENDAR_MAX_YEAR, y + 1));
      setViewMonth(1);
    } else {
      setViewMonth((m) => m + 1);
    }
  };

  const handleBackToToday = () => {
    setHoveredDate(null);
    setJumpOpen(false);
    setViewYear(today.year);
    setViewMonth(today.month);
  };

  const stepPickerYear = (delta: number) => {
    const next = clampCalendarYear(pickerYear + delta);
    setPickerYear(next);
    setYearInputText(String(next));
    setYearInputHint(null);
  };

  const commitYearInput = (): number | null => {
    const parsed = Number(yearInputText.trim());
    if (!Number.isInteger(parsed) || parsed < CALENDAR_MIN_YEAR || parsed > CALENDAR_MAX_YEAR) {
      setYearInputHint(`请输入 ${CALENDAR_MIN_YEAR} 至 ${CALENDAR_MAX_YEAR} 之间的整数年份`);
      return null;
    }
    setPickerYear(parsed);
    setYearInputHint(null);
    return parsed;
  };

  const handleSelectJumpMonth = (month: number) => {
    const validYear = commitYearInput();
    if (validYear === null) return;
    setHoveredDate(null);
    setViewYear(validYear);
    setViewMonth(month);
    setJumpOpen(false);
  };

  // 本月活跃统计（仅统计本月格子，用于顶部轻摘要）
  const monthActiveStats = useMemo(() => {
    if (!monthData) return null;
    let activeDays = 0;
    let totalMins = 0;
    for (const day of monthData.days) {
      if (day.in_current_month && day.focus_mins > 0) {
        activeDays += 1;
        totalMins += day.focus_mins;
      }
    }
    return { activeDays, totalMins };
  }, [monthData]);

  const isCompact = density === 'compact';
  const isLargeFont = fontScale === 'large';
  const cellMinHeight = isLargeFont
    ? isCompact
      ? '68px'
      : '84px'
    : isCompact
      ? '60px'
      : '74px';
  const showSkeleton = loading && (!monthData || monthData.year !== viewYear || monthData.month !== viewMonth);

  return (
    <section
      aria-label="学习时光机月历"
      className="surface-card flex min-w-0 flex-col"
      style={{
        padding: 'var(--space-card)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      {/* 顶部控制条：年月直跳 + 节假日收录提示 + 回到今天 + 上下月 */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* 年月大标题 + 直跳 Popover 容器 */}
          <div ref={popoverWrapperRef} className="relative">
            <button
              type="button"
              onClick={() => setJumpOpen((open) => !open)}
              aria-expanded={jumpOpen}
              aria-haspopup="dialog"
              className="group flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap px-2.5 py-1.5 transition-colors hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: jumpOpen ? 'var(--bg-hover)' : 'transparent',
                color: 'var(--text-primary)',
              }}
              title="点击快速跳转任意年月（1900–2099）"
            >
              <Calendar
                className="h-4.5 w-4.5 shrink-0"
                style={{ color: 'var(--accent)' }}
                strokeWidth={1.9}
              />
              <span
                className="font-semibold tracking-tight"
                style={{ fontSize: 'var(--font-size-title)' }}
              >
                {viewYear}年 {viewMonth}月
              </span>
              <ChevronDown
                className="h-4 w-4 shrink-0 transition-transform duration-150"
                style={{
                  color: 'var(--text-muted)',
                  transform: jumpOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                }}
                strokeWidth={2}
              />
            </button>

            {/* 年月直跳 Popover */}
            {jumpOpen && (
              <div
                role="dialog"
                aria-label="快速跳转年月"
                className="home-popover-enter absolute left-0 top-full z-40 mt-2 w-[276px] p-3.5"
                style={{
                  borderRadius: 'var(--radius-lg)',
                  backgroundColor: 'var(--bg-surface-elevated)',
                  border: '1px solid var(--border-default)',
                  boxShadow: 'var(--shadow-lg)',
                }}
              >
                {/* 年份步进与手输行 */}
                <div className="flex items-center justify-between gap-1">
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => stepPickerYear(-10)}
                      disabled={pickerYear <= CALENDAR_MIN_YEAR}
                      aria-label="减少 10 年"
                      title="前 10 年"
                      className="flex h-7 w-7 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                      style={{ borderRadius: 'var(--radius-xs)', color: 'var(--text-secondary)' }}
                    >
                      <ChevronsLeft className="h-3.5 w-3.5" strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      onClick={() => stepPickerYear(-1)}
                      disabled={pickerYear <= CALENDAR_MIN_YEAR}
                      aria-label="减少 1 年"
                      title="上一年"
                      className="flex h-7 w-7 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                      style={{ borderRadius: 'var(--radius-xs)', color: 'var(--text-secondary)' }}
                    >
                      <ChevronLeft className="h-3.5 w-3.5" strokeWidth={2} />
                    </button>
                  </div>

                  <div className="flex items-center gap-1">
                    <input
                      type="number"
                      min={CALENDAR_MIN_YEAR}
                      max={CALENDAR_MAX_YEAR}
                      value={yearInputText}
                      onChange={(e) => {
                        setYearInputText(e.target.value);
                        setYearInputHint(null);
                        const num = Number(e.target.value);
                        if (
                          Number.isInteger(num) &&
                          num >= CALENDAR_MIN_YEAR &&
                          num <= CALENDAR_MAX_YEAR
                        ) {
                          setPickerYear(num);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleSelectJumpMonth(viewMonth);
                        }
                      }}
                      aria-label="输入年份"
                      className="w-[74px] px-2 py-1 text-center font-[family-name:var(--font-mono)] text-[length:var(--font-size-sm)] font-semibold outline-none"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: 'var(--bg-surface-subtle)',
                        border: '1px solid var(--border-default)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <span
                      className="text-[length:var(--font-size-xs)]"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      年
                    </span>
                  </div>

                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => stepPickerYear(1)}
                      disabled={pickerYear >= CALENDAR_MAX_YEAR}
                      aria-label="增加 1 年"
                      title="下一年"
                      className="flex h-7 w-7 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                      style={{ borderRadius: 'var(--radius-xs)', color: 'var(--text-secondary)' }}
                    >
                      <ChevronRight className="h-3.5 w-3.5" strokeWidth={2} />
                    </button>
                    <button
                      type="button"
                      onClick={() => stepPickerYear(10)}
                      disabled={pickerYear >= CALENDAR_MAX_YEAR}
                      aria-label="增加 10 年"
                      title="后 10 年"
                      className="flex h-7 w-7 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                      style={{ borderRadius: 'var(--radius-xs)', color: 'var(--text-secondary)' }}
                    >
                      <ChevronsRight className="h-3.5 w-3.5" strokeWidth={2} />
                    </button>
                  </div>
                </div>

                {yearInputHint && (
                  <p
                    className="mt-1.5 mb-0 text-center text-[length:var(--font-size-xs)]"
                    style={{ color: 'var(--status-bad)' }}
                  >
                    {yearInputHint}
                  </p>
                )}

                {/* 12 个月份选择网格 */}
                <div className="mt-3 grid grid-cols-4 gap-1.5">
                  {MONTH_LIST.map((m) => {
                    const isActive = pickerYear === viewYear && m === viewMonth;
                    const isRealTodayMonth = pickerYear === today.year && m === today.month;
                    return (
                      <button
                        key={m}
                        type="button"
                        onClick={() => handleSelectJumpMonth(m)}
                        className="relative flex h-8 cursor-pointer items-center justify-center whitespace-nowrap text-[length:var(--font-size-xs)] font-medium transition-colors"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: isActive
                            ? 'var(--accent)'
                            : 'var(--bg-surface-subtle)',
                          color: isActive ? 'var(--text-on-accent)' : 'var(--text-primary)',
                          border: isRealTodayMonth && !isActive
                            ? '1px solid var(--accent-border)'
                            : '1px solid transparent',
                        }}
                      >
                        <span>{m}月</span>
                        {isRealTodayMonth && !isActive && (
                          <span
                            aria-hidden="true"
                            className="absolute right-1.5 top-1.5 h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--accent)' }}
                          />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* 浮层底部快捷回到本月 */}
                <div
                  className="mt-3 flex items-center justify-between pt-2.5 text-[length:var(--font-size-xs)]"
                  style={{ borderTop: '1px solid var(--border-subtle)' }}
                >
                  <span style={{ color: 'var(--text-muted)' }}>
                    支持 {CALENDAR_MIN_YEAR}–{CALENDAR_MAX_YEAR}
                  </span>
                  <button
                    type="button"
                    onClick={handleBackToToday}
                    className="shrink-0 cursor-pointer whitespace-nowrap font-medium transition-opacity hover:opacity-80"
                    style={{ color: 'var(--accent)' }}
                  >
                    跳回本月
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* 本月轻量专注摘要（无记录时不干扰） */}
          {monthActiveStats && monthActiveStats.activeDays > 0 && !showSkeleton && (
            <span
              className="hidden items-center gap-1 rounded-full px-2.5 py-0.5 text-[length:var(--font-size-xs)] sm:inline-flex"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              <span>本月专注</span>
              <strong
                className="font-[family-name:var(--font-mono)] font-semibold"
                style={{ color: 'var(--text-primary)' }}
              >
                {monthActiveStats.activeDays}
              </strong>
              <span>天 ·</span>
              <strong
                className="font-[family-name:var(--font-mono)] font-semibold"
                style={{ color: 'var(--accent)' }}
              >
                {monthActiveStats.totalMins}
              </strong>
              <span>分钟</span>
            </span>
          )}

          {/* 法定节假日未收录温和提示 */}
          {monthData && !monthData.holiday_covered && !showSkeleton && (
            <span
              className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[length:var(--font-size-xs)]"
              style={{
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-muted)',
              }}
            >
              <Info className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} />
              <span>该年份法定节假日暂未收录</span>
            </span>
          )}
        </div>

        {/* 右侧操作组：回到今天 + 上一月 / 下一月 */}
        <div className="flex items-center gap-2">
          {refreshing && (
            <RefreshCw
              className="h-3.5 w-3.5 animate-spin"
              style={{ color: 'var(--text-muted)' }}
              aria-label="正在更新月历数据"
            />
          )}

          <button
            type="button"
            onClick={handleBackToToday}
            className="shrink-0 cursor-pointer whitespace-nowrap px-3 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              height: 'calc(var(--control-height) - 4px)',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: isViewingCurrentMonth
                ? 'var(--bg-surface-subtle)'
                : 'var(--accent-soft)',
              border: `1px solid ${isViewingCurrentMonth ? 'var(--border-subtle)' : 'var(--accent-border)'}`,
              color: isViewingCurrentMonth ? 'var(--text-secondary)' : 'var(--accent)',
            }}
          >
            回到今天
          </button>

          <div
            className="flex items-center overflow-hidden"
            style={{
              height: 'calc(var(--control-height) - 4px)',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              onClick={handlePrevMonth}
              disabled={isAtMinBound}
              aria-label="上一月"
              title="上一月"
              className="flex h-full w-8 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={2} />
            </button>
            <span
              aria-hidden="true"
              className="h-4 w-px"
              style={{ backgroundColor: 'var(--border-subtle)' }}
            />
            <button
              type="button"
              onClick={handleNextMonth}
              disabled={isAtMaxBound}
              aria-label="下一月"
              title="下一月"
              className="flex h-full w-8 cursor-pointer items-center justify-center transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              style={{ color: 'var(--text-secondary)' }}
            >
              <ChevronRight className="h-4 w-4" strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>

      {/* 星期表头（周一至周日） */}
      <div className="mb-2 grid grid-cols-7 gap-1.5">
        {WEEKDAY_HEADERS.map((label, idx) => {
          const isWeekendCol = idx >= 5;
          return (
            <div
              key={label}
              className="py-1 text-center text-[length:var(--font-size-xs)] font-medium"
              style={{
                color: isWeekendCol ? 'var(--warm-wood)' : 'var(--text-muted)',
              }}
            >
              {label}
            </div>
          );
        })}
      </div>

      {/* 主体：错误重试态 / 42 格柔和骨架屏 / 42 格真实月历 */}
      {error && !monthData ? (
        <div
          className="flex flex-col items-center justify-center gap-3 px-6 py-14 text-center"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--bg-surface-subtle)',
            border: '1px solid var(--border-subtle)',
          }}
        >
          <span
            className="flex h-10 w-10 items-center justify-center rounded-full"
            style={{
              backgroundColor: 'var(--status-bad-soft)',
              color: 'var(--status-bad)',
            }}
          >
            <AlertCircle className="h-5 w-5" strokeWidth={1.9} />
          </span>
          <div>
            <p
              className="m-0 text-[length:var(--font-size-sm)] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              学习月历暂时无法加载
            </p>
            <p
              className="mt-1 mb-0 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              {error}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void fetchMonth(viewYear, viewMonth, false)}
            className="mt-1 flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-opacity hover:opacity-85"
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
      ) : showSkeleton ? (
        <div
          className="grid grid-cols-7 gap-1.5"
          aria-busy="true"
          aria-label="正在加载学习月历"
        >
          {SKELETON_CELLS.map((idx) => (
            <div
              key={idx}
              className="home-skeleton-pulse flex flex-col justify-between p-2"
              style={{
                minHeight: cellMinHeight,
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div
                className="h-3.5 w-6 rounded"
                style={{ backgroundColor: 'var(--border-subtle)' }}
              />
              <div
                className="h-2.5 w-9 rounded"
                style={{ backgroundColor: 'var(--border-subtle)' }}
              />
            </div>
          ))}
        </div>
      ) : (
        <>
          {/* 如果有旧月历数据但最新静默刷新出错，在顶部轻提示不破坏现有网格 */}
          {error && (
            <div
              className="mb-2.5 flex items-center justify-between gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--status-off-soft)',
                border: '1px solid var(--status-off-border)',
                color: 'var(--status-off)',
              }}
            >
              <span className="truncate">{error}</span>
              <button
                type="button"
                onClick={() => void fetchMonth(viewYear, viewMonth, true)}
                className="shrink-0 cursor-pointer whitespace-nowrap font-medium underline underline-offset-2"
              >
                重试
              </button>
            </div>
          )}

          {/* 固定 7 × 6 = 42 格交互日历主体 */}
          <div className="grid grid-cols-7 gap-1.5">
            {(monthData?.days ?? []).map((day, index) => {
              const row = Math.floor(index / 7);
              const col = index % 7;
              const isSelected = selectedDate === day.date;
              const isHovered = hoveredDate === day.date;
              const hasFocus = day.focus_mins > 0;
              const hasMilestones = day.milestones.length > 0;
              const reflectionCount = day.reflection_count ?? 0;
              const hasReflections = reflectionCount > 0;

              // 按行列动态确定悬停浮层方向与水平对齐，避免贴边裁切
              const tooltipBelow = row <= 1;
              const tooltipAlignClass =
                col <= 1
                  ? 'left-0'
                  : col >= 5
                    ? 'right-0'
                    : 'left-1/2 -translate-x-1/2';

              // 单元格表面与边框配色（严格走 themes.css 变量）
              let cellBg = 'var(--bg-surface)';
              if (isSelected) {
                cellBg = 'var(--bg-active)';
              } else if (day.is_today) {
                cellBg = 'var(--accent-soft)';
              } else if (!day.in_current_month) {
                cellBg = 'color-mix(in srgb, var(--bg-surface-subtle) 45%, transparent)';
              } else if (day.is_weekend) {
                cellBg = 'color-mix(in srgb, var(--bg-surface-subtle) 62%, var(--bg-surface))';
              }

              let cellBorder = 'var(--border-subtle)';
              if (isSelected || day.is_today) {
                cellBorder = 'var(--accent)';
              } else if (isHovered) {
                cellBorder = 'var(--border-strong)';
              }

              const holidayBadge =
                day.holiday_type === 'off'
                  ? {
                      text: '休',
                      color: 'var(--holiday-off)',
                      bg: 'var(--holiday-off-soft)',
                    }
                  : day.holiday_type === 'work'
                    ? {
                        text: '班',
                        color: 'var(--holiday-work)',
                        bg: 'var(--holiday-work-soft)',
                      }
                    : null;

              const progressPct = Math.round(day.goal_progress * 100);
              const ariaSummary = [
                formatChineseFullDate(day.date),
                getChineseWeekday(day.date),
                day.lunar_label ? `农历${day.lunar_label}` : '',
                day.holiday_name
                  ? `${day.holiday_name}${day.holiday_type === 'off' ? '（法定休）' : day.holiday_type === 'work' ? '（调休班）' : ''}`
                  : '',
                hasFocus ? `已专注 ${day.focus_mins} 分钟，完成 ${day.completed_sessions} 段` : '暂无专注记录',
                hasReflections ? `已沉淀 ${reflectionCount} 条学习认知小结` : '',
                hasMilestones
                  ? `目标里程碑：${day.milestones.map((m) => m.title).join('、')}`
                  : '',
              ]
                .filter(Boolean)
                .join('，');

              return (
                <div
                  key={day.date}
                  className="relative"
                  style={{ zIndex: isHovered ? 30 : isSelected ? 10 : 1 }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setHoveredDate(null);
                      onSelectDate(day.date, day);
                    }}
                    onMouseEnter={() => setHoveredDate(day.date)}
                    onMouseLeave={() =>
                      setHoveredDate((prev) => (prev === day.date ? null : prev))
                    }
                    onFocus={() => setHoveredDate(day.date)}
                    onBlur={() =>
                      setHoveredDate((prev) => (prev === day.date ? null : prev))
                    }
                    aria-label={ariaSummary}
                    aria-pressed={isSelected}
                    className="calendar-cell flex w-full cursor-pointer flex-col justify-between text-left"
                    style={{
                      minHeight: cellMinHeight,
                      padding: isCompact ? '6px 7px' : '8px 9px',
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: cellBg,
                      border: `${day.is_today || isSelected ? '1.5px' : '1px'} solid ${cellBorder}`,
                      boxShadow: isSelected
                        ? '0 0 0 2px var(--accent-ring)'
                        : day.is_today
                          ? 'var(--shadow-xs)'
                          : 'none',
                      opacity: day.in_current_month ? 1 : isHovered || isSelected ? 0.82 : 0.44,
                    }}
                  >
                    {/* 第一行：公历日 + 今天徽记（左） | 法定节假日休/班角标（右） */}
                    <div className="flex w-full items-start justify-between gap-1">
                      <div className="flex min-w-0 items-center gap-1">
                        <span
                          className="shrink-0 font-[family-name:var(--font-mono)] leading-none"
                          style={{
                            fontSize: isLargeFont
                              ? isCompact
                                ? '14.5px'
                                : '16px'
                              : isCompact
                                ? '13px'
                                : '14.5px',
                            fontWeight: day.is_today || isSelected ? 700 : 600,
                            color: day.is_today
                              ? 'var(--accent)'
                              : day.is_weekend && day.in_current_month
                                ? 'var(--text-secondary)'
                                : 'var(--text-primary)',
                          }}
                        >
                          {day.day}
                        </span>
                        {day.is_today && (
                          <span
                            className="inline-flex h-4 shrink-0 items-center whitespace-nowrap px-1 text-[10px] font-semibold leading-none"
                            style={{
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: 'var(--accent)',
                              color: 'var(--text-on-accent)',
                            }}
                          >
                            今
                          </span>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {hasReflections && (
                          <span
                            className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full"
                            style={{
                              backgroundColor: 'var(--warm-wood-soft)',
                              color: 'var(--warm-wood)',
                            }}
                            title={`当天沉淀了 ${reflectionCount} 条学习认知小结`}
                          >
                            <Sparkles className="h-2.5 w-2.5" strokeWidth={2.2} />
                          </span>
                        )}

                        {holidayBadge && (
                          <span
                            className="inline-flex h-4 shrink-0 items-center justify-center whitespace-nowrap px-1 text-[10px] font-semibold leading-none"
                            style={{
                              borderRadius: 'var(--radius-xs)',
                              backgroundColor: holidayBadge.bg,
                              color: holidayBadge.color,
                            }}
                          >
                            {holidayBadge.text}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* 第二行：农历/节日（左） | SVG 专注进度圆环与时长（右） */}
                    <div className="mt-1.5 flex w-full items-end justify-between gap-1">
                      <span
                        className="min-w-0 truncate leading-tight"
                        style={{
                          fontSize: 'var(--font-size-xs)',
                          fontWeight: day.is_festival ? 600 : 400,
                          color: day.is_festival
                            ? 'var(--warm-wood)'
                            : day.is_today
                              ? 'var(--text-secondary)'
                              : 'var(--text-muted)',
                        }}
                      >
                        {day.lunar_label}
                      </span>

                      {hasFocus && (
                        <div className="flex shrink-0 items-center gap-1">
                          <span
                            className="hidden whitespace-nowrap font-[family-name:var(--font-mono)] text-[10.5px] font-medium leading-none sm:inline"
                            style={{
                              color:
                                day.goal_progress >= 1
                                  ? 'var(--status-on)'
                                  : 'var(--text-secondary)',
                            }}
                          >
                            {day.focus_mins}m
                          </span>
                          <FocusProgressRing
                            progress={day.goal_progress}
                            size={isCompact ? 18 : 20}
                          />
                        </div>
                      )}
                    </div>

                    {/* 底部预留：Phase 2 里程碑色条渲染槽（为空时不占任何高度） */}
                    {hasMilestones && (
                      <div className="mt-1.5 flex w-full items-center gap-1">
                        {day.milestones.slice(0, 3).map((ms) => (
                          <span
                            key={ms.id}
                            className="h-[3px] flex-1 rounded-full"
                            style={{
                              backgroundColor: ms.color || 'var(--accent)',
                            }}
                            title={ms.title}
                          />
                        ))}
                      </div>
                    )}
                  </button>

                  {/* 精简悬停预览 Tooltip */}
                  {isHovered && (
                    <div
                      role="tooltip"
                      className={`home-popover-enter pointer-events-none absolute z-40 p-2.5 ${
                        isLargeFont ? 'w-[244px]' : 'w-[216px]'
                      } ${tooltipAlignClass} ${
                        tooltipBelow ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
                      }`}
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--bg-surface-elevated)',
                        border: '1px solid var(--border-default)',
                        boxShadow: 'var(--shadow-md)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className="text-[length:var(--font-size-xs)] font-semibold"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {formatChineseFullDate(day.date)}
                        </span>
                        <span
                          className="text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {getChineseWeekday(day.date)}
                        </span>
                      </div>

                      <div
                        className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]"
                        style={{ color: 'var(--text-secondary)' }}
                      >
                        <span>农历 {day.lunar_label}</span>
                        {day.holiday_name && (
                          <span
                            className="rounded px-1.5 py-0.5 text-[10.5px] font-medium"
                            style={{
                              backgroundColor:
                                day.holiday_type === 'off'
                                  ? 'var(--holiday-off-soft)'
                                  : day.holiday_type === 'work'
                                    ? 'var(--holiday-work-soft)'
                                    : 'var(--warm-wood-soft)',
                              color:
                                day.holiday_type === 'off'
                                  ? 'var(--holiday-off)'
                                  : day.holiday_type === 'work'
                                    ? 'var(--holiday-work)'
                                    : 'var(--warm-wood)',
                            }}
                          >
                            {day.holiday_name}
                            {day.holiday_type === 'off'
                              ? ' · 休'
                              : day.holiday_type === 'work'
                                ? ' · 班'
                                : ''}
                          </span>
                        )}
                      </div>

                      <div
                        className="mt-2 pt-1.5 text-[11px]"
                        style={{ borderTop: '1px solid var(--border-subtle)' }}
                      >
                        {hasFocus ? (
                          <div className="flex items-center justify-between">
                            <span style={{ color: 'var(--text-primary)' }}>
                              专注{' '}
                              <strong className="font-[family-name:var(--font-mono)]">
                                {day.focus_mins}
                              </strong>{' '}
                              分钟 · {day.completed_sessions} 段
                            </span>
                            <span
                              className="font-[family-name:var(--font-mono)] font-semibold"
                              style={{
                                color:
                                  day.goal_progress >= 1
                                    ? 'var(--status-on)'
                                    : 'var(--accent)',
                              }}
                            >
                              {progressPct}%
                            </span>
                          </div>
                        ) : (
                          <span style={{ color: 'var(--text-muted)' }}>
                            暂无专注记录 · 点击查看单日快照
                          </span>
                        )}
                      </div>

                      {hasReflections && (
                        <div
                          className="mt-1.5 flex items-center gap-1.5 pt-1.5 text-[11px]"
                          style={{
                            borderTop: '1px solid var(--border-subtle)',
                            color: 'var(--warm-wood)',
                          }}
                        >
                          <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
                          <span>已沉淀 {reflectionCount} 条学习认知小结</span>
                        </div>
                      )}

                      {hasMilestones && (
                        <div
                          className="mt-1.5 flex flex-col gap-1 pt-1.5"
                          style={{ borderTop: '1px solid var(--border-subtle)' }}
                        >
                          <div
                            className="inline-flex items-center gap-1 text-[10.5px] font-medium"
                            style={{ color: 'var(--text-muted)' }}
                          >
                            <Flag className="h-2.5 w-2.5" strokeWidth={2} />
                            <span>目标里程碑</span>
                          </div>
                          {day.milestones.map((ms) => (
                            <div
                              key={ms.id}
                              className="flex items-center gap-1.5 text-[11px]"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: ms.color || 'var(--accent)' }}
                              />
                              <span className="truncate">{ms.title}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* 底部极简图例条 */}
      <div
        className="mt-3.5 flex flex-wrap items-center justify-between gap-2 pt-3 text-[length:var(--font-size-xs)]"
        style={{
          borderTop: '1px solid var(--border-subtle)',
          color: 'var(--text-muted)',
        }}
      >
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <FocusProgressRing progress={0.62} size={14} />
            <span>专注进度</span>
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <FocusProgressRing progress={1} size={14} />
            <span>达成今日目标</span>
          </span>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
            <span
              aria-hidden="true"
              className="h-[3px] w-4 rounded-full"
              style={{ backgroundColor: 'var(--accent)' }}
            />
            <span>目标里程碑</span>
          </span>
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span
              aria-hidden="true"
              className="inline-flex h-3.5 w-3.5 items-center justify-center rounded-full"
              style={{
                backgroundColor: 'var(--warm-wood-soft)',
                color: 'var(--warm-wood)',
              }}
            >
              <Sparkles className="h-2.5 w-2.5" strokeWidth={2.2} />
            </span>
            <span>认知小结</span>
          </span>
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span
              className="inline-flex h-4 items-center px-1 text-[10px] font-semibold"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--holiday-off-soft)',
                color: 'var(--holiday-off)',
              }}
            >
              休
            </span>
            <span
              className="inline-flex h-4 items-center px-1 text-[10px] font-semibold"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--holiday-work-soft)',
                color: 'var(--holiday-work)',
              }}
            >
              班
            </span>
            <span>法定节假日</span>
          </span>
        </div>

        <span className="whitespace-nowrap">点击任意日期查看学习快照</span>
      </div>
    </section>
  );
}
