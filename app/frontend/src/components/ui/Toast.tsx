/**
 * 全局轻提示气泡组件（Toast）。
 *
 * 用于反馈设置保存、离线提醒及功能占位提示，全部颜色与阴影由 CSS 设计令牌驱动。
 */

import { AlertTriangle, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { useApp, type ToastVariant } from '@/context/AppContext';

const VARIANT_CONFIG: Record<
  ToastVariant,
  {
    icon: typeof Info;
    colorVar: string;
    softVar: string;
    borderVar: string;
  }
> = {
  info: {
    icon: Info,
    colorVar: 'var(--status-idle)',
    softVar: 'var(--status-idle-soft)',
    borderVar: 'var(--status-idle-border)',
  },
  success: {
    icon: CheckCircle2,
    colorVar: 'var(--status-on)',
    softVar: 'var(--status-on-soft)',
    borderVar: 'var(--status-on-border)',
  },
  warning: {
    icon: AlertTriangle,
    colorVar: 'var(--status-off)',
    softVar: 'var(--status-off-soft)',
    borderVar: 'var(--status-off-border)',
  },
  error: {
    icon: XCircle,
    colorVar: 'var(--status-bad)',
    softVar: 'var(--status-bad-soft)',
    borderVar: 'var(--status-bad-border)',
  },
};

export function Toast() {
  const { toast, dismissToast } = useApp();

  if (!toast) return null;

  const cfg = VARIANT_CONFIG[toast.variant];
  const Icon = cfg.icon;

  return (
    <div
      role="status"
      aria-live="polite"
      className="animate-toast-enter fixed right-5 bottom-5 z-50 flex max-w-md items-center gap-3 px-4 py-3"
      style={{
        backgroundColor: 'var(--bg-surface-elevated)',
        border: `1px solid ${cfg.borderVar}`,
        borderRadius: 'var(--radius-md)',
        boxShadow: 'var(--shadow-md)',
        color: 'var(--text-primary)',
      }}
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
        style={{
          backgroundColor: cfg.softVar,
          color: cfg.colorVar,
        }}
      >
        <Icon className="h-4 w-4" strokeWidth={2} />
      </span>

      <p className="m-0 text-[length:var(--font-size-sm)] leading-snug">{toast.message}</p>

      <button
        type="button"
        onClick={dismissToast}
        aria-label="关闭提示"
        className="ml-1 flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-[var(--bg-hover)]"
        style={{ color: 'var(--text-muted)' }}
      >
        <X className="h-3.5 w-3.5" strokeWidth={2} />
      </button>
    </div>
  );
}
