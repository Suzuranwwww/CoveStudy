/**
 * 分场景聚光灯暗幕与智能避让讲解气泡组件（SpotlightTourOverlay）。
 *
 * 核心能力：
 * 1. 全屏 SVG `evenodd` 暗幕挖空层（纯 `var(--tour-backdrop)` 语义令牌，零硬编码色值），
 *    支持 `rect` / `pill` / `circle` 三种高亮形状与柔和强调色呼吸光环；
 * 2. 实时测量目标元素（`ResizeObserver` + `scroll` capture + `resize` + 60ms/240ms 双帧复测），
 *    自动 `scrollIntoView` 并兼容双档字号、侧栏伸缩与弹窗入场动效；
 * 3. 智能避让讲解卡片：桌面宽屏优先按步骤方向并在越界时按 `right → left → bottom → top → center`
 *    自动翻转钳制；`<= 440px` 窄屏（380px 贴边伴学）固定 `calc(100vw - 24px)` 水平居中上下避让，零横向溢出；
 * 4. 完整键盘交互：`Esc` 退出、`ArrowRight`/`Enter` 下一步、`ArrowLeft` 上一步。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, Compass, Sparkles, X } from 'lucide-react';
import { useTour } from '@/components/tour/TourContext';
import type { TourPlacement, TourShape } from '@/components/tour/tourRegistry';
import '@/components/tour/tour.css';

interface CutoutRect {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
}

interface ViewportSize {
  width: number;
  height: number;
}

interface CardPosition {
  left: number;
  top: number;
  width: number;
  isNarrow: boolean;
}

const NARROW_BREAKPOINT = 440;
const DEFAULT_PADDING = 6;
const DESKTOP_CARD_GAP = 14;
const NARROW_CARD_GAP = 10;
const DESKTOP_MARGIN = 16;
const NARROW_MARGIN = 12;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

/** 查找当前可见的目标元素（自动过滤 display:none、visibility:hidden 或零尺寸隐藏页签）。 */
function findVisibleElement(selector?: string): HTMLElement | null {
  if (!selector) return null;
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) return null;
  const rect = el.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return null;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
    return null;
  }
  return el;
}

/** 根据目标边界与挖空形状生成钳制在视口内的挖空几何参数。 */
function buildCutoutFromElement(
  el: HTMLElement,
  shape: TourShape,
  padding: number,
  viewport: ViewportSize,
): CutoutRect {
  const rect = el.getBoundingClientRect();
  const safeEdge = 2;

  if (shape === 'circle') {
    const diameter = Math.min(
      Math.max(rect.width, rect.height) + padding * 2,
      Math.max(24, Math.min(viewport.width, viewport.height) - safeEdge * 2),
    );
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const x = clamp(cx - diameter / 2, safeEdge, viewport.width - diameter - safeEdge);
    const y = clamp(cy - diameter / 2, safeEdge, viewport.height - diameter - safeEdge);
    return {
      x,
      y,
      width: diameter,
      height: diameter,
      radius: diameter / 2,
    };
  }

  const rawLeft = rect.left - padding;
  const rawTop = rect.top - padding;
  const rawRight = rect.right + padding;
  const rawBottom = rect.bottom + padding;

  const x = clamp(rawLeft, safeEdge, viewport.width - safeEdge);
  const y = clamp(rawTop, safeEdge, viewport.height - safeEdge);
  const right = clamp(rawRight, x + 8, viewport.width - safeEdge);
  const bottom = clamp(rawBottom, y + 8, viewport.height - safeEdge);
  const width = Math.max(8, right - x);
  const height = Math.max(8, bottom - y);

  let radius: number;
  if (shape === 'pill') {
    radius = Math.min(width, height) / 2;
  } else {
    const computedRadius = parseFloat(window.getComputedStyle(el).borderRadius || '0');
    const baseRadius = Number.isFinite(computedRadius) && computedRadius > 0 ? computedRadius + 2 : 12;
    radius = clamp(baseRadius, 8, Math.min(20, width / 2, height / 2));
  }

  return { x, y, width, height, radius };
}

/** 生成 SVG 圆角矩形子路径（配合外框路径 + `fillRule="evenodd"` 实现精准无锯齿挖空）。 */
function buildRoundedRectSubpath(c: CutoutRect): string {
  const r = Math.max(0, Math.min(c.radius, c.width / 2, c.height / 2));
  const x0 = c.x;
  const y0 = c.y;
  const x1 = c.x + c.width;
  const y1 = c.y + c.height;

  return [
    `M ${x0 + r} ${y0}`,
    `H ${x1 - r}`,
    `A ${r} ${r} 0 0 1 ${x1} ${y0 + r}`,
    `V ${y1 - r}`,
    `A ${r} ${r} 0 0 1 ${x1 - r} ${y1}`,
    `H ${x0 + r}`,
    `A ${r} ${r} 0 0 1 ${x0} ${y1 - r}`,
    `V ${y0 + r}`,
    `A ${r} ${r} 0 0 1 ${x0 + r} ${y0}`,
    'Z',
  ].join(' ');
}

