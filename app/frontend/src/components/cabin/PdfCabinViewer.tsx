/**
 * 原生离线 PDF 学习舱阅读器（PdfCabinViewer）。
 *
 * 核心能力：
 * 1. 基于 `pdfjs-dist` + Vite 本地 `?url` Worker 完全离线渲染（零任何外网 CDN 依赖），
 *    结合 `window.devicePixelRatio` 输出锐利高清 Canvas，小字与公式不发虚；
 * 2. 支持上一页/下一页、直接输入页码跳转、适应页宽与自由缩放、键盘左右方向键翻页；
 * 3. 自动恢复上次阅读页码并静默保存 `PUT /progress`；
 * 4. 翻页时轻量探测 `/context`，若 `is_scanned_hint === true` 自动展示温和单行条推荐看图/框选放大；
 * 5. 工具条一键触发：记本页笔记、拍当前页画面问 AI、框选公式/图表高清放大。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  AlertTriangle,
  BookOpenText,
  Camera,
  ChevronLeft,
  ChevronRight,
  Crop,
  FolderSearch,
  Maximize2,
  NotebookPen,
  RefreshCw,
  ScanSearch,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { api } from '@/api/client';
import type { ResourceContextOut, ResourceOut } from '@/types/api';
import {
  captureFullFrame,
  createAttachmentId,
  cropSourceRegion,
  isTextInputFocused,
  type CabinSeekSignal,
  type CabinVisualAttachment,
  type NormalizedCropRect,
} from '@/components/cabin/cabinUtils';
import {
  RegionCropOverlay,
  type MediaContentBox,
} from '@/components/cabin/RegionCropOverlay';

// 本地离线绑定 PDF.js Worker（打包入 frontend/dist，严禁使用外网 CDN）
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfCabinViewerProps {
  resource: ResourceOut;
  /** 外部页码跳转指令（来自笔记胶囊或 AI 回复「第 N 页」引用） */
  seekSignal: CabinSeekSignal | null;
  /** 是否有弹窗打开（禁用全局键盘翻页） */
  shortcutsDisabled?: boolean;
  /** 精简同屏模式（供右侧「配套 PDF 讲义」面板复用，隐藏记笔记与全篇总结按钮） */
  compact?: boolean;
  /** 点击「全篇总结」触发配置弹窗（仅主舞台模式展示） */
  onOpenFullSummary?: () => void;
  /** 当前文档是否已有全篇总结缓存 */
  hasSummaryCache?: boolean;
  /** 全篇总结是否正在生成中 */
  summaryRunning?: boolean;
  onProgressSynced: (updated: ResourceOut) => void;
  onAnchorChange: (page: number) => void;
  onTakeNoteAt: (page: number) => void;
  onAttachVisual: (attachment: CabinVisualAttachment) => void;
  onRelocateFile: (resource: ResourceOut) => void;
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void;
}

const MIN_ZOOM = 0.6;
const MAX_ZOOM = 2.4;
const ZOOM_STEP = 0.15;

