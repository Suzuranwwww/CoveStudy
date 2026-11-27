/**
 * 全屏沉浸专注工作台总控组件（FocusWorkbench）。
 *
 * 职责与四态状态机：
 * 1. 状态 1（`setup`）：渲染纯净准备态，支持 15 分钟零负担热身、常用预设与 5~180 分钟自定义时长；
 * 2. 状态 2（`active`）：内置基于 `parseLocalDateTime(started_at)` + `Date.now()` 的防漂移时间戳引擎
 *    与暂停时间锚点（绝不依赖 `setInterval` 递减计数器），切屏/最小化再切回毫秒级精准；
 *    倒计时归零时不弹窗打断，通过 Web Audio 合成柔和风铃提示音（支持右上角一键静音持久化）并平滑转入心流正计时；
 * 3. 状态 3（断线恢复与刷新持久化）：由外部传入后端 `active_session` 直接恢复精确进度或自动呈现心流正计时态；
 * 4. 状态 4（`summary`）：展示后端权威反算的实际专注时长、更新后的今日进度与连续天数及 Phase 2 演进预留槽。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, Minimize2, Volume2, VolumeX } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { useTheme } from '@/context/ThemeContext';
import { FocusActiveView } from '@/components/focus/FocusActiveView';
import { FocusSetupView } from '@/components/focus/FocusSetupView';
import { FocusSummaryView } from '@/components/focus/FocusSummaryView';
import { WindowControls } from '@/components/shell/WindowControls';
import {
  loadFocusSoundMuted,
  playGentleChime,
  saveFocusSoundMuted,
} from '@/components/focus/focusSound';
import { parseLocalDateTime } from '@/components/focus/focusUtils';
import {
  createDragRegionHandlers,
  useDesktopWindow,
} from '@/utils/desktopBridge';
import type { ActiveSessionOut, FocusSessionOut } from '@/types/api';
import '@/components/focus/focus.css';

export type FocusWorkbenchMode = 'setup' | 'active' | 'summary';

/** 当前专注会话所关联的轻量任务上下文（仅用于工作台顶部提示，退出或收工后自动清空）。 */
export interface FocusTaskContext {
  taskId: number | null;
  taskTitle: string;
  goalTitle?: string;
}

interface SessionPauseAnchor {
  /** 绑定会话 ID，确保切换新会话或刷新后状态自动隔离 */
  sessionId: number;
  /** 本会话此前所有已完成暂停区间的累计毫秒数 */
  accumulatedPausedMs: number;
  /** 当前暂停起始时间戳；非暂停时为 `null` */
  pausedAtMs: number | null;
}

export interface FocusWorkbenchProps {
  /** 全屏专注工作台是否处于展开可见状态 */
  open: boolean;
  /** 当前工作台视图阶段：准备态 / 进行态 / 收工回执态 */
  mode: FocusWorkbenchMode;
  /** 当前进行中的会话（来自新启动响应或后端 `homeSummary.active_session` 恢复） */
  session: ActiveSessionOut | null;
  /** 可选当前攻克任务上下文（由首页一键续学或目标行动清单传入） */
  taskContext?: FocusTaskContext | null;
  /** 收工回执态展示的后端权威结算结果 */
  summaryResult: FocusSessionOut | null;
  /** 是否正在请求 `POST /api/focus/start` */
  starting: boolean;
  /** 是否正在请求 `POST /api/focus/{id}/end` */
  ending: boolean;
  /** 内联友好中文错误消息 */
  errorMessage: string | null;
  /** 准备态确认开启专注回调 */
  onConfirmStart: (plannedMins: number) => void;
  /** 进行态结束/收工回调 */
  onEndSession: (sessionId: number, completed: boolean) => void;
  /** 收起回大厅（进行态仅隐藏全屏层不结束会话；准备/回执态则关闭工作台） */
  onMinimize: () => void;
  /** 收工回执态点击「再来一段」切回准备态 */
  onStartAnother: () => void;
  /** 收工回执态保存小结、完成费曼验收或快捷勾完任务后通知外部刷新日历与首页 */
  onDataChanged?: () => void;
}

const CLOCK_SYNC_INTERVAL_MS = 250;