/** 合并主挖空与可选附属挖空的包围盒，确保讲解卡片不遮挡任一高亮区域。 */
function mergeAvoidRect(
  primary: CutoutRect | null,
  secondary: CutoutRect | null,
): { x: number; y: number; width: number; height: number } | null {
  if (!primary && !secondary) return null;
  if (primary && !secondary) return primary;
  if (!primary && secondary) return secondary;
  const a = primary!;
  const b = secondary!;
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x, y, width: right - x, height: bottom - y };
}

/** 计算讲解卡片的最佳避让坐标（桌面智能五向切换；<=440px 窄窗水平居中上下停靠）。 */
function computeCardPosition(params: {
  avoidRect: { x: number; y: number; width: number; height: number } | null;
  preferredPlacement: TourPlacement;
  viewport: ViewportSize;
  cardHeight: number;
  isLargeFont: boolean;
}): CardPosition {
  const { avoidRect, preferredPlacement, viewport, cardHeight, isLargeFont } = params;
  const vw = Math.max(viewport.width, 320);
  const vh = Math.max(viewport.height, 320);
  const isNarrow = vw <= NARROW_BREAKPOINT;
  const effectiveCardH = Math.min(Math.max(cardHeight, 148), vh - 24);

  if (isNarrow) {
    const width = Math.max(260, vw - NARROW_MARGIN * 2);
    const left = Math.round((vw - width) / 2);

    if (!avoidRect) {
      return {
        left,
        top: Math.round(clamp((vh - effectiveCardH) / 2, NARROW_MARGIN, vh - effectiveCardH - NARROW_MARGIN)),
        width,
        isNarrow: true,
      };
    }

    const spaceBelow = vh - (avoidRect.y + avoidRect.height) - NARROW_CARD_GAP - NARROW_MARGIN;
    const spaceAbove = avoidRect.y - NARROW_CARD_GAP - NARROW_MARGIN;
    const preferTop = preferredPlacement === 'top';

    let top: number;
    if (preferTop && spaceAbove >= effectiveCardH) {
      top = avoidRect.y - NARROW_CARD_GAP - effectiveCardH;
    } else if (!preferTop && spaceBelow >= effectiveCardH) {
      top = avoidRect.y + avoidRect.height + NARROW_CARD_GAP;
    } else if (spaceBelow >= effectiveCardH) {
      top = avoidRect.y + avoidRect.height + NARROW_CARD_GAP;
    } else if (spaceAbove >= effectiveCardH) {
      top = avoidRect.y - NARROW_CARD_GAP - effectiveCardH;
    } else if (spaceAbove > spaceBelow && spaceAbove >= 140) {
      // 挖空占据视口主体时优先停靠在更宽裕的一端，保证清晰看到演示弹窗与讲解文案
      top = NARROW_MARGIN;
    } else {
      top = vh - effectiveCardH - NARROW_MARGIN;
    }

    return {
      left,
      top: Math.round(clamp(top, NARROW_MARGIN, vh - effectiveCardH - NARROW_MARGIN)),
      width,
      isNarrow: true,
    };
  }

  // 桌面宽屏模式
  const maxDesktopW = isLargeFont ? 404 : 368;
  const width = Math.min(maxDesktopW, vw - DESKTOP_MARGIN * 2);

  if (!avoidRect || preferredPlacement === 'center') {
    return {
      left: Math.round((vw - width) / 2),
      top: Math.round(clamp((vh - effectiveCardH) / 2, DESKTOP_MARGIN, vh - effectiveCardH - DESKTOP_MARGIN)),
      width,
      isNarrow: false,
    };
  }

  const fallbackOrder: TourPlacement[] = ['right', 'left', 'bottom', 'top', 'center'];
  const order: TourPlacement[] = [
    preferredPlacement,
    ...fallbackOrder.filter((item) => item !== preferredPlacement),
  ];

  // 对高长栏（如侧边栏/目标列表）优先对齐上方偏中视觉焦点，避免卡片沉到屏幕最底端
  const sideAlignedTop =
    avoidRect.height > effectiveCardH * 1.6
      ? avoidRect.y + Math.min(36, avoidRect.height * 0.14)
      : avoidRect.y + (avoidRect.height - effectiveCardH) / 2;

  for (const dir of order) {
    if (dir === 'right') {
      const left = avoidRect.x + avoidRect.width + DESKTOP_CARD_GAP;
      if (left + width <= vw - DESKTOP_MARGIN) {
        return {
          left: Math.round(left),
          top: Math.round(clamp(sideAlignedTop, DESKTOP_MARGIN, vh - effectiveCardH - DESKTOP_MARGIN)),
          width,
          isNarrow: false,
        };
      }
    } else if (dir === 'left') {
      const left = avoidRect.x - DESKTOP_CARD_GAP - width;
      if (left >= DESKTOP_MARGIN) {
        return {
          left: Math.round(left),
          top: Math.round(clamp(sideAlignedTop, DESKTOP_MARGIN, vh - effectiveCardH - DESKTOP_MARGIN)),
          width,
          isNarrow: false,
        };
      }
    } else if (dir === 'bottom') {
      const top = avoidRect.y + avoidRect.height + DESKTOP_CARD_GAP;
      if (top + effectiveCardH <= vh - DESKTOP_MARGIN) {
        const left = avoidRect.x + (avoidRect.width - width) / 2;
        return {
          left: Math.round(clamp(left, DESKTOP_MARGIN, vw - width - DESKTOP_MARGIN)),
          top: Math.round(top),
          width,
          isNarrow: false,
        };
      }
    } else if (dir === 'top') {
      const top = avoidRect.y - DESKTOP_CARD_GAP - effectiveCardH;
      if (top >= DESKTOP_MARGIN) {
        const left = avoidRect.x + (avoidRect.width - width) / 2;
        return {
          left: Math.round(clamp(left, DESKTOP_MARGIN, vw - width - DESKTOP_MARGIN)),
          top: Math.round(top),
          width,
          isNarrow: false,
        };
      }
    } else {
      return {
        left: Math.round((vw - width) / 2),
        top: Math.round(clamp((vh - effectiveCardH) / 2, DESKTOP_MARGIN, vh - effectiveCardH - DESKTOP_MARGIN)),
        width,
        isNarrow: false,
      };
    }
  }

  return {
    left: Math.round((vw - width) / 2),
    top: Math.round(clamp((vh - effectiveCardH) / 2, DESKTOP_MARGIN, vh - effectiveCardH - DESKTOP_MARGIN)),
    width,
    isNarrow: false,
  };
}

