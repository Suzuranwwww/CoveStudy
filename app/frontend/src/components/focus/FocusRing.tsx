/**
 * 260×260 精致双层 SVG 专注进度圆环组件（FocusRing）。
 *
 * 视觉构成：
 * - 外层柔和光晕与 6 段精致进度刻度点（按顺时针 1/6 ~ 6/6 与进度弧精准对齐点亮）；
 * - 双层同心轨道（背景柔轨 + 平滑进度弧 + 进度端点微光点）；
 * - 心流正计时态（`flow`）呈现满环温和微光，暂停态（`paused`）呈现柔和呼吸质感；
 * - 居中放置阶段状态胶囊、超大 `tabular-nums` 等宽时钟读数与轻量辅助说明。
 */

import { Pause, Sparkles, Timer } from 'lucide-react';
import { formatClockMMSS } from '@/components/focus/focusUtils';

export type FocusRingPhase = 'countdown' | 'paused' | 'flow';

export interface FocusRingProps {
  /** 当前圆环呈现阶段：倒计时 / 暂停 / 心流正计时延续 */
  phase: FocusRingPhase;
  /** 是否已经达成原计划专注时长（暂停于心流阶段时仍保留满环语义） */
  goalReached: boolean;
  /** 计划时长（分钟） */
  plannedMins: number;
  /** 当前有效进度 0.0 ~ 1.0 */
  progress: number;
  /** 剩余秒数（倒计时态展示） */
  remainingSeconds: number;
  /** 超出计划时长的正计时秒数（心流延续态展示 `+MM:SS`） */
  overtimeSeconds: number;
  /** 本次累计有效专注总秒数 */
  elapsedSeconds: number;
}

const RING_SIZE = 260;
const CENTER = RING_SIZE / 2;
const TRACK_RADIUS = 106;
const INNER_DECO_RADIUS = 93;
const TICK_RADIUS = 120;
const CIRCUMFERENCE = 2 * Math.PI * TRACK_RADIUS;

/** 顺时针 6 段刻度节点：2点(1/6) -> 4点(2/6) -> 6点(3/6) -> 8点(4/6) -> 10点(5/6) -> 12点(6/6)。 */
const TICK_MILESTONES = [1, 2, 3, 4, 5, 6].map((step) => {
  const threshold = step / 6;
  const angleDeg = -90 + step * 60;
  const angleRad = (angleDeg * Math.PI) / 180;
  return {
    step,
    threshold,
    cx: CENTER + TICK_RADIUS * Math.cos(angleRad),
    cy: CENTER + TICK_RADIUS * Math.sin(angleRad),
  };
});

