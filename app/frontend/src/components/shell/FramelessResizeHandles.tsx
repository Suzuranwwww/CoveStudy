/**
 * 无边框桌面窗口隐形八向边缘缩放热区（FramelessResizeHandles）。
 *
 * - 仅当 `isFramelessDesktop && !isMaximized` 时挂载在 `AppShell` 最外层（`z-[70]`）；
 * - 四边与四角均映射至标准八向缩放方向（`n/s/e/w/ne/nw/se/sw`），按下后直接调用 `startResize(edge)`
 *   交由 Windows 原生 60/144fps 顺滑缩放；
 * - 右上角与右边顶端精准收窄让开窗口关闭按钮 `×` 点击热区，杜绝误触缩放与误关冲突。
 */

import type { CSSProperties, MouseEvent as ReactMouseEvent } from 'react';
import { useDesktopWindow } from '@/utils/desktopBridge';
import type { WindowResizeEdge } from '@/utils/desktopBridge';

interface ResizeHandleSpec {
  edge: WindowResizeEdge;
  cursorClass: string;
  style: CSSProperties;
}

const RESIZE_HANDLES: readonly ResizeHandleSpec[] = [
  // 四条边热区（顶边略缩至 4px，右边顶段略让开右上关闭按钮区域）
  {
    edge: 'n',
    cursorClass: 'cursor-ns-resize',
    style: { top: 0, left: 10, right: 12, height: 4 },
  },
  {
    edge: 's',
    cursorClass: 'cursor-ns-resize',
    style: { bottom: 0, left: 10, right: 10, height: 5 },
  },
  {
    edge: 'w',
    cursorClass: 'cursor-ew-resize',
    style: { left: 0, top: 10, bottom: 10, width: 5 },
  },
  {
    edge: 'e',
    cursorClass: 'cursor-ew-resize',
    style: { right: 0, top: 8, bottom: 10, width: 5 },
  },
  // 四个角热区（右上角收紧为 6x6 紧贴外角，完全避让关闭按钮点击范围）
  {
    edge: 'nw',
    cursorClass: 'cursor-nwse-resize',
    style: { top: 0, left: 0, width: 10, height: 10 },
  },
  {
    edge: 'ne',
    cursorClass: 'cursor-nesw-resize',
    style: { top: 0, right: 0, width: 6, height: 6 },
  },
  {
    edge: 'sw',
    cursorClass: 'cursor-nesw-resize',
    style: { bottom: 0, left: 0, width: 10, height: 10 },
  },
  {
    edge: 'se',
    cursorClass: 'cursor-nwse-resize',
    style: { bottom: 0, right: 0, width: 10, height: 10 },
  },
];

export function FramelessResizeHandles() {
  const { isFramelessDesktop, isMaximized, startResize } = useDesktopWindow();

  if (!isFramelessDesktop || isMaximized) {
    return null;
  }

  const handleMouseDown = (
    event: ReactMouseEvent<HTMLDivElement>,
    edge: WindowResizeEdge,
  ) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    void startResize(edge);
  };

  return (
    <>
      {RESIZE_HANDLES.map((item) => (
        <div
          key={item.edge}
          aria-hidden="true"
          data-no-drag="true"
          data-resize-edge={item.edge}
          onMouseDown={(event) => handleMouseDown(event, item.edge)}
          className={`fixed z-[70] select-none ${item.cursorClass}`}
          style={item.style}
        />
      ))}
    </>
  );
}
