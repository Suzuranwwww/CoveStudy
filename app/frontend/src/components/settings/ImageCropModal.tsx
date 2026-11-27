/**
 * 桌面级交互式图片裁剪弹窗（ImageCropModal）。
 *
 * 专为「软件全局背景壁纸」与「首页学习大厅插画」打造：
 * 1. 完美解决竖图/超宽图自动裁剪错失主体的问题：固定取景框 + 暗色遮罩外框，
 *    支持鼠标自由拖拽图片位置、滚轮与滑块平滑缩放（100%～300%）及三分构图线参考；
 * 2. 首页插画模式自动呈现「左侧文字区 / 右侧画面焦点区」辅助虚线，轻松避开文字遮挡；
 * 3. 支持多图排队逐张裁剪（支持「确认下一张」「跳过」「原图直接上传」），
 *    离屏 Canvas 导出高清 WebP/JPEG（自动控在 8MB 内），零后端额外接口；
 * 4. 严格遵循设计令牌（零硬编码色值、零 Emoji、零 CSS zoom），通过 Portal 挂载并拦截 Esc 键。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  Crop,
  Loader2,
  Move,
  RotateCcw,
  SkipForward,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';

export type ImageCropTarget = 'app' | 'hero';

export interface ImageCropModalProps {
  open: boolean;
  /** 裁剪用途：软件全局背景壁纸 或 首页学习大厅插画 */
  target: ImageCropTarget;
  /** 当前正在裁剪的本地图片文件 */
  file: File | null;
  /** 多图队列当前序号（从 1 开始） */
  queueIndex?: number;
  /** 多图队列总数 */
  queueTotal?: number;
  /** 上传提交中状态 */
  submitting?: boolean;
  /** 确认裁剪后输出高清裁剪文件 */
  onConfirm: (croppedFile: File) => void | Promise<void>;
  /** 不裁剪直接上传原图 */
  onUseOriginal: (originalFile: File) => void | Promise<void>;
  /** 多图队列中跳过当前这张 */
  onSkip?: () => void;
  /** 取消关闭弹窗 */
  onCancel: () => void;
}

interface AspectPreset {
  id: string;
  label: string;
  ratio: number;
}

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_OUTPUT_WIDTH = 1920;
const MAX_OUTPUT_HEIGHT = 1440;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

/** 读取当前窗口合理宽高比，用于「适配当前窗口」预设。 */
function getSafeWindowAspect(): number {
  if (typeof window === 'undefined' || window.innerHeight <= 0) {
    return 16 / 9;
  }
  const raw = window.innerWidth / window.innerHeight;
  return clamp(Number(raw.toFixed(3)), 1.0, 2.35);
}

