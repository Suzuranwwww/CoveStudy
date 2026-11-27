/**
 * 侧边栏底部四态大模型健康胶囊（LlmHealthPill）。
 *
 * 读取 `GET /api/llm/health` 的 `status` 四态：
 * - `off`（琥珀色）：未配置大模型，离线本体照常可用；
 * - `idle`（蓝色）：已配置有效模型，等待首次调用或测试；
 * - `on`（绿色）：连接正常，并展示最近一次响应延迟（ms）；
 * - `bad`（红色）：最近一次调用失败，悬浮展示错误码与排查提示。
 *
 * 同时兼容侧边栏展开态与折叠窄轨态，悬浮显示详情浮层，点击直达设置「大模型连接」页签。
 */

import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import type { LlmHealthOut, LlmStatus } from '@/types/api';

interface LlmHealthPillProps {
  health: LlmHealthOut | null;
  backendOnline: boolean;
  collapsed: boolean;
  onClick: () => void;
}

interface StatusVisual {
  label: string;
  shortTitle: string;
  dotColor: string;
  softBg: string;
  borderColor: string;
  fallbackHint: string;
}

const STATUS_VISUALS: Record<LlmStatus, StatusVisual> = {
  off: {
    label: '未配置模型',
    shortTitle: '离线模式 · 未配置模型',
    dotColor: 'var(--status-off)',
    softBg: 'var(--status-off-soft)',
    borderColor: 'var(--status-off-border)',
    fallbackHint: '离线学习功能完全正常，点击可在需要时配置大模型增压器。',
  },
  idle: {
    label: '模型待命',
    shortTitle: '已配置模型 · 待命',
    dotColor: 'var(--status-idle)',
    softBg: 'var(--status-idle-soft)',
    borderColor: 'var(--status-idle-border)',
    fallbackHint: '已完成参数配置，尚未发起连通测试或对话调用。',
  },
  on: {
    label: '模型正常',
    shortTitle: '模型服务正常',
    dotColor: 'var(--status-on)',
    softBg: 'var(--status-on-soft)',
    borderColor: 'var(--status-on-border)',
    fallbackHint: '最近一次大模型响应正常，随时可提供辅助。',
  },
  bad: {
    label: '连接异常',
    shortTitle: '模型连接异常',
    dotColor: 'var(--status-bad)',
    softBg: 'var(--status-bad-soft)',
    borderColor: 'var(--status-bad-border)',
    fallbackHint: '最近一次调用未能成功，请检查密钥、地址或网络代理。',
  },
};

export function LlmHealthPill({
  health,
  backendOnline,
  collapsed,
  onClick,
}: LlmHealthPillProps) {
  const [hovered, setHovered] = useState(false);

  const effectiveStatus: LlmStatus = !backendOnline
    ? 'off'
    : (health?.status ?? 'off');
  const visual = STATUS_VISUALS[effectiveStatus];

  const latencyText =
    effectiveStatus === 'on' && typeof health?.last_latency_ms === 'number'
      ? `${health.last_latency_ms}ms`
      : null;

  const modelSummary =
    health?.active_profile_name || health?.active_model || health?.last_model || '';

  return (
    <div
      className="relative"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      <button
        type="button"
        onClick={onClick}
        aria-label={`大模型连接状态：${visual.shortTitle}`}
        className="group flex w-full cursor-pointer items-center transition-colors duration-150"
        style={{
          height: 'var(--control-height)',
          borderRadius: 'var(--radius-md)',
          backgroundColor: hovered ? visual.softBg : 'var(--bg-surface-subtle)',
          border: `1px solid ${hovered ? visual.borderColor : 'var(--border-subtle)'}`,
          paddingLeft: collapsed ? '0px' : '11px',
          paddingRight: collapsed ? '0px' : '9px',
          justifyContent: collapsed ? 'center' : 'space-between',
        }}
      >
        <span className="flex min-w-0 items-center gap-2.5">
          {/* 状态圆点（正常或异常时带有克制的柔和外晕） */}
          <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
            {(effectiveStatus === 'on' || effectiveStatus === 'bad') && (
              <span
                className="animate-breathe absolute inset-0 rounded-full"
                style={{
                  backgroundColor: visual.dotColor,
                  opacity: 0.32,
                  transform: 'scale(1.65)',
                }}
              />
            )}
            <span
              className="relative h-2 w-2 rounded-full"
              style={{ backgroundColor: visual.dotColor }}
            />
          </span>

          {!collapsed && (
            <span
              className="truncate whitespace-nowrap text-[length:var(--font-size-sm)] font-medium"
              style={{ color: 'var(--text-primary)' }}
            >
              {!backendOnline ? '服务未连接' : visual.label}
            </span>
          )}
        </span>

        {!collapsed && (
          <span className="ml-2 flex shrink-0 items-center gap-1">
            {latencyText ? (
              <span
                className="whitespace-nowrap rounded-full px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[11px] font-medium"
                style={{
                  backgroundColor: visual.softBg,
                  color: visual.dotColor,
                }}
              >
                {latencyText}
              </span>
            ) : (
              <ChevronRight
                className="h-3.5 w-3.5 opacity-55 transition-transform duration-150 group-hover:translate-x-0.5"
                style={{ color: 'var(--text-muted)' }}
                strokeWidth={2}
              />
            )}
          </span>
        )}
      </button>

      {/* 悬浮详情卡片：展开态向右侧/上方展开，折叠态向右侧展开，绝不被侧栏裁切 */}
      {hovered && (
        <div
          role="tooltip"
          className="pointer-events-none absolute z-50 w-64 p-3.5"
          style={{
            left: collapsed ? 'calc(100% + 12px)' : '0px',
            bottom: collapsed ? '0px' : 'calc(100% + 10px)',
            backgroundColor: 'var(--bg-surface-elevated)',
            border: `1px solid ${visual.borderColor}`,
            borderRadius: 'var(--radius-md)',
            boxShadow: 'var(--shadow-md)',
          }}
        >
          <div className="mb-1.5 flex items-center justify-between gap-2">
            <span className="flex items-center gap-2 text-[length:var(--font-size-sm)] font-semibold text-[var(--text-primary)]">
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ backgroundColor: visual.dotColor }}
              />
              {!backendOnline ? '本地服务离线' : visual.shortTitle}
            </span>
            {latencyText && (
              <span
                className="font-[family-name:var(--font-mono)] text-[11px]"
                style={{ color: visual.dotColor }}
              >
                {latencyText}
              </span>
            )}
          </div>

          {!backendOnline ? (
            <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              暂时未能连接本地学习服务，启动后端后将自动恢复状态监测。
            </p>
          ) : (
            <div className="space-y-1 text-[length:var(--font-size-xs)] leading-relaxed text-[var(--text-secondary)]">
              {modelSummary && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)]">当前模型</span>
                  <span className="truncate font-medium text-[var(--text-primary)]">
                    {modelSummary}
                  </span>
                </div>
              )}
              {health?.last_ts && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)]">最近检测</span>
                  <span className="font-[family-name:var(--font-mono)] text-[11px] text-[var(--text-primary)]">
                    {health.last_ts}
                  </span>
                </div>
              )}
              {effectiveStatus === 'bad' && health?.last_error_code && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--text-muted)]">错误代码</span>
                  <span
                    className="truncate font-[family-name:var(--font-mono)] text-[11px]"
                    style={{ color: 'var(--status-bad)' }}
                  >
                    {health.last_error_code}
                  </span>
                </div>
              )}
              <p className="m-0 pt-1 text-[var(--text-muted)]">{visual.fallbackHint}</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
