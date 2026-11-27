/**
 * 原生本地视频学习舱播放器（VideoCabinPlayer）。
 *
 * 核心能力：
 * 1. 通过后端 HTTP 206 分片流 `/api/resources/{id}/stream` 零拷贝流畅播放本地大视频，
 *    可选挂载 `/api/resources/{id}/subtitle` WebVTT 外挂字幕并支持一键显隐切换；
 * 2. 自动恢复上次断点 `progress_value`，`loadedmetadata` 后自动回填真实总时长，
 *    播放中每 5 秒防抖 + 暂停/切换/卸载时静默保存进度；
 * 3. 倍速切换（0.75x~2.0x）与防输入框误触快捷键（Space 播放/暂停、←/→ ±5 秒）；
 * 4. 下方动作工具条一键触发：记此刻笔记、拍当前帧问 AI、框选局部高清放大、本段智能分镜；
 * 5. 冷门编码或原文件丢失触发 `onError` 时展示温润中文指引与重新定位入口，绝不黑框卡死。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpenText,
  Camera,
  Captions,
  Crop,
  FolderSearch,
  Gauge,
  Grid3x3,
  NotebookPen,
  RefreshCw,
  X,
} from 'lucide-react';
import { api } from '@/api/client';
import type { ResourceOut } from '@/types/api';
import {
  captureFullFrame,
  createAttachmentId,
  cropSourceRegion,
  formatSeconds,
  isTextInputFocused,
  type CabinSeekSignal,
  type CabinVisualAttachment,
  type NormalizedCropRect,
  type StoryboardPreset,
} from '@/components/cabin/cabinUtils';
import {
  RegionCropOverlay,
  type MediaContentBox,
} from '@/components/cabin/RegionCropOverlay';
import {
  STORYBOARD_PRESETS,
  type StoryboardProgressInfo,
} from '@/components/cabin/storyboardEngine';

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2] as const;
const PROGRESS_SAVE_INTERVAL_MS = 5000;

export interface VideoCabinPlayerProps {
  resource: ResourceOut;
  /** 外部跳转指令（来自笔记胶囊、分镜时间胶囊或 AI 回复引用） */
  seekSignal: CabinSeekSignal | null;
  /** 是否有弹窗打开（打开弹窗时禁用全局键盘快捷键） */
  shortcutsDisabled?: boolean;
  /** 当前分镜预设档位 */
  storyboardPreset: StoryboardPreset;
  /** 分镜生成中进度信息（非空时展示底部轻量进度条） */
  storyboardProgress: StoryboardProgressInfo | null;
  /** 进度向父级同步（实时刷新左侧资料库进度条） */
  onProgressSynced: (updated: ResourceOut) => void;
  /** 实时回传当前播放秒数（供笔记与助教读取当前锚点） */
  onAnchorChange: (seconds: number) => void;
  /** 点击「记此刻笔记」 */
  onTakeNoteAt: (seconds: number) => void;
  /** 拍当前帧或框选高清裁切完成后附带到右侧助教 */
  onAttachVisual: (attachment: CabinVisualAttachment) => void;
  /** 触发离屏智能分镜生成 */
  onRequestStoryboard: (anchorTime: number, duration: number) => void;
  /** 取消正在生成的分镜 */
  onCancelStoryboard: () => void;
  /** 原文件缺失或编码不支持时快捷重新定位路径 */
  onRelocateFile: (resource: ResourceOut) => void;
  /** 点击「全篇总结」打开预算确认与范围设置弹窗 */
  onOpenFullSummary?: () => void;
  /** 当前视频是否已有持久化的全篇总结缓存 */
  hasSummaryCache?: boolean;
  /** 全篇总结是否正在生成中 */
  summaryRunning?: boolean;
  /** 视频元数据加载后回传真实总时长（秒） */
  onDurationChange?: (durationSeconds: number) => void;
  /** 轻提示通知 */
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void;
}