function buildAspectPresets(target: ImageCropTarget, winAspect: number): AspectPreset[] {
  if (target === 'hero') {
    return [
      { id: 'hero-wide', label: '大厅宽幅 (16:5)', ratio: 16 / 5 },
      { id: 'cinema', label: '超宽 (21:9)', ratio: 21 / 9 },
      { id: 'standard', label: '宽屏 (16:9)', ratio: 16 / 9 },
    ];
  }
  return [
    { id: 'window', label: '适配当前窗口', ratio: winAspect },
    { id: '16-9', label: '16:9 宽屏', ratio: 16 / 9 },
    { id: '16-10', label: '16:10 笔记本', ratio: 16 / 10 },
    { id: '4-3', label: '4:3 舒展', ratio: 4 / 3 },
  ];
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

/** 将取景框内区域通过离屏 Canvas 渲染为高清可控体积的图片 File。 */
async function renderCroppedImageFile(params: {
  img: HTMLImageElement;
  originalFile: File;
  frameW: number;
  frameH: number;
  scale: number;
  offsetX: number;
  offsetY: number;
}): Promise<File> {
  const { img, originalFile, frameW, frameH, scale, offsetX, offsetY } = params;
  const naturalW = img.naturalWidth || img.width;
  const naturalH = img.naturalHeight || img.height;
  if (naturalW <= 0 || naturalH <= 0 || scale <= 0) {
    throw new Error('图片尚未加载完成，请稍后重试');
  }

  const dispW = naturalW * scale;
  const dispH = naturalH * scale;
  const imgLeft = (frameW - dispW) / 2 + offsetX;
  const imgTop = (frameH - dispH) / 2 + offsetY;

  const sx = clamp(-imgLeft / scale, 0, Math.max(0, naturalW - 1));
  const sy = clamp(-imgTop / scale, 0, Math.max(0, naturalH - 1));
  const sw = clamp(frameW / scale, 1, naturalW - sx);
  const sh = clamp(frameH / scale, 1, naturalH - sy);

  // 保留清晰原生像素，并收敛到 1920×1440 上限避免超大体积
  const downScale = Math.min(1, MAX_OUTPUT_WIDTH / sw, MAX_OUTPUT_HEIGHT / sh);
  const outW = Math.max(2, Math.round(sw * downScale));
  const outH = Math.max(2, Math.round(sh * downScale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('画布初始化失败，请稍后重试');
  }

  const bgFill =
    window.getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim() ||
    'Canvas';
  ctx.fillStyle = bgFill;
  ctx.fillRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);

  // 优先输出高压缩比清晰 WebP，不支持或体积过大时平滑降级为 JPEG
  const candidates: Array<{ mime: string; ext: string; quality: number }> = [
    { mime: 'image/webp', ext: '.webp', quality: 0.9 },
    { mime: 'image/webp', ext: '.webp', quality: 0.8 },
    { mime: 'image/jpeg', ext: '.jpg', quality: 0.88 },
    { mime: 'image/jpeg', ext: '.jpg', quality: 0.76 },
  ];

  let finalBlob: Blob | null = null;
  let finalExt = '.jpg';
  let finalMime = 'image/jpeg';

  for (const item of candidates) {
    const blob = await canvasToBlob(canvas, item.mime, item.quality);
    if (!blob || blob.size <= 0) continue;
    // 部分旧环境不支持 image/webp 时浏览器会静默回退成 image/png，检查真实 MIME
    if (item.mime === 'image/webp' && blob.type && blob.type !== 'image/webp') {
      continue;
    }
    if (blob.size <= MAX_UPLOAD_BYTES - 128 * 1024) {
      finalBlob = blob;
      finalExt = item.ext;
      finalMime = item.mime;
      break;
    }
  }

  if (!finalBlob) {
    throw new Error('裁剪后图片体积仍超过 8MB，请缩小画面或更换图片后重试');
  }

  const rawStem = originalFile.name.replace(/\.[^.]+$/, '').trim() || 'cropped_image';
  const safeStem = rawStem.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 48);
  return new File([finalBlob], `${safeStem}_cropped${finalExt}`, {
    type: finalMime,
    lastModified: Date.now(),
  });
}