export function PdfCabinViewer({
  resource,
  seekSignal,
  shortcutsDisabled = false,
  compact = false,
  onOpenFullSummary,
  hasSummaryCache = false,
  summaryRunning = false,
  onProgressSynced,
  onAnchorChange,
  onTakeNoteAt,
  onAttachVisual,
  onRelocateFile,
  onToast,
}: PdfCabinViewerProps) {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const contextCacheRef = useRef<Map<number, ResourceContextOut>>(new Map());
  const saveTimerRef = useRef<number | null>(null);

  const [numPages, setNumPages] = useState<number>(Math.max(0, Math.round(resource.total_value || 0)));
  const [currentPage, setCurrentPage] = useState<number>(
    Math.max(1, Math.round(resource.progress_value || 1)),
  );
  const [pageInput, setPageInput] = useState<string>(
    String(Math.max(1, Math.round(resource.progress_value || 1))),
  );
  const [zoomMode, setZoomMode] = useState<'fit-width' | 'manual'>('fit-width');
  const [zoomScale, setZoomScale] = useState<number>(1.0);
  const [containerWidth, setContainerWidth] = useState<number>(760);

  const [docLoading, setDocLoading] = useState<boolean>(true);
  const [pageRendering, setPageRendering] = useState<boolean>(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState<number>(0);

  const [cropMode, setCropMode] = useState<boolean>(false);
  const [canvasCssSize, setCanvasCssSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [pageContext, setPageContext] = useState<ResourceContextOut | null>(null);

  const latestPageRef = useRef<number>(currentPage);
  const latestTotalRef = useRef<number>(numPages);
  const resourceRef = useRef<ResourceOut>(resource);
  latestPageRef.current = currentPage;
  latestTotalRef.current = numPages;
  resourceRef.current = resource;

  // 监测阅读容器宽度，驱动「适应页宽」平滑缩放
  useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const syncWidth = () => {
      const padding = compact ? 20 : 40;
      const minWidth = compact ? 240 : 320;
      const next = Math.max(minWidth, el.clientWidth - padding);
      setContainerWidth(next);
    };
    syncWidth();
    const ro = new ResizeObserver(syncWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [compact]);

  // 加载 PDF 文档（零外网，直接流式拉取本地后端 `/api/resources/{id}/stream`）
  useEffect(() => {
    let cancelled = false;
    contextCacheRef.current.clear();
    setPageContext(null);
    setCropMode(false);

    if (!resource.file_exists) {
      setDocLoading(false);
      setPdfError(null);
      return;
    }

    setDocLoading(true);
    setPdfError(null);

    const streamUrl = `${api.getResourceStreamUrl(resource.id)}${reloadSeq > 0 ? `?r=${reloadSeq}` : ''}`;
    const loadingTask = pdfjsLib.getDocument({
      url: streamUrl,
      disableAutoFetch: false,
      disableStream: false,
    });

    void loadingTask.promise
      .then((doc) => {
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        pdfDocRef.current = doc;
        const snapshot = resourceRef.current;
        const total = doc.numPages;
        const resumePage = Math.max(1, Math.min(total, Math.round(snapshot.progress_value || 1)));

        setNumPages(total);
        setCurrentPage(resumePage);
        setPageInput(String(resumePage));
        latestPageRef.current = resumePage;
        latestTotalRef.current = total;
        onAnchorChange(resumePage);
        setDocLoading(false);

        if (total > 0 && Math.round(snapshot.total_value || 0) !== total) {
          void api
            .saveResourceProgress(snapshot.id, {
              progress_value: resumePage,
              total_value: total,
            })
            .then(onProgressSynced)
            .catch(() => undefined);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : '';
        if (name === 'PasswordException') {
          setPdfError('该 PDF 文档已加密需要密码，暂不支持直接解密阅读，请解除密码保护后再试。');
        } else {
          setPdfError('无法加载该 PDF 文档（文件可能已损坏、被占用或已移动），可尝试重新定位路径或重试。');
        }
        setDocLoading(false);
      });

    const closingResourceId = resource.id;
    const closingExists = resource.file_exists;

    return () => {
      cancelled = true;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // 忽略取消异常
        }
        renderTaskRef.current = null;
      }
      if (pdfDocRef.current) {
        void pdfDocRef.current.cleanup();
        pdfDocRef.current = null;
      }
      void loadingTask.destroy().catch(() => undefined);

      if (closingExists && latestPageRef.current >= 1) {
        void api
          .saveResourceProgress(closingResourceId, {
            progress_value: latestPageRef.current,
            ...(latestTotalRef.current > 0 ? { total_value: latestTotalRef.current } : {}),
          })
          .catch(() => undefined);
      }
    };
  }, [
    resource.id,
    resource.file_exists,
    resource.source_path,
    reloadSeq,
    onAnchorChange,
    onProgressSynced,
  ]);

  // 渲染当前页到高清 Canvas（自动适配 devicePixelRatio 防模糊）
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || docLoading || pdfError || !resource.file_exists) return;

    let cancelled = false;
    setPageRendering(true);

    if (renderTaskRef.current) {
      try {
        renderTaskRef.current.cancel();
      } catch {
        // 忽略旧任务取消
      }
      renderTaskRef.current = null;
    }

    void doc
      .getPage(currentPage)
      .then((page) => {
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const effectiveScale =
          zoomMode === 'fit-width'
            ? Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, containerWidth / baseViewport.width))
            : zoomScale;

        const cssViewport = page.getViewport({ scale: effectiveScale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        const renderViewport = page.getViewport({ scale: effectiveScale * dpr });

        canvas.width = Math.max(1, Math.floor(renderViewport.width));
        canvas.height = Math.max(1, Math.floor(renderViewport.height));
        const cssW = Math.max(1, Math.floor(cssViewport.width));
        const cssH = Math.max(1, Math.floor(cssViewport.height));
        canvas.style.width = `${cssW}px`;
        canvas.style.height = `${cssH}px`;
        setCanvasCssSize({ width: cssW, height: cssH });

        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        const task = page.render({
          canvasContext: ctx,
          viewport: renderViewport,
          canvas,
        });
        renderTaskRef.current = task;
        return task.promise;
      })
      .then(() => {
        if (!cancelled) {
          setPageRendering(false);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : '';
        if (name === 'RenderingCancelledException') return;
        setPageRendering(false);
      });

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // 忽略
        }
      }
    };
  }, [currentPage, numPages, zoomMode, zoomScale, containerWidth, docLoading, pdfError, resource.file_exists]);

  // 翻页时轻量探测 0 Token 上下文，自动发现扫描版页面并提示一键看图/框选
  useEffect(() => {
    if (docLoading || !resource.file_exists || numPages <= 0) return;

    const cached = contextCacheRef.current.get(currentPage);
    if (cached) {
      setPageContext(cached);
      return;
    }

    let cancelled = false;
    void api
      .getResourceContext(resource.id, { at: currentPage, window: 1 })
      .then((ctx) => {
        if (cancelled) return;
        contextCacheRef.current.set(currentPage, ctx);
        setPageContext(ctx);
      })
      .catch(() => {
        if (!cancelled) {
          setPageContext(null);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [resource.id, resource.file_exists, currentPage, numPages, docLoading]);

  // 切换页码统一方法 + 防抖静默保存阅读进度
  const goToPage = useCallback(
    (target: number) => {
      if (numPages <= 0) return;
      const clamped = Math.max(1, Math.min(numPages, Math.round(target)));
      setCurrentPage(clamped);
      setPageInput(String(clamped));
      setCropMode(false);
      latestPageRef.current = clamped;
      onAnchorChange(clamped);
      scrollerRef.current?.scrollTo({ top: 0, behavior: 'smooth' });

      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        void api
          .saveResourceProgress(resource.id, {
            progress_value: clamped,
            total_value: numPages,
          })
          .then(onProgressSynced)
          .catch(() => undefined);
      }, 450);
    },
    [numPages, onAnchorChange, onProgressSynced, resource.id],
  );

  // 响应外部页码跳转信号
  useEffect(() => {
    if (!seekSignal || numPages <= 0) return;
    goToPage(seekSignal.value);
  }, [seekSignal, numPages, goToPage]);

  // 键盘左右键翻页（防输入框误触；同屏精简讲义模式下禁用全局监听避免与主视频抢方向键）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shortcutsDisabled || compact || cropMode || docLoading || numPages <= 1) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTextInputFocused(event.target)) return;

      if (event.code === 'ArrowLeft') {
        event.preventDefault();
        goToPage(currentPage - 1);
      } else if (event.code === 'ArrowRight') {
        event.preventDefault();
        goToPage(currentPage + 1);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [shortcutsDisabled, compact, cropMode, docLoading, numPages, currentPage, goToPage]);

  const handlePageFormSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const parsed = Number(pageInput);
      if (Number.isFinite(parsed) && parsed >= 1) {
        goToPage(parsed);
      } else {
        setPageInput(String(currentPage));
      }
    },
    [currentPage, goToPage, pageInput],
  );

  const handleCapturePage = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
      onToast('当前页面正在渲染，请稍候再拍图', 'warning');
      return;
    }
    try {
      const snapped = captureFullFrame(canvas, 1050, 0.85);
      onAttachVisual({
        id: createAttachmentId(compact ? 'handout-frame' : 'pframe'),
        mode: 'frame',
        dataUrl: snapped.dataUrl,
        width: snapped.width,
        height: snapped.height,
        anchorValue: currentPage,
        anchorLabel: compact ? `配套讲义 第 ${currentPage} 页` : `第 ${currentPage} 页`,
        caption: compact
          ? `配套讲义 第 ${currentPage} 页整页画面`
          : `PDF 第 ${currentPage} 页整页画面`,
      });
      onToast(
        compact
          ? `已拍摄配套讲义第 ${currentPage} 页，已切换至视觉助教`
          : `已拍摄第 ${currentPage} 页画面，可直接向右侧助教提问`,
        'success',
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '拍摄页面失败，请重试', 'error');
    }
  }, [compact, currentPage, onAttachVisual, onToast]);

  const handleConfirmCrop = useCallback(
    (normRect: NormalizedCropRect) => {
      setCropMode(false);
      const canvas = canvasRef.current;
      if (!canvas) return;
      try {
        const cropped = cropSourceRegion(canvas, normRect, 1050, 0.85);
        onAttachVisual({
          id: createAttachmentId(compact ? 'handout-crop' : 'pcrop'),
          mode: 'crop',
          dataUrl: cropped.dataUrl,
          width: cropped.width,
          height: cropped.height,
          anchorValue: currentPage,
          anchorLabel: compact ? `配套讲义 第 ${currentPage} 页` : `第 ${currentPage} 页`,
          caption: compact
            ? `配套讲义 第 ${currentPage} 页公式框选（${cropped.width}×${cropped.height}）`
            : `PDF 第 ${currentPage} 页局部高清框选（${cropped.width}×${cropped.height}）`,
        });
        onToast(
          compact
            ? '讲义公式高清裁切图已附带至视觉助教'
            : '公式/图表高清裁切图已附带至右侧助教',
          'success',
        );
      } catch (err) {
        onToast(err instanceof Error ? err.message : '框选裁切失败，请重试', 'error');
      }
    },
    [compact, currentPage, onAttachVisual, onToast],
  );

  const cropBox: MediaContentBox | null =
    canvasCssSize.width > 0 && canvasCssSize.height > 0
      ? { left: 0, top: 0, width: canvasCssSize.width, height: canvasCssSize.height }
      : null;

  const fileMissing = !resource.file_exists;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ==================== 扫描版 PDF 轻量单行提示条 ==================== */}
      {!fileMissing && !pdfError && pageContext?.is_scanned_hint && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-[length:var(--font-size-xs)]"
          style={{
            backgroundColor: 'var(--warm-wood-soft)',
            borderBottom: '1px solid var(--border-subtle)',
            color: 'var(--text-primary)',
          }}
        >
          <span className="inline-flex items-center gap-2">
            <ScanSearch
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--warm-wood)' }}
              strokeWidth={2}
            />
            <span>本页疑似扫描件或公式密集（可提取文字较少），推荐一键看图或框选放大问 AI</span>
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleCapturePage}
              className="cursor-pointer px-2.5 py-0.5 font-semibold transition-colors hover:opacity-90"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-default)',
                color: 'var(--accent)',
              }}
            >
              拍当前页
            </button>
            <button
              type="button"
              onClick={() => setCropMode(true)}
              className="cursor-pointer px-2.5 py-0.5 font-semibold transition-opacity hover:opacity-90"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--accent)',
                color: 'var(--text-on-accent)',
              }}
            >
              框选放大
            </button>
          </div>
        </div>
      )}

      {/* ==================== PDF 高清画布滚动区 ==================== */}
      <div
        ref={scrollerRef}
        className={`cabin-pdf-scroller ${compact ? 'cabin-pdf-scroller-compact' : ''}`}
      >
        {fileMissing || pdfError ? (
          <div className="my-auto flex max-w-md flex-col items-center gap-3 px-6 py-8 text-center">
            <div
              className="flex h-12 w-12 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--status-off-soft)',
                border: '1px solid var(--status-off-border)',
                color: 'var(--status-off)',
              }}
            >
              <AlertTriangle className="h-6 w-6" strokeWidth={1.8} />
            </div>
            <h3 className="text-[length:var(--font-size-base)] font-semibold">
              {fileMissing ? '硬盘上的 PDF 原文件未找到' : 'PDF 文档打开失败'}
            </h3>
            <p
              className="text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {fileMissing
                ? '原 PDF 文件可能已被移动或重命名，阅读进度与所有页码笔记均已完整保留，重新定位文件即可恢复阅读。'
                : pdfError}
            </p>
            <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={() => onRelocateFile(resource)}
                className="cabin-tool-btn cabin-tool-btn-primary"
              >
                <FolderSearch className="h-3.5 w-3.5" strokeWidth={2} />
                <span>重新定位本地路径</span>
              </button>
              {!fileMissing && (
                <button
                  type="button"
                  onClick={() => setReloadSeq((s) => s + 1)}
                  className="cabin-tool-btn"
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>重试加载</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="cabin-pdf-canvas-frame">
            {docLoading && (
              <div
                className="flex h-[480px] w-[360px] flex-col items-center justify-center gap-2 text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-secondary)' }}
              >
                <RefreshCw className="h-5 w-5 animate-spin" style={{ color: 'var(--accent)' }} />
                <span>正在离线解析本地 PDF 文档…</span>
              </div>
            )}

            <canvas
              ref={canvasRef}
              className={docLoading ? 'hidden' : 'block'}
              style={{ opacity: pageRendering ? 0.84 : 1, transition: 'opacity 120ms ease' }}
            />

            <RegionCropOverlay
              active={cropMode && !docLoading}
              contentBox={cropBox}
              hintText="拖拽框选 PDF 公式、定理或图表，松手即刻高清放大问 AI"
              onConfirm={handleConfirmCrop}
              onCancel={() => setCropMode(false)}
            />
          </div>
        )}
      </div>

      {/* ==================== 底部翻页、缩放与视觉助教动作条 ==================== */}
      <div className={`cabin-action-toolbar ${compact ? 'cabin-action-toolbar-compact' : ''}`}>
        <div className="flex flex-wrap items-center gap-1.5">
          {!compact && (
            <button
              type="button"
              disabled={fileMissing || docLoading}
              onClick={() => onTakeNoteAt(currentPage)}
              className="cabin-tool-btn cabin-tool-btn-primary"
            >
              <NotebookPen className="h-3.5 w-3.5" strokeWidth={2} />
              <span>记第 {currentPage} 页笔记</span>
            </button>
          )}

          {!compact && onOpenFullSummary && (
            <button
              type="button"
              disabled={fileMissing || docLoading || Boolean(pdfError) || summaryRunning}
              onClick={onOpenFullSummary}
              className="cabin-tool-btn cabin-summary-btn"
              title="0 视觉 Token 抽取选定页码正文并生成结构化章节/全篇总结（自动持久化缓存）"
            >
              <BookOpenText className="h-3.5 w-3.5" strokeWidth={2} />
              <span>{summaryRunning ? '总结生成中…' : '全篇总结'}</span>
              {hasSummaryCache && !summaryRunning && (
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--status-on)' }}
                  title="已保存本地全篇总结"
                />
              )}
            </button>
          )}

          <button
            type="button"
            disabled={fileMissing || docLoading || Boolean(pdfError)}
            onClick={handleCapturePage}
            className="cabin-tool-btn"
            title={compact ? '拍下当前讲义页画面，自动切到视觉助教提问' : '拍当前页画面附带给视觉助教'}
          >
            <Camera className="h-3.5 w-3.5" strokeWidth={2} />
            <span>{compact ? '拍讲义页' : '拍当前页问 AI'}</span>
          </button>

          <button
            type="button"
            disabled={fileMissing || docLoading || Boolean(pdfError)}
            onClick={() => setCropMode((prev) => !prev)}
            className={`cabin-tool-btn ${cropMode ? 'cabin-tool-btn-active' : ''}`}
            title="拖拽框选公式或图表局部高清放大，自动发给视觉助教"
          >
            <Crop className="h-3.5 w-3.5" strokeWidth={2} />
            <span>
              {cropMode ? '退出框选' : compact ? '框选公式' : '框选公式/图表放大'}
            </span>
          </button>
        </div>

        {/* 右侧：翻页与缩放控制 */}
        <div className="flex flex-wrap items-center gap-2">
          {/* 翻页器 */}
          <div
            className="inline-flex items-center gap-1 px-1.5 py-0.5"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              disabled={currentPage <= 1 || docLoading}
              onClick={() => goToPage(currentPage - 1)}
              title="上一页（←）"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={2} />
            </button>

            <form onSubmit={handlePageFormSubmit} className="inline-flex items-center gap-1">
              <input
                type="text"
                inputMode="numeric"
                value={pageInput}
                onChange={(e) => setPageInput(e.target.value.replace(/[^\d]/g, ''))}
                onBlur={handlePageFormSubmit}
                aria-label="当前页码"
                className="cabin-focus-ring w-11 px-1.5 py-0.5 text-center font-mono text-[length:var(--font-size-xs)] font-semibold"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  backgroundColor: 'var(--bg-surface-elevated)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                }}
              />
              <span
                className="pr-1 font-mono text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                / {numPages || '—'}
              </span>
            </form>

            <button
              type="button"
              disabled={numPages <= 0 || currentPage >= numPages || docLoading}
              onClick={() => goToPage(currentPage + 1)}
              title="下一页（→）"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ChevronRight className="h-4 w-4" strokeWidth={2} />
            </button>
          </div>

          {/* 缩放器 */}
          <div
            className="inline-flex items-center gap-0.5 px-1 py-0.5"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              onClick={() => {
                setZoomMode('manual');
                setZoomScale((prev) => Math.max(MIN_ZOOM, Number((prev - ZOOM_STEP).toFixed(2))));
              }}
              title="缩小"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-hover)]"
            >
              <ZoomOut className="h-3.5 w-3.5" strokeWidth={2} />
            </button>

            <button
              type="button"
              onClick={() => setZoomMode('fit-width')}
              title="自动适应页宽"
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-1.5 py-0.5 text-[11px] font-semibold"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor:
                  zoomMode === 'fit-width' ? 'var(--bg-surface-elevated)' : 'transparent',
                color: zoomMode === 'fit-width' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <Maximize2 className="h-3 w-3" strokeWidth={2} />
              <span>{zoomMode === 'fit-width' ? '适宽' : `${Math.round(zoomScale * 100)}%`}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setZoomMode('manual');
                setZoomScale((prev) => Math.min(MAX_ZOOM, Number((prev + ZOOM_STEP).toFixed(2))));
              }}
              title="放大"
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-hover)]"
            >
              <ZoomIn className="h-3.5 w-3.5" strokeWidth={2} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
