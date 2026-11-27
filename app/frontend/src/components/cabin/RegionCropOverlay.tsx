/**
 * 鼠标框选原画高清放大交互层（RegionCropOverlay）。
 *
 * 职责：
 * 1. 覆盖在视频实际画面区或 PDF 渲染画布上方，拖拽框选任意公式、代码或图表区域；
 * 2. 将屏幕像素坐标精准映射为相对真实媒体画面的归一化矩形 `[0..1]`，确保无黑边偏移；
 * 3. 松手即刻回调原生高清裁切，并支持按下 `ESC` 或点击顶部取消按钮随时退出。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { Crop, X } from 'lucide-react';
import type { NormalizedCropRect } from '@/components/cabin/cabinUtils';

export interface MediaContentBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface RegionCropOverlayProps {
  /** 是否处于框选放大激活态 */
  active: boolean;
  /** 媒体真实渲染区域相对父定位容器的矩形框（避免视频黑边导致选区错位） */
  contentBox: MediaContentBox | null;
  /** 提示文案（默认针对公式/代码/图表） */
  hintText?: string;
  /** 松手完成有效选区后触发，回传归一化 `[0..1]` 矩形 */
  onConfirm: (rect: NormalizedCropRect) => void;
  /** 取消框选（ESC 或按钮） */
  onCancel: () => void;
}

interface DragRectPx {
  startX: number;
  startY: number;
  currentX: number;
  currentY: number;
}

const MIN_SELECTION_PX = 16;

export function RegionCropOverlay({
  active,
  contentBox,
  hintText = '拖拽框选公式、代码或图表区域，松手即刻高清裁切问 AI',
  onConfirm,
  onCancel,
}: RegionCropOverlayProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [dragRect, setDragRect] = useState<DragRectPx | null>(null);

  useEffect(() => {
    if (!active) {
      setDragRect(null);
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setDragRect(null);
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [active, onCancel]);

  const toClampedLocalPoint = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const el = layerRef.current;
      if (!el) return null;
      const bounds = el.getBoundingClientRect();
      if (bounds.width <= 0 || bounds.height <= 0) return null;
      const x = Math.max(0, Math.min(bounds.width, clientX - bounds.left));
      const y = Math.max(0, Math.min(bounds.height, clientY - bounds.top));
      return { x, y };
    },
    [],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest('button')) return;
      const pt = toClampedLocalPoint(event.clientX, event.clientY);
      if (!pt) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragRect({
        startX: pt.x,
        startY: pt.y,
        currentX: pt.x,
        currentY: pt.y,
      });
    },
    [toClampedLocalPoint],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragRect) return;
      const pt = toClampedLocalPoint(event.clientX, event.clientY);
      if (!pt) return;
      setDragRect((prev) =>
        prev
          ? {
              ...prev,
              currentX: pt.x,
              currentY: pt.y,
            }
          : null,
      );
    },
    [dragRect, toClampedLocalPoint],
  );

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!dragRect) return;
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // 忽略未捕获的指针释放
      }

      const el = layerRef.current;
      const bounds = el?.getBoundingClientRect();
      const left = Math.min(dragRect.startX, dragRect.currentX);
      const top = Math.min(dragRect.startY, dragRect.currentY);
      const width = Math.abs(dragRect.currentX - dragRect.startX);
      const height = Math.abs(dragRect.currentY - dragRect.startY);
      setDragRect(null);

      if (!bounds || bounds.width <= 0 || bounds.height <= 0) {
        return;
      }
      if (width < MIN_SELECTION_PX || height < MIN_SELECTION_PX) {
        return;
      }

      onConfirm({
        x: Math.max(0, Math.min(1, left / bounds.width)),
        y: Math.max(0, Math.min(1, top / bounds.height)),
        w: Math.max(0.01, Math.min(1, width / bounds.width)),
        h: Math.max(0.01, Math.min(1, height / bounds.height)),
      });
    },
    [dragRect, onConfirm],
  );

  if (!active || !contentBox || contentBox.width <= 0 || contentBox.height <= 0) {
    return null;
  }

  const selLeft = dragRect ? Math.min(dragRect.startX, dragRect.currentX) : 0;
  const selTop = dragRect ? Math.min(dragRect.startY, dragRect.currentY) : 0;
  const selW = dragRect ? Math.abs(dragRect.currentX - dragRect.startX) : 0;
  const selH = dragRect ? Math.abs(dragRect.currentY - dragRect.startY) : 0;
  const hasVisibleSelection = dragRect !== null && selW >= 4 && selH >= 4;

  return (
    <div
      ref={layerRef}
      role="region"
      aria-label="框选局部高清放大层"
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      className="cabin-crop-overlay absolute z-30 cursor-crosshair select-none overflow-hidden"
      style={{
        left: `${contentBox.left}px`,
        top: `${contentBox.top}px`,
        width: `${contentBox.width}px`,
        height: `${contentBox.height}px`,
      }}
    >
      {/* 顶部悬浮操作指引胶囊 */}
      <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center px-3">
        <div
          className="pointer-events-auto inline-flex items-center gap-2.5 px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-medium"
          style={{
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--bg-surface-elevated)',
            color: 'var(--text-primary)',
            border: '1px solid var(--accent-border)',
            boxShadow: 'var(--shadow-md)',
          }}
        >
          <Crop className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} strokeWidth={2} />
          <span>{hintText}</span>
          <button
            type="button"
            onClick={onCancel}
            className="inline-flex cursor-pointer items-center gap-1 px-2 py-0.5 text-[length:var(--font-size-xs)] font-semibold transition-colors hover:bg-[var(--bg-hover)]"
            style={{
              borderRadius: 'var(--radius-pill)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <X className="h-3 w-3" strokeWidth={2} />
            <span>ESC 取消</span>
          </button>
        </div>
      </div>

      {/* 选区高亮框（用超大外投影自动变暗周围非选区，中间保持 100% 原画清晰可见） */}
      {hasVisibleSelection ? (
        <div
          className="cabin-crop-selection pointer-events-none absolute z-10"
          style={{
            left: `${selLeft}px`,
            top: `${selTop}px`,
            width: `${selW}px`,
            height: `${selH}px`,
          }}
        >
          <span className="cabin-crop-corner cabin-crop-corner-tl" />
          <span className="cabin-crop-corner cabin-crop-corner-tr" />
          <span className="cabin-crop-corner cabin-crop-corner-bl" />
          <span className="cabin-crop-corner cabin-crop-corner-br" />
          <span
            className="absolute -bottom-6 left-0 whitespace-nowrap px-2 py-0.5 font-mono text-[11px] font-semibold"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
              boxShadow: 'var(--shadow-xs)',
            }}
          >
            {Math.round(selW)} × {Math.round(selH)} · 松手裁切
          </span>
        </div>
      ) : (
        <div
          className="pointer-events-none absolute inset-0"
          style={{ backgroundColor: 'var(--bg-overlay)' }}
        />
      )}
    </div>
  );
}
