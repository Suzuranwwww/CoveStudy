/**
 * 沉浸专注工作台 —— 状态 2：沉浸进行态（FocusActiveView）。
 *
 * 覆盖三种流畅子状态：`countdown`（倒计时）/ `paused`（暂停休整）/ `flow`（到点无缝转心流正计时）：
 * - 居中呈现 260×260 `FocusRing` 进度圆环与清晰阶段文案；
 * - 暂停/继续支持 `Space` 快捷切换，暂停时附带诚实低调的后端权威结算提示（遵循 T-06）；
 * - 达标进入心流正计时态后，主按钮直接高亮「完成并收工」调用 `completed: true`；
 * - 未满计划时长点击「提前结束」时，在工作台内优雅展开轻量确认条防误触，确认后调用 `completed: false`；
 * - 进行态严禁按 `Esc` 直接退出，防误按打断专注。
 */

import { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Loader2,
  Pause,
  Play,
  Sparkles,
  Square,
  Target,
} from 'lucide-react';
import { FocusRing, type FocusRingPhase } from '@/components/focus/FocusRing';
import { extractHHMM, formatElapsedChinese } from '@/components/focus/focusUtils';
import type { ActiveSessionOut } from '@/types/api';

export interface FocusActiveViewProps {
  /** 当前正在进行的专注会话 */
  session: ActiveSessionOut;
  /** 可选当前正在攻克的任务标题 */
  taskTitle?: string;
  /** 可选所属学习目标名称 */
  goalTitle?: string;
  /** 本次有效已专注总秒数（基于 started_at + Date.now() 防漂移计算） */
  elapsedSeconds: number;
  /** 精确进度 0.0 ~ 1.0（毫秒级平滑） */
  progress: number;
  /** 是否处于暂停态 */
  paused: boolean;
  /** 是否正在向后端提交结束请求 */
  ending: boolean;
  /** 结束请求失败时的中文提示 */
  errorMessage: string | null;
  /** 切换暂停 / 继续 */
  onTogglePause: () => void;
  /** 结束专注会话（`completed: true` 为计划达成收工，`false` 为提前结束） */
  onEndSession: (completed: boolean) => void;
}