export function SpotlightTourOverlay() {
  const { activeScene, activeStep, stepIndex, nextStep, prevStep, closeTour } = useTour();

  const [viewport, setViewport] = useState<ViewportSize>(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1280,
    height: typeof window !== 'undefined' ? window.innerHeight : 800,
  }));
  const [primaryCutout, setPrimaryCutout] = useState<CutoutRect | null>(null);
  const [secondaryCutout, setSecondaryCutout] = useState<CutoutRect | null>(null);
  const [cardHeight, setCardHeight] = useState<number>(210);
  const [isLargeFont, setIsLargeFont] = useState<boolean>(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const targetElRef = useRef<HTMLElement | null>(null);
  const secondaryElRef = useRef<HTMLElement | null>(null);
  const rafMeasureRef = useRef<number | null>(null);

  const isOpen = Boolean(activeScene && activeStep);

  /** 执行单次目标与附属高亮几何测量。 */
  const measureNow = useCallback(
    (scrollTargetIntoView = false) => {
      if (!activeStep) {
        setPrimaryCutout(null);
        setSecondaryCutout(null);
        targetElRef.current = null;
        secondaryElRef.current = null;
        return;
      }

      const nextViewport: ViewportSize = {
        width: window.innerWidth,
        height: window.innerHeight,
      };
      setViewport(nextViewport);
      setIsLargeFont(document.documentElement.getAttribute('data-font-scale') === 'large');

      const primaryEl =
        findVisibleElement(activeStep.targetSelector) ??
        findVisibleElement(activeStep.fallbackSelector);

      targetElRef.current = primaryEl;

      if (primaryEl && scrollTargetIntoView) {
        try {
          primaryEl.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        } catch {
          // 忽略受限滚动容器异常
        }
      }

      const pad = activeStep.padding ?? DEFAULT_PADDING;
      if (primaryEl) {
        setPrimaryCutout(buildCutoutFromElement(primaryEl, activeStep.shape, pad, nextViewport));
      } else {
        setPrimaryCutout(null);
      }

      const secondaryEl = findVisibleElement(activeStep.secondarySelector);
      secondaryElRef.current = secondaryEl;
      if (secondaryEl) {
        setSecondaryCutout(buildCutoutFromElement(secondaryEl, 'rect', 3, nextViewport));
      } else {
        setSecondaryCutout(null);
      }
    },
    [activeStep],
  );

  /** 合并同帧高频 resize / scroll 回调，保持丝滑无抖动。 */
  const scheduleMeasure = useCallback(() => {
    if (rafMeasureRef.current !== null) return;
    rafMeasureRef.current = window.requestAnimationFrame(() => {
      rafMeasureRef.current = null;
      measureNow(false);
    });
  }, [measureNow]);

  // 步骤切换时立即测量 + 双帧延迟复测（60ms + 240ms），适配弹窗入场动画、字体切换与演示态挂载
  useLayoutEffect(() => {
    if (!isOpen || !activeStep) {
      setPrimaryCutout(null);
      setSecondaryCutout(null);
      return;
    }

    measureNow(true);

    const t1 = window.setTimeout(() => measureNow(false), 60);
    const t2 = window.setTimeout(() => measureNow(false), 240);

    return () => {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      if (rafMeasureRef.current !== null) {
        window.cancelAnimationFrame(rafMeasureRef.current);
        rafMeasureRef.current = null;
      }
    };
  }, [isOpen, activeScene?.id, activeStep, stepIndex, measureNow]);

  // 监听窗口缩放、任意容器滚动、目标尺寸变化与全局字号/密度属性变化
  useEffect(() => {
    if (!isOpen || !activeStep) return;

    window.addEventListener('resize', scheduleMeasure);
    window.addEventListener('scroll', scheduleMeasure, true);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        scheduleMeasure();
      });
      resizeObserver.observe(document.documentElement);
      if (targetElRef.current) {
        resizeObserver.observe(targetElRef.current);
      }
      if (secondaryElRef.current) {
        resizeObserver.observe(secondaryElRef.current);
      }
    }

    const mutationObserver = new MutationObserver(() => {
      scheduleMeasure();
      window.setTimeout(() => measureNow(false), 180);
    });
    mutationObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-font-scale', 'data-density', 'data-theme'],
    });

    return () => {
      window.removeEventListener('resize', scheduleMeasure);
      window.removeEventListener('scroll', scheduleMeasure, true);
      resizeObserver?.disconnect();
      mutationObserver.disconnect();
    };
  }, [isOpen, activeStep, primaryCutout?.width, secondaryCutout?.width, scheduleMeasure, measureNow]);

  // 实时跟踪讲解卡片自身高度，保证大字舒适与 380px 窄窗精准避让
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!isOpen || !el) return;

    const updateHeight = () => {
      const h = el.getBoundingClientRect().height;
      if (h > 40) {
        setCardHeight(Math.round(h));
      }
    };

    updateHeight();

    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(updateHeight);
    ro.observe(el);
    return () => ro.disconnect();
  }, [isOpen, activeStep?.id, isLargeFont, viewport.width]);

  // 完整键盘导航：Esc 退出、ArrowRight / Enter 下一步、ArrowLeft 上一步
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeTour(true);
        return;
      }

      if (event.key === 'ArrowRight') {
        event.preventDefault();
        event.stopPropagation();
        nextStep();
        return;
      }

      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        event.stopPropagation();
        prevStep();
        return;
      }

      if (event.key === 'Enter') {
        const activeEl = document.activeElement;
        if (
          activeEl instanceof HTMLInputElement ||
          activeEl instanceof HTMLTextAreaElement ||
          activeEl instanceof HTMLSelectElement ||
          activeEl instanceof HTMLButtonElement
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        nextStep();
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, closeTour, nextStep, prevStep]);

  const backdropPath = useMemo(() => {
    const vw = Math.max(viewport.width, 1);
    const vh = Math.max(viewport.height, 1);
    const parts = [`M 0 0 H ${vw} V ${vh} H 0 Z`];
    if (primaryCutout) {
      parts.push(buildRoundedRectSubpath(primaryCutout));
    }
    if (secondaryCutout) {
      parts.push(buildRoundedRectSubpath(secondaryCutout));
    }
    return parts.join(' ');
  }, [viewport.width, viewport.height, primaryCutout, secondaryCutout]);

  const avoidRect = useMemo(
    () => mergeAvoidRect(primaryCutout, secondaryCutout),
    [primaryCutout, secondaryCutout],
  );

  const cardPos = useMemo(
    () =>
      computeCardPosition({
        avoidRect,
        preferredPlacement: activeStep?.placement ?? 'right',
        viewport,
        cardHeight,
        isLargeFont,
      }),
    [avoidRect, activeStep?.placement, viewport, cardHeight, isLargeFont],
  );

  if (!isOpen || !activeScene || !activeStep) {
    return null;
  }

  const totalSteps = activeScene.steps.length;
  const isFirstStep = stepIndex === 0;
  const isLastStep = stepIndex === totalSteps - 1;
  const hasDemoBadge = Boolean(activeStep.demoKey);

  return (
    <div
      className="tour-overlay-root"
      role="dialog"
      aria-modal="true"
      aria-label={`${activeScene.label}新手引导`}
    >
      {/* 1. 全屏 SVG 暗幕挖空层（挖空区自然透传可滚可看，暗幕区温和拦停误点） */}
      <svg
        className="tour-backdrop-svg"
        width={viewport.width}
        height={viewport.height}
        viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        aria-hidden="true"
      >
        <path
          d={backdropPath}
          fillRule="evenodd"
          className="tour-backdrop-path"
          onClick={(e) => e.stopPropagation()}
        />
      </svg>

      {/* 2. 主聚光灯柔和强调色描边与呼吸光晕 */}
      {primaryCutout && (
        <div
          aria-hidden="true"
          className="tour-spotlight-ring"
          style={{
            left: `${primaryCutout.x}px`,
            top: `${primaryCutout.y}px`,
            width: `${primaryCutout.width}px`,
            height: `${primaryCutout.height}px`,
            borderRadius: `${primaryCutout.radius}px`,
          }}
        />
      )}

      {/* 2B. 附属演示条柔和高亮框（如贴边演示实时字幕条） */}
      {secondaryCutout && (
        <div
          aria-hidden="true"
          className="tour-spotlight-secondary-ring"
          style={{
            left: `${secondaryCutout.x}px`,
            top: `${secondaryCutout.y}px`,
            width: `${secondaryCutout.width}px`,
            height: `${secondaryCutout.height}px`,
            borderRadius: `${secondaryCutout.radius}px`,
          }}
        />
      )}

      {/* 3. 智能避让讲解卡片 */}
      <div
        ref={cardRef}
        key={`${activeScene.id}-${activeStep.id}`}
        className={`tour-card ${cardPos.isNarrow ? 'tour-card--narrow' : ''}`}
        style={{
          left: `${cardPos.left}px`,
          top: `${cardPos.top}px`,
          width: `${cardPos.width}px`,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 卡片顶栏：场景进度胶囊 + 可选演示徽标 + 关闭按钮 */}
        <div className="tour-card-header">
          <div className="tour-badge-group">
            <span className="tour-scene-pill">
              <Compass className="h-3 w-3 shrink-0" strokeWidth={2.1} />
              <span>
                {activeScene.label}指引 · {stepIndex + 1} / {totalSteps}
              </span>
            </span>

            {hasDemoBadge && (
              <span className="tour-demo-pill">
                <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
                <span>演示预览 · 不扣 Token</span>
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => closeTour(true)}
            aria-label="关闭引导"
            title="关闭引导（Esc）"
            className="tour-close-btn"
          >
            <X className="h-3.5 w-3.5" strokeWidth={2.1} />
          </button>
        </div>

        {/* 轻巧步骤分段进度轨 */}
        <div className="tour-progress-track" aria-hidden="true">
          {activeScene.steps.map((step, idx) => (
            <span
              key={step.id}
              className={`tour-progress-seg ${
                idx === stepIndex
                  ? 'tour-progress-seg--current'
                  : idx < stepIndex
                    ? 'tour-progress-seg--done'
                    : ''
              }`}
            />
          ))}
        </div>

        {/* 标题与大白话正文 */}
        <h3 className="tour-card-title">{activeStep.title}</h3>
        <p className="tour-card-body">{activeStep.body}</p>

        {/* 底部操作区：跳过本段 + 上一步 + 下一步 / 完成 */}
        <div className="tour-card-footer">
          <button
            type="button"
            onClick={() => closeTour(true)}
            className="tour-btn-skip whitespace-nowrap shrink-0"
          >
            跳过本段
          </button>

          <div className="tour-footer-actions">
            {!isFirstStep && (
              <button
                type="button"
                onClick={prevStep}
                className="tour-btn-secondary whitespace-nowrap shrink-0"
              >
                <ArrowLeft className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span>上一步</span>
              </button>
            )}

            <button
              type="button"
              onClick={nextStep}
              className="tour-btn-primary whitespace-nowrap shrink-0"
            >
              {isLastStep ? (
                <>
                  <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={2.2} />
                  <span>完成</span>
                </>
              ) : (
                <>
                  <span>下一步</span>
                  <ArrowRight className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                </>
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