/** 计算 `object-contain` 视频在父容器中的真实画面渲染区域（精准去除上下或左右黑边）。 */
function measureVideoContentBox(
  viewportEl: HTMLElement | null,
  videoEl: HTMLVideoElement | null,
): MediaContentBox | null {
  if (!viewportEl || !videoEl) return null;
  const vpRect = viewportEl.getBoundingClientRect();
  const vidRect = videoEl.getBoundingClientRect();
  if (vidRect.width <= 0 || vidRect.height <= 0) return null;

  const vw = videoEl.videoWidth || vidRect.width;
  const vh = videoEl.videoHeight || vidRect.height;
  const videoAspect = vw / vh;
  const elemAspect = vidRect.width / vidRect.height;

  let drawW = vidRect.width;
  let drawH = vidRect.height;
  let offsetX = 0;
  let offsetY = 0;

  if (videoAspect > elemAspect) {
    drawH = vidRect.width / videoAspect;
    offsetY = (vidRect.height - drawH) / 2;
  } else if (videoAspect < elemAspect) {
    drawW = vidRect.height * videoAspect;
    offsetX = (vidRect.width - drawW) / 2;
  }

  return {
    left: vidRect.left - vpRect.left + offsetX,
    top: vidRect.top - vpRect.top + offsetY,
    width: drawW,
    height: drawH,
  };
}