export function FocusRing({
  phase,
  goalReached,
  plannedMins,
  progress,
  remainingSeconds,
  overtimeSeconds,
  elapsedSeconds,
}: FocusRingProps) {
  const clampedProgress = goalReached ? 1 : Math.min(1, Math.max(0, progress));
  const strokeDashoffset = CIRCUMFERENCE * (1 - clampedProgress);
  const isPaused = phase === 'paused';
  const isFlow = phase === 'flow';

  // 居中超大时钟读数：未达标显示倒计时 MM:SS，已达标平滑切换为正计时 +MM:SS
  const clockText = goalReached
    ? `+${formatClockMMSS(overtimeSeconds)}`
    : formatClockMMSS(remainingSeconds);

  const clockSizeClass =
    clockText.length >= 7
      ? 'text-[34px]'
      : clockText.length >= 6
        ? 'text-[40px]'
        : 'text-[46px]';

  // 进度弧色彩跟随当前阶段与主题设计令牌（零硬编码）
  const activeStrokeColor = goalReached ? 'var(--status-on)' : 'var(--accent)';
  const activeSoftColor = goalReached ? 'var(--status-on-soft)' : 'var(--accent-soft)';

  // 进度弧前端微光端点坐标（仅在 0 < progress < 1 且未满环时显示）
  const showTipDot = !goalReached && clampedProgress > 0.008 && clampedProgress < 0.995;
  const tipAngleRad = ((-90 + clampedProgress * 360) * Math.PI) / 180;
  const tipCx = CENTER + TRACK_RADIUS * Math.cos(tipAngleRad);
  const tipCy = CENTER + TRACK_RADIUS * Math.sin(tipAngleRad);

  // 温和阶段状态胶囊样式
  const badgeConfig = isPaused
    ? {
        label: '暂停休整中',
        icon: Pause,
        color: 'var(--status-off)',
        bg: 'var(--status-off-soft)',
        border: 'var(--status-off-border)',
      }
    : isFlow
      ? {
          label: '心流延续中',
          icon: Sparkles,
          color: 'var(--status-on)',
          bg: 'var(--status-on-soft)',
          border: 'var(--status-on-border)',
        }
      : {
          label: '专注进行中',
          icon: Timer,
          color: 'var(--accent)',
          bg: 'var(--accent-soft)',
          border: 'var(--accent-border)',
        };

  const BadgeIcon = badgeConfig.icon;

  return (
    <div
      className={`relative flex items-center justify-center select-none ${
        isPaused ? 'focus-paused-breathe' : ''
      }`}
      style={{ width: `${RING_SIZE}px`, height: `${RING_SIZE}px` }}
    >
      {/* 心流满环柔和光晕底层（仅在达标且未暂停时轻柔呼吸） */}
      {isFlow && (
        <div
          aria-hidden="true"
          className="focus-flow-glow pointer-events-none absolute inset-4 rounded-full"
          style={{
            background: `radial-gradient(circle, var(--status-on-soft) 0%, transparent 70%)`,
          }}
        />
      )}

      <svg
        width={RING_SIZE}
        height={RING_SIZE}
        viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
        className="overflow-visible"
        role="img"
        aria-label={
          goalReached
            ? `已完成 ${plannedMins} 分钟目标，心流延续 ${clockText}`
            : `专注剩余 ${clockText}，目标 ${plannedMins} 分钟`
        }
      >
        {/* 内层极细装饰基准环 */}
        <circle
          cx={CENTER}
          cy={CENTER}
          r={INNER_DECO_RADIUS}
          fill="none"
          stroke="var(--border-subtle)"
          strokeWidth={1}
          strokeDasharray="2 5"
          opacity={0.75}
        />

        {/* 外层背景柔轨 */}
        <circle
          cx={CENTER}
          cy={CENTER}
          r={TRACK_RADIUS}
          fill="none"
          stroke="var(--border-default)"
          strokeWidth={7.5}
          opacity={0.48}
        />

        {/* 满环心流态温和微光叠加描边 */}
        {goalReached && (
          <circle
            cx={CENTER}
            cy={CENTER}
            r={TRACK_RADIUS}
            fill="none"
            stroke="var(--status-on-soft)"
            strokeWidth={16}
            opacity={isPaused ? 0.35 : 0.85}
            style={{
              transition: 'opacity var(--duration-slow) var(--ease-out)',
            }}
          />
        )}

        {/* 主进度弧（从 12 点方向顺时针平滑生长） */}
        <circle
          cx={CENTER}
          cy={CENTER}
          r={TRACK_RADIUS}
          fill="none"
          stroke={activeStrokeColor}
          strokeWidth={7.5}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={strokeDashoffset}
          opacity={isPaused ? 0.52 : 1}
          transform={`rotate(-90 ${CENTER} ${CENTER})`}
          style={{
            transition:
              'stroke-dashoffset 280ms var(--ease-out), stroke var(--duration-slow) var(--ease-out), opacity var(--duration-normal) var(--ease-out)',
          }}
        />

        {/* 进度端点微光点 */}
        {showTipDot && (
          <g style={{ opacity: isPaused ? 0.45 : 1 }}>
            <circle cx={tipCx} cy={tipCy} r={7} fill={activeSoftColor} />
            <circle cx={tipCx} cy={tipCy} r={3.2} fill={activeStrokeColor} />
          </g>
        )}

        {/* 6 段精致进度刻度点 */}
        {TICK_MILESTONES.map((tick) => {
          const reached = clampedProgress >= tick.threshold - 0.002;
          return (
            <circle
              key={tick.step}
              cx={tick.cx}
              cy={tick.cy}
              r={reached ? 3 : 2.1}
              fill={reached ? activeStrokeColor : 'var(--border-strong)'}
              opacity={reached ? (isPaused ? 0.55 : 0.92) : 0.45}
              style={{
                transition:
                  'fill var(--duration-normal) var(--ease-out), r var(--duration-normal) var(--ease-out), opacity var(--duration-normal) var(--ease-out)',
              }}
            />
          );
        })}
      </svg>

      {/* 居中读数区：状态胶囊 + 超大 tabular-nums 时钟 + 轻量进度说明 */}
      <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
        <span
          className="mb-2.5 inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium"
          style={{
            color: badgeConfig.color,
            backgroundColor: badgeConfig.bg,
            border: `1px solid ${badgeConfig.border}`,
          }}
        >
          <BadgeIcon className="h-3 w-3" strokeWidth={2.1} />
          <span>{badgeConfig.label}</span>
        </span>

        <div
          className={`focus-tabular-nums font-semibold tracking-tight leading-none ${clockSizeClass}`}
          style={{
            color: goalReached ? 'var(--status-on)' : 'var(--text-primary)',
            transition: 'color var(--duration-slow) var(--ease-out)',
          }}
        >
          {clockText}
        </div>

        <span
          className="focus-tabular-nums mt-2.5 text-[length:var(--font-size-xs)]"
          style={{ color: 'var(--text-muted)' }}
        >
          {goalReached
            ? `总已专注 ${formatClockMMSS(elapsedSeconds)}`
            : `计划 ${plannedMins} 分钟`}
        </span>
      </div>
    </div>
  );
}
