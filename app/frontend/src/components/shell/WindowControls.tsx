/**
 * 无边框桌面窗口控制按钮组（WindowControls：最小化 / 最大化还原 / 关闭）。
 *
 * - 仅在 PyWebView 无边框桌面壳（`isFramelessDesktop === true`）中渲染，普通浏览器与 Edge `--app`
 *   降级窗口自动返回 `null`，彻底杜绝双按钮；
 * - 严格采用 Lucide 细线条图标与 `themes.css` 设计令牌（悬停关闭红走 `--status-bad` + `--text-on-accent`），
 *   完美适配三套预设主题与自定义外挂皮肤；
 * - 完整阻断 `mousedown` / `dblclick` 冒泡并标记 `data-no-drag="true"`，防止按钮点击被顶栏拖拽拦截。
 */

import { Copy, Minus, Square, X } from 'lucide-react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import { useDesktopWindow } from '@/utils/desktopBridge';

export interface WindowControlsProps {
  /** 低存在感模式（供全屏专注工作台顶栏使用，平时视觉退隐、悬停清晰响应）。 */
  subtle?: boolean;
}

export function WindowControls({ subtle = false }: WindowControlsProps) {
  const { isFramelessDesktop, isMaximized, minimize, toggleMaximize, close } =
    useDesktopWindow();

  if (!isFramelessDesktop) {
    return null;
  }

  const stopBubble = (event: ReactMouseEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  const baseButtonClass = `window-ctrl-btn flex h-8 w-9 cursor-pointer items-center justify-center rounded-[var(--radius-xs)] transition-all duration-150 ${
    subtle ? 'window-ctrl-btn--subtle' : ''
  }`;

  return (
    <div
      data-no-drag="true"
      onMouseDown={stopBubble}
      onDoubleClick={stopBubble}
      role="group"
      aria-label="窗口控制"
      className="flex shrink-0 items-center gap-0.5"
    >
      <button
        type="button"
        data-no-drag="true"
        onClick={() => void minimize()}
        title="最小化"
        aria-label="最小化窗口"
        className={baseButtonClass}
      >
        <Minus className="h-[15px] w-[15px]" strokeWidth={1.75} />
      </button>

      <button
        type="button"
        data-no-drag="true"
        onClick={() => void toggleMaximize()}
        title={isMaximized ? '向下还原' : '最大化'}
        aria-label={isMaximized ? '还原窗口大小' : '最大化窗口'}
        className={baseButtonClass}
      >
        {isMaximized ? (
          <Copy
            className="h-[13px] w-[13px] -scale-x-100"
            strokeWidth={1.75}
          />
        ) : (
          <Square className="h-[13px] w-[13px]" strokeWidth={1.75} />
        )}
      </button>

      <button
        type="button"
        data-no-drag="true"
        onClick={() => void close()}
        title="关闭"
        aria-label="关闭窗口"
        className={`${baseButtonClass} window-ctrl-btn--close`}
      >
        <X className="h-[15px] w-[15px]" strokeWidth={1.85} />
      </button>
    </div>
  );
}