export function VideoCabinPlayer({
  resource,
  seekSignal,
  shortcutsDisabled = false,
  storyboardPreset,
  storyboardProgress,
  onProgressSynced,
  onAnchorChange,
  onTakeNoteAt,
  onAttachVisual,
  onRequestStoryboard,
  onCancelStoryboard,
  onRelocateFile,
  onOpenFullSummary,
  hasSummaryCache = false,
  summaryRunning = false,
  onDurationChange,
  onToast,
}: VideoCabinPlayerProps) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  const [currentTime, setCurrentTime] = useState<number>(resource.progress_value || 0);
  const [duration, setDuration] = useState<number>(resource.total_value || 0);
  const [playbackRate, setPlaybackRate] = useState<number>(1);
  const [subtitlesVisible, setSubtitlesVisible] = useState<boolean>(resource.has_subtitle);
  const [cropMode, setCropMode] = useState<boolean>(false);
  const [cropBox, setCropBox] = useState<MediaContentBox | null>(null);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [reloadSeq, setReloadSeq] = useState<number>(0);

  // 用 ref 持有最新进度与保存节流标记，确保切换资料或卸载时零遗漏落盘
  const latestTimeRef = useRef<number>(resource.progress_value || 0);
  const latestDurationRef = useRef<number>(resource.total_value || 0);
  const lastSavedAtRef = useRef<number>(0);
  const lastSavedSecRef = useRef<number>(resource.progress_value || 0);
  const restoredForIdRef = useRef<number | null>(null);
  const resourceRef = useRef<ResourceOut>(resource);
  resourceRef.current = resource;

  const streamUrl = `${api.getResourceStreamUrl(resource.id)}${reloadSeq > 0 ? `?r=${reloadSeq}` : ''}`;
  const subtitleUrl = api.getResourceSubtitleUrl(resource.id);

  /** 静默保存播放进度到后端数据库（不打扰观影，异常静默吞掉）。 */
  const persistProgress = useCallback(
    async (sec: number, dur: number, force = false) => {
      const target = resourceRef.current;
      if (!target.file_exists) return;
      const cleanSec = Number.isFinite(sec) ? Math.max(0, Number(sec.toFixed(1))) : 0;
      const cleanDur = Number.isFinite(dur) && dur > 0 ? Number(dur.toFixed(1)) : undefined;

      const now = Date.now();
      if (
        !force &&
        now - lastSavedAtRef.current < PROGRESS_SAVE_INTERVAL_MS &&
        Math.abs(cleanSec - lastSavedSecRef.current) < 2
      ) {
        return;
      }

      lastSavedAtRef.current = now;
      lastSavedSecRef.current = cleanSec;
      try {
        const updated = await api.saveResourceProgress(target.id, {
          progress_value: cleanSec,
          ...(cleanDur !== undefined ? { total_value: cleanDur } : {}),
        });
        onProgressSynced(updated);
      } catch {
        // 静默忽略偶发保存抖动，避免干扰视频播放
      }
    },
    [onProgressSynced],
  );

  // 切换视频资料时重置状态；卸载前保存当前断点
  useEffect(() => {
    setMediaError(null);
    setCropMode(false);
    setCurrentTime(resource.progress_value || 0);
    setDuration(resource.total_value || 0);
    setSubtitlesVisible(resource.has_subtitle);
    latestTimeRef.current = resource.progress_value || 0;
    latestDurationRef.current = resource.total_value || 0;
    lastSavedSecRef.current = resource.progress_value || 0;
    lastSavedAtRef.current = 0;
    restoredForIdRef.current = null;
    onAnchorChange(resource.progress_value || 0);
    onDurationChange?.(resource.total_value || 0);

    const closingResourceId = resource.id;
    const closingFileExists = resource.file_exists;
    return () => {
      if (!closingFileExists) return;
      const finalSec = latestTimeRef.current;
      const finalDur = latestDurationRef.current;
      if (finalSec > 0 || finalDur > 0) {
        void api
          .saveResourceProgress(closingResourceId, {
            progress_value: Math.max(0, Number(finalSec.toFixed(1))),
            ...(finalDur > 0 ? { total_value: Number(finalDur.toFixed(1)) } : {}),
          })
          .catch(() => undefined);
      }
    };
  }, [resource.id, resource.file_exists, resource.source_path, onAnchorChange, onDurationChange]);

  // 同步字幕轨道显隐态
  const applySubtitleTrackMode = useCallback((visible: boolean) => {
    const videoEl = videoRef.current;
    if (!videoEl || !videoEl.textTracks) return;
    for (let i = 0; i < videoEl.textTracks.length; i++) {
      videoEl.textTracks[i].mode = visible ? 'showing' : 'hidden';
    }
  }, []);

  useEffect(() => {
    applySubtitleTrackMode(subtitlesVisible);
  }, [subtitlesVisible, resource.has_subtitle, applySubtitleTrackMode]);

  // 响应外部跳转信号（点击笔记胶囊、分镜胶囊或 AI 回复时间戳）
  useEffect(() => {
    if (!seekSignal) return;
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const maxSec =
      Number.isFinite(videoEl.duration) && videoEl.duration > 0
        ? Math.max(0, videoEl.duration - 0.1)
        : Math.max(0, seekSignal.value);
    const targetSec = Math.max(0, Math.min(maxSec, seekSignal.value));
    try {
      videoEl.currentTime = targetSec;
      setCurrentTime(targetSec);
      latestTimeRef.current = targetSec;
      onAnchorChange(targetSec);
    } catch {
      // 元数据未就绪时忽略
    }
  }, [seekSignal, onAnchorChange]);

  // 框选模式下实时追踪视频画面真实渲染区域（窗口缩放时不错位）
  useEffect(() => {
    if (!cropMode) {
      setCropBox(null);
      return;
    }
    const updateBox = () => {
      setCropBox(measureVideoContentBox(viewportRef.current, videoRef.current));
    };
    updateBox();
    const ro = new ResizeObserver(updateBox);
    if (viewportRef.current) {
      ro.observe(viewportRef.current);
    }
    window.addEventListener('resize', updateBox);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', updateBox);
    };
  }, [cropMode]);

  // 键盘快捷键：Space 播放/暂停，ArrowLeft/ArrowRight ±5 秒（严防输入框误触）
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (shortcutsDisabled || cropMode || mediaError || !resource.file_exists) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (isTextInputFocused(event.target)) return;
      const videoEl = videoRef.current;
      if (!videoEl) return;

      if (event.code === 'Space') {
        event.preventDefault();
        if (videoEl.paused) {
          void videoEl.play().catch(() => undefined);
        } else {
          videoEl.pause();
        }
      } else if (event.code === 'ArrowLeft') {
        event.preventDefault();
        const next = Math.max(0, videoEl.currentTime - 5);
        videoEl.currentTime = next;
        setCurrentTime(next);
        latestTimeRef.current = next;
        onAnchorChange(next);
      } else if (event.code === 'ArrowRight') {
        event.preventDefault();
        const maxDur = Number.isFinite(videoEl.duration) ? videoEl.duration : videoEl.currentTime + 5;
        const next = Math.min(maxDur, videoEl.currentTime + 5);
        videoEl.currentTime = next;
        setCurrentTime(next);
        latestTimeRef.current = next;
        onAnchorChange(next);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [shortcutsDisabled, cropMode, mediaError, resource.file_exists, onAnchorChange]);

  const handleLoadedMetadata = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    setMediaError(null);
    videoEl.playbackRate = playbackRate;

    const realDur = Number.isFinite(videoEl.duration) && videoEl.duration > 0 ? videoEl.duration : 0;
    if (realDur > 0) {
      setDuration(realDur);
      latestDurationRef.current = realDur;
      onDurationChange?.(realDur);
    }

    // 首次加载该资料时恢复上次断点
    if (restoredForIdRef.current !== resource.id) {
      restoredForIdRef.current = resource.id;
      const resumeSec = resource.progress_value || 0;
      if (resumeSec > 1 && (realDur <= 0 || resumeSec < realDur - 1.5)) {
        try {
          videoEl.currentTime = resumeSec;
          setCurrentTime(resumeSec);
          latestTimeRef.current = resumeSec;
          onAnchorChange(resumeSec);
        } catch {
          // 忽略浏览器早期 seek 限制
        }
      }
      // 如果后端还未记录真实总时长（初始 0），立刻回填
      if (realDur > 0 && Math.abs(realDur - (resource.total_value || 0)) > 1) {
        void persistProgress(resumeSec, realDur, true);
      }
    }

    applySubtitleTrackMode(subtitlesVisible);
  }, [
    applySubtitleTrackMode,
    onAnchorChange,
    onDurationChange,
    persistProgress,
    playbackRate,
    resource.id,
    resource.progress_value,
    resource.total_value,
    subtitlesVisible,
  ]);

  const handleTimeUpdate = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    const sec = videoEl.currentTime || 0;
    const dur = Number.isFinite(videoEl.duration) ? videoEl.duration : latestDurationRef.current;
    setCurrentTime(sec);
    latestTimeRef.current = sec;
    if (dur > 0) {
      latestDurationRef.current = dur;
    }
    onAnchorChange(sec);

    if (Date.now() - lastSavedAtRef.current >= PROGRESS_SAVE_INTERVAL_MS) {
      void persistProgress(sec, dur, false);
    }
  }, [onAnchorChange, persistProgress]);

  const handlePause = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    void persistProgress(
      videoEl.currentTime || 0,
      Number.isFinite(videoEl.duration) ? videoEl.duration : latestDurationRef.current,
      true,
    );
  }, [persistProgress]);

  const handleRateChange = useCallback((rate: number) => {
    setPlaybackRate(rate);
    if (videoRef.current) {
      videoRef.current.playbackRate = rate;
    }
  }, []);

  const handleCaptureFrame = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) {
      onToast('请等待视频画面加载完成后再拍当前帧', 'warning');
      return;
    }
    try {
      const snapped = captureFullFrame(videoEl, 1050, 0.85);
      const sec = videoEl.currentTime || 0;
      const label = formatSeconds(sec);
      onAttachVisual({
        id: createAttachmentId('vframe'),
        mode: 'frame',
        dataUrl: snapped.dataUrl,
        width: snapped.width,
        height: snapped.height,
        anchorValue: sec,
        anchorLabel: label,
        caption: `视频原画 · ${label}`,
      });
      onToast(`已截取 ${label} 清晰原画，可直接向右侧助教提问`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '截帧失败，请稍后重试', 'error');
    }
  }, [onAttachVisual, onToast]);

  const handleToggleCropMode = useCallback(() => {
    const videoEl = videoRef.current;
    if (!videoEl || videoEl.readyState < 2 || videoEl.videoWidth <= 0) {
      onToast('请等待视频画面就绪后再框选局部放大', 'warning');
      return;
    }
    if (!cropMode) {
      videoEl.pause();
      setCropMode(true);
    } else {
      setCropMode(false);
    }
  }, [cropMode, onToast]);

  const handleConfirmCrop = useCallback(
    (normRect: NormalizedCropRect) => {
      setCropMode(false);
      const videoEl = videoRef.current;
      if (!videoEl) return;
      try {
        const cropped = cropSourceRegion(videoEl, normRect, 1050, 0.85);
        const sec = videoEl.currentTime || 0;
        const label = formatSeconds(sec);
        onAttachVisual({
          id: createAttachmentId('vcrop'),
          mode: 'crop',
          dataUrl: cropped.dataUrl,
          width: cropped.width,
          height: cropped.height,
          anchorValue: sec,
          anchorLabel: label,
          caption: `局部高清框选 · ${label}（${cropped.width}×${cropped.height}）`,
        });
        onToast('局部高清放大图已附带至右侧助教', 'success');
      } catch (err) {
        onToast(err instanceof Error ? err.message : '框选裁切失败，请重试', 'error');
      }
    },
    [onAttachVisual, onToast],
  );

  const handleVideoError = useCallback(() => {
    setMediaError(
      '当前视频暂时无法在内置播放器中解码（可能为本地文件已移动，或编码格式如 H.265/HEVC/特殊封装不被系统 WebView2 支持）。可尝试重新定位文件，或转为 H.264 MP4 后学习。',
    );
  }, []);

  const presetSpec = STORYBOARD_PRESETS[storyboardPreset];
  const fileMissing = !resource.file_exists;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ==================== 视频画布主舞台 ==================== */}
      <div ref={viewportRef} className="cabin-media-viewport">
        {fileMissing || mediaError ? (
          <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-6 py-8 text-center">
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
              {fileMissing ? '硬盘上的原视频文件未找到' : '视频解码遇到兼容问题'}
            </h3>
            <p
              className="text-[length:var(--font-size-xs)] leading-relaxed"
              style={{ color: 'var(--text-secondary)' }}
            >
              {fileMissing
                ? '原文件可能已被移动、重命名或位于未接入的移动硬盘。你的观看进度与全部学习笔记都完好保存在本地，重新指定文件路径即可继续。'
                : mediaError}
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
                  onClick={() => {
                    setMediaError(null);
                    setReloadSeq((s) => s + 1);
                  }}
                  className="cabin-tool-btn"
                >
                  <RefreshCw className="h-3.5 w-3.5" strokeWidth={2} />
                  <span>重试加载</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <>
            <video
              key={`${resource.id}-${reloadSeq}`}
              ref={videoRef}
              src={streamUrl}
              preload="metadata"
              controls={!cropMode}
              playsInline
              crossOrigin="anonymous"
              onLoadedMetadata={handleLoadedMetadata}
              onTimeUpdate={handleTimeUpdate}
              onPause={handlePause}
              onEnded={handlePause}
              onError={handleVideoError}
              className="max-h-full max-w-full object-contain"
              style={{ width: '100%', height: '100%' }}
            >
              {resource.has_subtitle && (
                <track
                  kind="subtitles"
                  src={subtitleUrl}
                  srcLang="zh"
                  label="外挂字幕"
                  default
                />
              )}
            </video>

            <RegionCropOverlay
              active={cropMode}
              contentBox={cropBox}
              hintText="拖拽框选黑板公式、代码或 PPT 局部，松手高清放大问 AI"
              onConfirm={handleConfirmCrop}
              onCancel={() => setCropMode(false)}
            />
          </>
        )}
      </div>

      {/* ==================== 智能分镜生成进度条（仅生成时可见） ==================== */}
      {storyboardProgress && (
        <div
          className="flex items-center justify-between gap-3 px-4 py-2 text-[length:var(--font-size-xs)]"
          style={{
            backgroundColor: 'var(--accent-soft)',
            borderBottom: '1px solid var(--accent-border)',
            color: 'var(--text-primary)',
          }}
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="shrink-0 font-medium">{storyboardProgress.stage}</span>
            <div
              className="h-1.5 flex-1 overflow-hidden"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--bg-surface)',
              }}
            >
              <div
                className="h-full transition-all duration-150"
                style={{
                  width: `${Math.max(4, Math.min(100, storyboardProgress.percent))}%`,
                  backgroundColor: 'var(--accent)',
                }}
              />
            </div>
            <span className="shrink-0 font-mono font-semibold" style={{ color: 'var(--accent)' }}>
              {storyboardProgress.percent}%
            </span>
          </div>
          <button
            type="button"
            onClick={onCancelStoryboard}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 font-semibold hover:underline"
            style={{ color: 'var(--text-secondary)' }}
          >
            <X className="h-3.5 w-3.5" strokeWidth={2} />
            <span>取消</span>
          </button>
        </div>
      )}

      {/* ==================== 视频下方学习动作工具条 ==================== */}
      <div className="cabin-action-toolbar">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={fileMissing}
            onClick={() => onTakeNoteAt(latestTimeRef.current)}
            className="cabin-tool-btn cabin-tool-btn-primary"
            title="在当前播放时间戳快速记笔记"
          >
            <NotebookPen className="h-3.5 w-3.5" strokeWidth={2} />
            <span>记此刻笔记（{formatSeconds(currentTime)}）</span>
          </button>

          {onOpenFullSummary && (
            <button
              type="button"
              disabled={fileMissing || Boolean(mediaError) || summaryRunning}
              onClick={onOpenFullSummary}
              className="cabin-tool-btn cabin-summary-btn"
              title="规划全课分段低 Token 分镜与字幕提炼，一键生成并持久化本课结构化全篇总结"
            >
              <BookOpenText className="h-3.5 w-3.5" strokeWidth={2} />
              <span>{summaryRunning ? '全篇总结中…' : '全篇总结'}</span>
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
            disabled={fileMissing || Boolean(mediaError)}
            onClick={handleCaptureFrame}
            className="cabin-tool-btn"
            title="截取当前清晰原画附带给右侧视觉助教"
          >
            <Camera className="h-3.5 w-3.5" strokeWidth={2} />
            <span>拍当前帧</span>
          </button>

          <button
            type="button"
            disabled={fileMissing || Boolean(mediaError)}
            onClick={handleToggleCropMode}
            className={`cabin-tool-btn ${cropMode ? 'cabin-tool-btn-active' : ''}`}
            title="暂停并框选公式、代码或图表原画放大提问（ESC 退出）"
          >
            <Crop className="h-3.5 w-3.5" strokeWidth={2} />
            <span>{cropMode ? '退出框选' : '框选放大'}</span>
          </button>

          <button
            type="button"
            disabled={fileMissing || Boolean(mediaError) || Boolean(storyboardProgress)}
            onClick={() => onRequestStoryboard(latestTimeRef.current, duration)}
            className="cabin-tool-btn"
            title="后台离屏去重提取当前播放点前后 4 分钟内的 9 个关键画面，拼成 1 张编号分镜图低成本问 AI"
          >
            <Grid3x3 className="h-3.5 w-3.5" strokeWidth={2} />
            <span>本段分镜（4分钟 · ≈{presetSpec.estimatedTokens} Token）</span>
          </button>
        </div>

        {/* 右侧播放辅助：外挂字幕显隐 + 倍速切换 */}
        <div className="flex flex-wrap items-center gap-2">
          {resource.has_subtitle && (
            <button
              type="button"
              onClick={() => setSubtitlesVisible((prev) => !prev)}
              className={`cabin-tool-btn ${subtitlesVisible ? 'cabin-tool-btn-active' : ''}`}
              title={subtitlesVisible ? '点击隐藏外挂字幕' : '点击显示外挂字幕'}
            >
              <Captions className="h-3.5 w-3.5" strokeWidth={2} />
              <span>{subtitlesVisible ? '字幕已开' : '字幕已关'}</span>
            </button>
          )}

          <div
            className="inline-flex items-center gap-0.5 p-0.5"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-subtle)',
              border: '1px solid var(--border-subtle)',
            }}
            aria-label="播放倍速选择"
          >
            <Gauge
              className="mx-1.5 h-3.5 w-3.5 shrink-0"
              style={{ color: 'var(--text-muted)' }}
              strokeWidth={2}
            />
            {PLAYBACK_RATES.map((rate) => {
              const active = playbackRate === rate;
              return (
                <button
                  key={rate}
                  type="button"
                  onClick={() => handleRateChange(rate)}
                  className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 font-mono text-[11px] font-semibold transition-colors"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: active ? 'var(--bg-surface-elevated)' : 'transparent',
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                    boxShadow: active ? 'var(--shadow-xs)' : 'none',
                  }}
                >
                  {rate}x
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