export function FocusWorkbench({
  open,
  mode,
  session,
  taskContext = null,
  summaryResult,
  starting,
  ending,
  errorMessage,
  onConfirmStart,
  onEndSession,
  onMinimize,
  onStartAnother,
  onDataChanged,
}: FocusWorkbenchProps) {
  const { brand, homeSummary } = useApp();
  const { settings } = useTheme();
  const { isFramelessDesktop, startDrag, toggleMaximize } = useDesktopWindow();
  const dragHandlers = createDragRegionHandlers({
    enabled: isFramelessDesktop,
    startDrag,
    toggleMaximize,
  });

  // 到点柔和提示音静音开关（持久化至 localStorage）
  const [soundMuted, setSoundMuted] = useState<boolean>(loadFocusSoundMuted);

  // 本地时间戳刷新锚点（仅驱动 React 读取最新 Date.now()，绝不递减计数）
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // 按 sessionId 隔离的暂停时间锚点（收起回大厅保留，页面刷新后按后端真实起止时间重新计算）
  const [pauseAnchor, setPauseAnchor] = useState<SessionPauseAnchor | null>(null);

  // 记录已完整经历过倒计时态 / 已处理过到点提示音的会话 ID，防止重复响铃或在过期刷新恢复时突兀响铃
  const seenCountdownIdsRef = useRef<Set<number>>(new Set());
  const chimeHandledIdsRef = useRef<Set<number>>(new Set());

  // 后端时间字符串解析失败时的兜底本地发现时间（正常情况下永远不会命中）
  const fallbackStartRef = useRef<{ sessionId: number; ms: number } | null>(null);

  // 切换或清空会话时清理过期的暂停锚点
  useEffect(() => {
    if (!session) {
      setPauseAnchor(null);
      return;
    }
    setPauseAnchor((prev) =>
      prev && prev.sessionId === session.id ? prev : null,
    );
  }, [session]);

  const activePause =
    session && pauseAnchor && pauseAnchor.sessionId === session.id
      ? pauseAnchor
      : null;
  const isPaused = activePause !== null && activePause.pausedAtMs !== null;

  // 基于本地手写解析器解析后端 started_at（杜绝 new Date(str) 时区漂移）
  const parsedStartedAtMs = useMemo(
    () => parseLocalDateTime(session?.started_at),
    [session?.started_at],
  );

  if (session && parsedStartedAtMs === null) {
    if (
      !fallbackStartRef.current ||
      fallbackStartRef.current.sessionId !== session.id
    ) {
      fallbackStartRef.current = { sessionId: session.id, ms: Date.now() };
    }
  }

  // 防漂移实时同步：仅在全屏进行态且未暂停时刷新 Date.now()，并监听切屏/窗口回焦即时校准
  useEffect(() => {
    if (!open || mode !== 'active' || !session || isPaused) {
      return;
    }

    const syncClock = () => {
      setNowMs(Date.now());
    };

    syncClock();
    const intervalId = window.setInterval(syncClock, CLOCK_SYNC_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        syncClock();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', syncClock);

    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', syncClock);
    };
  }, [open, mode, session, isPaused]);

  // 计算防漂移有效专注时长与平滑进度（暂停时冻结在 pausedAtMs，运行时取最新 Date.now() 避免首帧跳变）
  const referenceNowMs =
    isPaused && activePause?.pausedAtMs !== null
      ? activePause.pausedAtMs
      : Math.max(nowMs, Date.now());

  const startedAtMs =
    parsedStartedAtMs ??
    (session && fallbackStartRef.current?.sessionId === session.id
      ? fallbackStartRef.current.ms
      : referenceNowMs);

  const accumulatedPausedMs = activePause?.accumulatedPausedMs ?? 0;
  const wallElapsedMs = session ? Math.max(0, referenceNowMs - startedAtMs) : 0;
  const focusElapsedMs = Math.max(0, wallElapsedMs - accumulatedPausedMs);
  const elapsedSeconds = Math.floor(focusElapsedMs / 1000);

  const plannedMs = session ? Math.max(60_000, session.planned_mins * 60_000) : 1_500_000;
  const plannedSeconds = Math.floor(plannedMs / 1000);
  const progress = Math.min(1, Math.max(0, focusElapsedMs / plannedMs));
  const goalReached = Boolean(session && elapsedSeconds >= plannedSeconds);

  // 到点平滑转入心流正计时：仅在实时跨过归零点时播放一次柔和风铃提示音
  useEffect(() => {
    if (!open || mode !== 'active' || !session) return;

    if (elapsedSeconds < plannedSeconds) {
      seenCountdownIdsRef.current.add(session.id);
      return;
    }

    if (
      seenCountdownIdsRef.current.has(session.id) &&
      !chimeHandledIdsRef.current.has(session.id)
    ) {
      chimeHandledIdsRef.current.add(session.id);
      if (!soundMuted) {
        playGentleChime();
      }
    } else {
      // 刷新或重新打开时若已超过计划时长，静默直接呈现心流延续态，避免突兀响铃
      chimeHandledIdsRef.current.add(session.id);
    }
  }, [open, mode, session, elapsedSeconds, plannedSeconds, soundMuted]);

  const handleToggleMute = useCallback(() => {
    setSoundMuted((prev) => {
      const next = !prev;
      saveFocusSoundMuted(next);
      return next;
    });
  }, []);

  const handleTogglePause = useCallback(() => {
    if (!session) return;
    const now = Date.now();
    setPauseAnchor((prev) => {
      if (!prev || prev.sessionId !== session.id) {
        return {
          sessionId: session.id,
          accumulatedPausedMs: 0,
          pausedAtMs: now,
        };
      }
      if (prev.pausedAtMs === null) {
        return {
          ...prev,
          pausedAtMs: now,
        };
      }
      const deltaPaused = Math.max(0, now - prev.pausedAtMs);
      return {
        sessionId: session.id,
        accumulatedPausedMs: prev.accumulatedPausedMs + deltaPaused,
        pausedAtMs: null,
      };
    });
    setNowMs(now);
  }, [session]);

  const handleEndCurrentSession = useCallback(
    (completed: boolean) => {
      if (!session) return;
      onEndSession(session.id, completed);
    },
    [onEndSession, session],
  );

  // 未展开时不渲染 DOM、不占用事件监听，同时保留本会话内存暂停锚点
  if (!open) {
    return null;
  }

  const defaultFocusMins = settings?.focus.default_mins ?? 25;
  const isActiveFlowMode = mode === 'active' && goalReached && !isPaused;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="沉浸专注工作台"
      className="focus-overlay-enter fixed inset-0 z-[45] flex flex-col overflow-y-auto"
      style={{
        backgroundColor: 'var(--bg-canvas)',
        color: 'var(--text-primary)',
      }}
    >
      {/* 柔和氛围背景光晕层（全部源自主题设计令牌，零硬编码色值） */}
      <div
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 overflow-hidden"
      >
        <div
          className="focus-ambient-orb"
          style={{
            top: '-14%',
            left: '50%',
            width: 'min(680px, 92vw)',
            height: 'min(420px, 55vh)',
            transform: 'translateX(-50%)',
            background: isActiveFlowMode
              ? 'radial-gradient(circle, var(--status-on-soft) 0%, transparent 72%)'
              : 'radial-gradient(circle, var(--accent-soft) 0%, transparent 72%)',
            opacity: isPaused ? 0.5 : 0.9,
          }}
        />
        <div
          className="focus-ambient-orb"
          style={{
            bottom: '-18%',
            right: '8%',
            width: 'min(460px, 75vw)',
            height: 'min(360px, 48vh)',
            background:
              'radial-gradient(circle, var(--warm-wood-soft) 0%, transparent 72%)',
            opacity: isPaused ? 0.35 : 0.65,
          }}
        />
      </div>

      {/* 极简顶部栏：左上角收起/返回 + 中央动态品牌微标 + 右上角静音开关与低存在感窗口控制 */}
      <header
        className={`relative z-10 flex shrink-0 items-center justify-between gap-3 py-4 sm:py-5 ${
          isFramelessDesktop
            ? 'pywebview-drag-region pl-4 pr-3.5 sm:pl-8 sm:pr-4'
            : 'px-4 sm:px-8'
        }`}
        {...dragHandlers}
      >
        <div className="flex flex-1 items-center justify-start">
          <button
            type="button"
            data-no-drag="true"
            onClick={onMinimize}
            title={
              mode === 'active'
                ? '隐藏全屏专注台回到大厅，当前专注会继续在后台计时'
                : '返回学习大厅'
            }
            className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
              boxShadow: 'var(--shadow-xs)',
            }}
          >
            {mode === 'active' ? (
              <>
                <Minimize2 className="h-3.5 w-3.5" strokeWidth={2} />
                <span>收起回大厅</span>
              </>
            ) : (
              <>
                <ChevronLeft className="h-4 w-4" strokeWidth={2} />
                <span>返回大厅</span>
              </>
            )}
          </button>
        </div>

        {/* 动态读取品牌真源（严守 N-04 零硬编码软件名） */}
        <span
          className="hidden shrink-0 truncate text-[length:var(--font-size-xs)] font-medium sm:inline"
          style={{ color: 'var(--text-muted)' }}
        >
          {brand.display_name} · 沉浸专注工作台
        </span>

        {/* 右上角一键静音开关 + 无边框桌面低存在感窗口控制组（专注中途可随时最小化窗口） */}
        <div className="flex min-w-[104px] flex-1 items-center justify-end gap-2">
          {mode !== 'summary' && (
            <button
              type="button"
              data-no-drag="true"
              onClick={(e) => {
                e.currentTarget.blur();
                handleToggleMute();
              }}
              aria-pressed={soundMuted}
              title={
                soundMuted
                  ? '到点提示音已静音，点击开启柔和风铃提示'
                  : '到点将轻播柔和风铃提示音，点击静音'
              }
              className="inline-flex cursor-pointer items-center gap-1.5 px-3 py-2 text-[length:var(--font-size-xs)] font-medium transition-colors duration-150 hover:bg-[var(--bg-hover)]"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: soundMuted
                  ? 'var(--bg-surface-subtle)'
                  : 'var(--bg-surface)',
                border: '1px solid var(--border-subtle)',
                color: soundMuted ? 'var(--text-muted)' : 'var(--text-secondary)',
                boxShadow: 'var(--shadow-xs)',
              }}
            >
              {soundMuted ? (
                <>
                  <VolumeX className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>已静音</span>
                </>
              ) : (
                <>
                  <Volume2
                    className="h-3.5 w-3.5"
                    strokeWidth={2}
                    style={{ color: 'var(--accent)' }}
                  />
                  <span>提示音开</span>
                </>
              )}
            </button>
          )}

          {isFramelessDesktop && (
            <>
              {mode !== 'summary' && (
                <span
                  aria-hidden="true"
                  className="mx-0.5 h-4 w-px shrink-0"
                  style={{ backgroundColor: 'var(--border-subtle)' }}
                />
              )}
              <WindowControls subtle />
            </>
          )}
        </div>
      </header>

      {/* 中央主舞台：根据四态状态机切换准备 / 进行 / 回执视图；收工态顶部对齐 + 子容器 my-auto 防止长内容顶裁 */}
      <main
        className={`focus-summary-scroll relative z-10 flex flex-1 justify-center px-4 pt-2 pb-10 sm:px-8 ${
          mode === 'summary' ? 'items-start' : 'items-center'
        }`}
      >
        {(mode === 'setup' || (mode === 'active' && !session)) && (
          <FocusSetupView
            defaultMins={defaultFocusMins}
            submitting={starting}
            errorMessage={errorMessage}
            onConfirmStart={onConfirmStart}
            onCancel={onMinimize}
          />
        )}

        {mode === 'active' && session && (
          <FocusActiveView
            session={session}
            taskTitle={taskContext?.taskTitle}
            goalTitle={taskContext?.goalTitle}
            elapsedSeconds={elapsedSeconds}
            progress={progress}
            paused={isPaused}
            ending={ending}
            errorMessage={errorMessage}
            onTogglePause={handleTogglePause}
            onEndSession={handleEndCurrentSession}
          />
        )}

        {mode === 'summary' && summaryResult && (
          <FocusSummaryView
            result={summaryResult}
            taskContext={taskContext}
            homeSummary={homeSummary}
            onReturnLobby={onMinimize}
            onStartAnother={onStartAnother}
            onDataChanged={onDataChanged}
          />
        )}
      </main>
    </div>
  );
}