export function FocusActiveView({
  session,
  taskTitle,
  goalTitle,
  elapsedSeconds,
  progress,
  paused,
  ending,
  errorMessage,
  onTogglePause,
  onEndSession,
}: FocusActiveViewProps) {
  const [confirmEarlyEnd, setConfirmEarlyEnd] = useState<boolean>(false);

  const plannedSeconds = Math.max(60, session.planned_mins * 60);
  const goalReached = elapsedSeconds >= plannedSeconds;
  const remainingSeconds = Math.max(0, plannedSeconds - elapsedSeconds);
  const overtimeSeconds = Math.max(0, elapsedSeconds - plannedSeconds);

  const ringPhase: FocusRingPhase = paused
    ? 'paused'
    : goalReached
      ? 'flow'
      : 'countdown';

  // 如果用户原本打开了提前结束确认条，期间恰好自然达标进入心流，自动收起确认条
  useEffect(() => {
    if (goalReached && confirmEarlyEnd) {
      setConfirmEarlyEnd(false);
    }
  }, [goalReached, confirmEarlyEnd]);

  // 键盘控制：Space 切换暂停/继续；禁用 Esc 防止误按关闭工作台
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (event.code === 'Space' || event.key === ' ') {
        const target = event.target as HTMLElement | null;
        if (
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target?.isContentEditable
        ) {
          return;
        }
        // 打开提前结束确认条或提交中时禁用 Space，避免误操作
        if (ending || confirmEarlyEnd) return;

        event.preventDefault();
        onTogglePause();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [confirmEarlyEnd, ending, onTogglePause]);

  const startHHMM = extractHHMM(session.started_at);
  const progressPercent = Math.min(100, Math.round(progress * 100));
  const trimmedTaskTitle = taskTitle?.trim() ?? '';
  const trimmedGoalTitle = goalTitle?.trim() ?? '';

  return (
    <div className="focus-card-enter mx-auto flex w-full max-w-[560px] flex-col items-center text-center">
      {/* 可选：当前正在攻克的微行动轻徽标（退出或收工后自动清空） */}
      {trimmedTaskTitle && (
        <div
          className="mb-3 inline-flex max-w-full items-center gap-2 rounded-full px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-medium"
          style={{
            backgroundColor: 'var(--accent-soft)',
            border: '1px solid var(--accent-border)',
            color: 'var(--text-primary)',
            boxShadow: 'var(--shadow-xs)',
          }}
          title={
            trimmedGoalTitle
              ? `${trimmedGoalTitle} · ${trimmedTaskTitle}`
              : trimmedTaskTitle
          }
        >
          <Target
            className="h-3.5 w-3.5 shrink-0"
            strokeWidth={2}
            style={{ color: 'var(--accent)' }}
          />
          {trimmedGoalTitle && (
            <>
              <span
                className="hidden max-w-[120px] shrink-0 truncate sm:inline"
                style={{ color: 'var(--text-secondary)' }}
              >
                {trimmedGoalTitle}
              </span>
              <span className="hidden sm:inline" style={{ color: 'var(--accent-border)' }}>
                ·
              </span>
            </>
          )}
          <span className="min-w-0 max-w-[300px] truncate">{trimmedTaskTitle}</span>
        </div>
      )}

      {/* 顶部低调元信息胶囊 */}
      <div
        className="mb-7 inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[length:var(--font-size-xs)]"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border-subtle)',
          color: 'var(--text-secondary)',
          boxShadow: 'var(--shadow-xs)',
        }}
      >
        <Clock className="h-3.5 w-3.5 shrink-0" strokeWidth={1.9} style={{ color: 'var(--text-muted)' }} />
        <span className="focus-tabular-nums">始于 {startHHMM}</span>
        <span style={{ color: 'var(--border-strong)' }}>·</span>
        <span className="focus-tabular-nums">计划 {session.planned_mins} 分钟</span>
        {!goalReached && (
          <>
            <span style={{ color: 'var(--border-strong)' }}>·</span>
            <span className="focus-tabular-nums" style={{ color: 'var(--accent)' }}>
              {progressPercent}%
            </span>
          </>
        )}
      </div>

      {/* 视觉核心：260×260 双层 SVG 环形进度表盘 */}
      <FocusRing
        phase={ringPhase}
        goalReached={goalReached}
        plannedMins={session.planned_mins}
        progress={progress}
        remainingSeconds={remainingSeconds}
        overtimeSeconds={overtimeSeconds}
        elapsedSeconds={elapsedSeconds}
      />

      {/* 阶段状态说明区（温和克制，不制造压迫感） */}
      <div className="mt-7 min-h-[60px] max-w-[440px] px-2">
        {goalReached && !paused ? (
          <div className="flex flex-col items-center gap-1.5">
            <div
              className="inline-flex items-center gap-1.5 text-[15px] font-semibold"
              style={{ color: 'var(--status-on)' }}
            >
              <Sparkles className="h-4 w-4" strokeWidth={2} />
              <span>已达成目标 · 心流延续中</span>
            </div>
            <p
              className="focus-tabular-nums m-0 text-[length:var(--font-size-sm)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              本次累计已专注 {formatElapsedChinese(elapsedSeconds)}，可以继续沉浸或随时收工
            </p>
          </div>
        ) : paused ? (
          <div className="flex flex-col items-center gap-1.5">
            <p
              className="m-0 text-[15px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {goalReached
                ? '已达成计划目标 · 当前暂停休整'
                : '呼吸片刻，准备好随时继续'}
            </p>
            <p
              className="m-0 text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-muted)' }}
            >
              提示：为保证专注记录真实可信，收工时后端将按本次实际起止时段结算时长
            </p>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-1.5">
            <p
              className="m-0 text-[15px] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              只管往前走，到点后会自动无缝转入心流正计时
            </p>
            <p
              className="focus-tabular-nums m-0 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--text-muted)' }}
            >
              当前已专注 {formatElapsedChinese(elapsedSeconds)}
            </p>
          </div>
        )}
      </div>

      {/* 结束接口报错内联提示 */}
      {errorMessage && (
        <div
          role="alert"
          className="mt-4 flex w-full max-w-[440px] items-start gap-2.5 px-3.5 py-2.5 text-left text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--status-bad-soft)',
            border: '1px solid var(--status-bad-border)',
            color: 'var(--status-bad)',
          }}
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
          <span className="leading-relaxed">{errorMessage}</span>
        </div>
      )}

      {/* 核心控制栏 */}
      <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
        {/* 暂停 / 继续按钮 */}
        <button
          type="button"
          disabled={ending}
          onClick={(e) => {
            e.currentTarget.blur();
            onTogglePause();
          }}
          className="inline-flex min-w-[136px] cursor-pointer items-center justify-center gap-2 px-5 py-3 text-[length:var(--font-size-base)] font-medium transition-all duration-150 hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-55"
          style={{
            borderRadius: 'var(--radius-pill)',
            backgroundColor: paused ? 'var(--accent-soft)' : 'var(--bg-surface)',
            border: paused
              ? '1px solid var(--accent-border)'
              : '1px solid var(--border-default)',
            color: paused ? 'var(--accent)' : 'var(--text-primary)',
            boxShadow: 'var(--shadow-xs)',
          }}
        >
          {paused ? (
            <>
              <Play className="h-4 w-4 fill-current" strokeWidth={2} />
              <span>继续专注</span>
            </>
          ) : (
            <>
              <Pause className="h-4 w-4" strokeWidth={2} />
              <span>暂停</span>
            </>
          )}
        </button>

        {/* 结束 / 收工按钮：达标时主色高亮「完成并收工」，未达标时轻量「提前结束」触发防误触确认条 */}
        {goalReached ? (
          <button
            type="button"
            disabled={ending}
            onClick={() => onEndSession(true)}
            className="inline-flex min-w-[164px] cursor-pointer items-center justify-center gap-2 px-6 py-3 text-[length:var(--font-size-base)] font-semibold transition-all duration-150 hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-60"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              boxShadow: 'var(--shadow-sm)',
            }}
          >
            {ending ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" strokeWidth={2.2} />
                <span>正在结算…</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="h-4 w-4" strokeWidth={2.1} />
                <span>完成并收工</span>
              </>
            )}
          </button>
        ) : (
          <button
            type="button"
            disabled={ending}
            onClick={(e) => {
              e.currentTarget.blur();
              setConfirmEarlyEnd((prev) => !prev);
            }}
            className="inline-flex min-w-[136px] cursor-pointer items-center justify-center gap-2 px-5 py-3 text-[length:var(--font-size-base)] font-medium transition-all duration-150 hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-55"
            style={{
              borderRadius: 'var(--radius-pill)',
              backgroundColor: confirmEarlyEnd
                ? 'var(--status-off-soft)'
                : 'var(--bg-surface)',
              border: confirmEarlyEnd
                ? '1px solid var(--status-off-border)'
                : '1px solid var(--border-default)',
              color: confirmEarlyEnd ? 'var(--status-off)' : 'var(--text-secondary)',
              boxShadow: 'var(--shadow-xs)',
            }}
          >
            <Square className="h-3.5 w-3.5" strokeWidth={2} />
            <span>提前结束</span>
          </button>
        )}
      </div>

      {/* 提前结束内联轻量防误触确认条 */}
      {!goalReached && confirmEarlyEnd && (
        <div
          role="region"
          aria-label="确认提前结束专注"
          className="focus-confirm-enter mt-5 flex w-full max-w-[468px] flex-col gap-3 px-4 py-3.5 text-left"
          style={{
            borderRadius: 'var(--radius-lg)',
            backgroundColor: 'var(--bg-surface)',
            border: '1px solid var(--status-off-border)',
            boxShadow: 'var(--shadow-md)',
          }}
        >
          <p
            className="m-0 text-[length:var(--font-size-sm)] leading-relaxed"
            style={{ color: 'var(--text-primary)' }}
          >
            距离 {session.planned_mins} 分钟计划还差一点（已专注{' '}
            <span className="focus-tabular-nums font-medium">
              {formatElapsedChinese(elapsedSeconds)}
            </span>
            ），要现在提前收工吗？
          </p>

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              disabled={ending}
              onClick={() => setConfirmEarlyEnd(false)}
              className="cursor-pointer px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-50"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            >
              继续专注
            </button>

            <button
              type="button"
              disabled={ending}
              onClick={() => onEndSession(false)}
              className="inline-flex cursor-pointer items-center gap-1.5 px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-60"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--status-off-soft)',
                border: '1px solid var(--status-off-border)',
                color: 'var(--status-off)',
              }}
            >
              {ending ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2.2} />
                  <span>正在记录…</span>
                </>
              ) : (
                <span>确认提前收工，记录已专注时长</span>
              )}
            </button>
          </div>
        </div>
      )}

      {/* 底部极简快捷键说明 */}
      <div
        className="mt-8 flex flex-wrap items-center justify-center gap-3 text-[length:var(--font-size-xs)]"
        style={{ color: 'var(--text-muted)' }}
      >
        <span className="inline-flex items-center gap-1.5">
          <kbd
            className="focus-tabular-nums rounded px-1.5 py-0.5 text-[11px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-secondary)',
            }}
          >
            Space
          </kbd>
          <span>暂停 / 继续</span>
        </span>
        <span style={{ color: 'var(--border-strong)' }}>·</span>
        <span>专注进行中已禁用 Esc 防误退</span>
      </div>
    </div>
  );
}