export function ImageCropModal({
  open,
  target,
  file,
  queueIndex = 1,
  queueTotal = 1,
  submitting = false,
  onConfirm,
  onUseOriginal,
  onSkip,
  onCancel,
}: ImageCropModalProps) {
  const [winAspect, setWinAspect] = useState<number>(() => getSafeWindowAspect());
  const presets = useMemo(() => buildAspectPresets(target, winAspect), [target, winAspect]);
  const [presetId, setPresetId] = useState<string>(presets[0].id);

  const [objectUrl, setObjectUrl] = useState<string>('');
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [imgError, setImgError] = useState<string | null>(null);
  const [exporting, setExporting] = useState<boolean>(false);

  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 620, h: 340 });
  const [zoom, setZoom] = useState<number>(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragging, setDragging] = useState<boolean>(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  // 打开弹窗时刷新当前窗口比例并重置默认预设
  useEffect(() => {
    if (!open) return;
    const freshAspect = getSafeWindowAspect();
    setWinAspect(freshAspect);
    const freshPresets = buildAspectPresets(target, freshAspect);
    setPresetId(freshPresets[0].id);
  }, [open, target]);

  // 切换待裁剪文件时生成并自动回收 Object URL，同时复位缩放与位置
  useEffect(() => {
    if (!open || !file) {
      setObjectUrl('');
      setNaturalSize({ w: 0, h: 0 });
      setImgError(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setNaturalSize({ w: 0, h: 0 });
    setImgError(null);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [open, file]);

  // 监测裁剪画布容器尺寸（适配不同窗口大小与大字号）
  useEffect(() => {
    if (!open) return;
    const node = stageRef.current;
    if (!node) return;
    const updateSize = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ w: rect.width, h: rect.height });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(node);
    return () => ro.disconnect();
  }, [open]);

  // 捕获阶段拦截 Esc 键：仅关闭裁剪窗，绝不误关底层的设置弹窗
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!submitting && !exporting) {
          onCancel();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [open, submitting, exporting, onCancel]);

  const activePreset = useMemo(
    () => presets.find((p) => p.id === presetId) ?? presets[0],
    [presets, presetId],
  );

  // 计算居中取景框尺寸（四周留出暗幕空间，便于直观看到竖图/横图被裁掉的边缘区域）
  const frameSize = useMemo(() => {
    const availW = Math.max(140, stageSize.w - 56);
    const availH = Math.max(100, stageSize.h - 48);
    let w = availW;
    let h = w / activePreset.ratio;
    if (h > availH) {
      h = availH;
      w = h * activePreset.ratio;
    }
    return { w: Math.round(w), h: Math.round(h) };
  }, [stageSize.w, stageSize.h, activePreset.ratio]);

  // 计算最小全覆盖缩放比与边界限制，确保取景框内永远不会出现空边
  const geometry = useMemo(() => {
    const { w: natW, h: natH } = naturalSize;
    if (natW <= 0 || natH <= 0) {
      return { baseScale: 1, scale: 1, maxX: 0, maxY: 0 };
    }
    const baseScale = Math.max(frameSize.w / natW, frameSize.h / natH);
    const scale = baseScale * zoom;
    const dispW = natW * scale;
    const dispH = natH * scale;
    const maxX = Math.max(0, (dispW - frameSize.w) / 2);
    const maxY = Math.max(0, (dispH - frameSize.h) / 2);
    return { baseScale, scale, maxX, maxY };
  }, [naturalSize, frameSize.w, frameSize.h, zoom]);

  const clampedOffset = useMemo(
    () => ({
      x: clamp(offset.x, -geometry.maxX, geometry.maxX),
      y: clamp(offset.y, -geometry.maxY, geometry.maxY),
    }),
    [offset.x, offset.y, geometry.maxX, geometry.maxY],
  );

  // 当预设比例或缩放变化导致位移越界时自动收敛
  useEffect(() => {
    if (clampedOffset.x !== offset.x || clampedOffset.y !== offset.y) {
      setOffset(clampedOffset);
    }
  }, [clampedOffset, offset.x, offset.y]);

  const applyZoom = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = clamp(Number(nextZoomRaw.toFixed(2)), MIN_ZOOM, MAX_ZOOM);
      setZoom((prevZoom) => {
        if (nextZoom === prevZoom) return prevZoom;
        const ratio = nextZoom / prevZoom;
        setOffset((prev) => ({
          x: prev.x * ratio,
          y: prev.y * ratio,
        }));
        return nextZoom;
      });
    },
    [],
  );

  // 非被动滚轮缩放：滚轮仅缩放图片，不误滚底层页面
  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    if (!stage) return;
    const handleWheel = (event: WheelEvent) => {
      event.preventDefault();
      const step = event.deltaY < 0 ? 0.12 : -0.12;
      setZoom((prevZoom) => {
        const nextZoom = clamp(Number((prevZoom + step).toFixed(2)), MIN_ZOOM, MAX_ZOOM);
        if (nextZoom === prevZoom) return prevZoom;
        const ratio = nextZoom / prevZoom;
        setOffset((prev) => ({
          x: prev.x * ratio,
          y: prev.y * ratio,
        }));
        return nextZoom;
      });
    };
    stage.addEventListener('wheel', handleWheel, { passive: false });
    return () => stage.removeEventListener('wheel', handleWheel);
  }, [open]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || naturalSize.w <= 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragStateRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: clampedOffset.x,
      originY: clampedOffset.y,
    };
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    setOffset({
      x: clamp(state.originX + dx, -geometry.maxX, geometry.maxX),
      y: clamp(state.originY + dy, -geometry.maxY, geometry.maxY),
    });
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const handleResetView = () => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleConfirmCrop = async () => {
    if (!file || !imgRef.current || naturalSize.w <= 0 || exporting || submitting) return;
    setExporting(true);
    setImgError(null);
    try {
      const croppedFile = await renderCroppedImageFile({
        img: imgRef.current,
        originalFile: file,
        frameW: frameSize.w,
        frameH: frameSize.h,
        scale: geometry.scale,
        offsetX: clampedOffset.x,
        offsetY: clampedOffset.y,
      });
      await onConfirm(croppedFile);
    } catch (error) {
      setImgError(error instanceof Error ? error.message : '裁剪导出失败，请重试');
    } finally {
      setExporting(false);
    }
  };

  if (!open || !file) return null;

  const isBusy = submitting || exporting;
  const isPortraitPhoto = naturalSize.h > naturalSize.w && naturalSize.w > 0;
  const originalExceedsLimit = file.size > MAX_UPLOAD_BYTES;
  const hasMultiple = queueTotal > 1;
  const titleText =
    target === 'hero' ? '裁剪首页学习大厅插画' : '裁剪软件全局背景壁纸';

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="image-crop-modal-title"
      className="fixed inset-0 z-[70] flex items-center justify-center p-4"
      style={{
        backgroundColor: 'var(--bg-overlay)',
        backdropFilter: 'blur(6px)',
        WebkitBackdropFilter: 'blur(6px)',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isBusy) {
          onCancel();
        }
      }}
    >
      <div
        className="animate-modal-enter flex max-h-[92vh] w-full max-w-[760px] flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          borderRadius: 'var(--radius-xl)',
          boxShadow: 'var(--shadow-lg)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部标题栏 */}
        <header
          className="flex shrink-0 items-center justify-between gap-3 px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              className="flex h-8 w-8 shrink-0 items-center justify-center"
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--accent)',
              }}
            >
              <Crop className="h-4 w-4" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2
                  id="image-crop-modal-title"
                  className="m-0 truncate text-[length:var(--font-size-base)] font-semibold text-[var(--text-primary)]"
                >
                  {titleText}
                </h2>
                {hasMultiple && (
                  <span
                    className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5 font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] font-medium"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      color: 'var(--accent)',
                    }}
                  >
                    第 {queueIndex} / {queueTotal} 张
                  </span>
                )}
              </div>
              <p className="mt-0.5 mb-0 truncate text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
                {file.name}
                {naturalSize.w > 0 ? ` · ${naturalSize.w} × ${naturalSize.h}` : ''}
                {isPortraitPhoto ? '（竖版图片，可上下拖动选取重点画面）' : ''}
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isBusy}
            onClick={onCancel}
            aria-label="关闭裁剪窗口"
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="h-4 w-4" strokeWidth={2} />
          </button>
        </header>

        {/* 中央交互裁剪画布 */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
          {/* 构图比例预设条 */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="mr-1 text-[length:var(--font-size-xs)] font-medium text-[var(--text-secondary)]">
                取景比例：
              </span>
              {presets.map((preset) => {
                const active = preset.id === activePreset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      setPresetId(preset.id);
                      setZoom(1);
                      setOffset({ x: 0, y: 0 });
                    }}
                    className="shrink-0 cursor-pointer whitespace-nowrap px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium transition-colors"
                    style={{
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface-subtle)',
                      border: `1px solid ${active ? 'var(--accent)' : 'var(--border-subtle)'}`,
                      color: active ? 'var(--accent)' : 'var(--text-secondary)',
                    }}
                  >
                    {preset.label}
                  </button>
                );
              })}
            </div>

            <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[length:var(--font-size-xs)] text-[var(--text-muted)]">
              <Move className="h-3.5 w-3.5" strokeWidth={2} />
              <span>拖动图片选区 · 滚轮缩放</span>
            </span>
          </div>

          {/* 交互取景画布舞台 */}
          <div
            ref={stageRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className={`relative h-[300px] w-full shrink-0 overflow-hidden select-none sm:h-[360px] ${
              dragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-default)',
              touchAction: 'none',
            }}
          >
            {/* 可拖拽缩放的原始图片层 */}
            {objectUrl && (
              <img
                ref={imgRef}
                src={objectUrl}
                alt="待裁剪预览"
                draggable={false}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  setNaturalSize({
                    w: el.naturalWidth || el.width,
                    h: el.naturalHeight || el.height,
                  });
                  setImgError(null);
                }}
                onError={() => {
                  setImgError('图片解码失败，请确认文件完整或更换其他图片重试。');
                }}
                className="pointer-events-none absolute top-1/2 left-1/2 max-w-none select-none"
                style={{
                  width: naturalSize.w > 0 ? `${naturalSize.w}px` : undefined,
                  height: naturalSize.h > 0 ? `${naturalSize.h}px` : undefined,
                  transform: `translate(-50%, -50%) translate3d(${clampedOffset.x}px, ${clampedOffset.y}px, 0) scale(${geometry.scale})`,
                  transformOrigin: 'center center',
                  opacity: naturalSize.w > 0 ? 1 : 0,
                }}
              />
            )}

            {/* 居中取景框 + 四周暗幕挖空 + 三分参考线 */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
              style={{
                width: `${frameSize.w}px`,
                height: `${frameSize.h}px`,
                borderRadius: 'var(--radius-sm)',
                border: '2px solid var(--accent)',
                boxShadow: '0 0 0 9999px var(--tour-backdrop)',
              }}
            >
              {/* 三分构图细网格 */}
              <div
                className="absolute inset-x-0 top-1/3 h-px opacity-35"
                style={{ backgroundColor: 'var(--text-on-accent)' }}
              />
              <div
                className="absolute inset-x-0 top-2/3 h-px opacity-35"
                style={{ backgroundColor: 'var(--text-on-accent)' }}
              />
              <div
                className="absolute inset-y-0 left-1/3 w-px opacity-35"
                style={{ backgroundColor: 'var(--text-on-accent)' }}
              />
              <div
                className="absolute inset-y-0 left-2/3 w-px opacity-35"
                style={{ backgroundColor: 'var(--text-on-accent)' }}
              />

              {/* 首页大厅插画构图引导：标出左侧文字区与右侧主画面焦点区 */}
              {target === 'hero' && (
                <>
                  <div
                    className="absolute inset-y-0 left-[56%] border-l border-dashed opacity-75"
                    style={{ borderColor: 'var(--accent)' }}
                  />
                  <span
                    className="absolute bottom-1.5 left-2 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--glass-bg)',
                      color: 'var(--text-primary)',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    左侧文字与按钮区
                  </span>
                  <span
                    className="absolute right-2 bottom-1.5 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--accent)',
                      color: 'var(--text-on-accent)',
                    }}
                  >
                    右侧主画面焦点区
                  </span>
                </>
              )}
            </div>

            {naturalSize.w === 0 && !imgError && (
              <div className="absolute inset-0 flex items-center justify-center gap-2 text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
                <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" strokeWidth={2} />
                <span>正在载入原图预览…</span>
              </div>
            )}
          </div>

          {/* 缩放与居中复位工具条 */}
          <div
            className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5"
            style={{
              backgroundColor: 'var(--bg-surface-subtle)',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <div className="flex min-w-[200px] flex-1 items-center gap-2.5">
              <button
                type="button"
                disabled={isBusy || zoom <= MIN_ZOOM}
                onClick={() => applyZoom(zoom - 0.15)}
                aria-label="缩小图片"
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ZoomOut className="h-4 w-4" strokeWidth={2} />
              </button>

              <input
                type="range"
                min={MIN_ZOOM}
                max={MAX_ZOOM}
                step={0.02}
                disabled={isBusy || naturalSize.w <= 0}
                value={zoom}
                onChange={(e) => applyZoom(Number(e.target.value))}
                aria-label="图片缩放倍率"
                className="w-full cursor-pointer accent-[var(--accent)] disabled:opacity-45"
              />

              <button
                type="button"
                disabled={isBusy || zoom >= MAX_ZOOM}
                onClick={() => applyZoom(zoom + 0.15)}
                aria-label="放大图片"
                className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-40"
                style={{ color: 'var(--text-secondary)' }}
              >
                <ZoomIn className="h-4 w-4" strokeWidth={2} />
              </button>

              <span className="w-12 shrink-0 text-right font-[family-name:var(--font-mono)] text-[length:var(--font-size-xs)] text-[var(--text-secondary)]">
                {Math.round(zoom * 100)}%
              </span>
            </div>

            <button
              type="button"
              disabled={isBusy || (zoom === 1 && clampedOffset.x === 0 && clampedOffset.y === 0)}
              onClick={handleResetView}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-2.5 py-1 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-45"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-secondary)',
              }}
            >
              <RotateCcw className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>居中复位</span>
            </button>
          </div>

          {imgError && (
            <p
              role="alert"
              className="m-0 text-[length:var(--font-size-xs)]"
              style={{ color: 'var(--status-bad)' }}
            >
              {imgError}
            </p>
          )}
        </div>

        {/* 底部动作栏 */}
        <footer
          className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 px-5 py-3.5"
          style={{
            borderTop: '1px solid var(--border-subtle)',
            backgroundColor: 'var(--bg-surface-subtle)',
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBusy || originalExceedsLimit}
              onClick={() => void onUseOriginal(file)}
              title={
                originalExceedsLimit
                  ? '原图超过 8MB 上限，请使用右侧「确认裁剪并上传」自动导出合规大小'
                  : '保持原始比例直接上传'
              }
              className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-secondary)',
              }}
            >
              <Upload className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
              <span>{originalExceedsLimit ? '原图超 8MB（请裁剪）' : '不裁剪直接上传'}</span>
            </button>

            {hasMultiple && onSkip && (
              <button
                type="button"
                disabled={isBusy}
                onClick={onSkip}
                className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-default)',
                  borderRadius: 'var(--radius-sm)',
                  color: 'var(--text-secondary)',
                }}
              >
                <SkipForward className="h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                <span>跳过此张</span>
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isBusy}
              onClick={onCancel}
              className="shrink-0 cursor-pointer whitespace-nowrap px-3.5 py-1.5 text-[length:var(--font-size-xs)] font-medium transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-45"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-default)',
                borderRadius: 'var(--radius-sm)',
                color: 'var(--text-secondary)',
              }}
            >
              取消
            </button>

            <button
              type="button"
              disabled={isBusy || naturalSize.w <= 0}
              onClick={() => void handleConfirmCrop()}
              className="flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap px-4 py-1.5 text-[length:var(--font-size-xs)] font-semibold transition-opacity hover:opacity-90 disabled:cursor-wait disabled:opacity-55"
              style={{
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
                borderRadius: 'var(--radius-sm)',
              }}
            >
              {isBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
              ) : (
                <Check className="h-3.5 w-3.5" strokeWidth={2.4} />
              )}
              <span>
                {isBusy
                  ? '正在上传…'
                  : hasMultiple && queueIndex < queueTotal
                    ? '裁剪并继续下一张'
                    : '确认裁剪并上传'}
              </span>
            </button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
