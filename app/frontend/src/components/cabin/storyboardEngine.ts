/**
 * 零依赖智能分镜引擎（storyboardEngine）。
 *
 * 融合 `dsh-video-storyboard` 的 42px 像素步进对齐编号分镜与场景帧差去重策略：
 * 1. 创建独立离屏隐藏静音 `<video>` 解码，绝不打断用户当前播放器的进度与声音；
 * 2. 在当前播放点前后窗口（默认 ±120s 共 4 分钟，短片自动适配全片）按 ~24 候选点抽帧至 64×36 小画布；
 * 3. 计算相邻帧 RGB 色块变化分数与清晰度梯度方差，过滤静止重复帧、保留 PPT 翻页 / 板书更新 / 代码切换峰值，
 *    同时强制保留当前暂停时刻，最终规整产出 9 个时间递增关键时刻（3×3 零黑边满铺）；
 * 4. 严格按 42px 步进对齐输出单张 JPEG 拼图（省流档 798×450 ≈222 Token / 清晰档 1050×588 ≈384 Token），
 *    每格左上角烧录约占格高 17% 的高对比 `#1`~`#9` 编号角标，确保视觉模型绝不数错格。
 */

import type { AiStoryboardCellIn } from '@/types/api';
import {
  exportCanvasAsBoundedJpeg,
  formatSeconds,
  type StoryboardPreset,
} from '@/components/cabin/cabinUtils';

export interface StoryboardPresetSpec {
  id: StoryboardPreset;
  label: string;
  shortLabel: string;
  width: number;
  height: number;
  cellWidth: number;
  cellHeight: number;
  cols: number;
  rows: number;
  estimatedTokens: number;
}

/** 两档 42px 对齐 3×3 分镜规格（严格对齐工单契约）。 */
export const STORYBOARD_PRESETS: Record<StoryboardPreset, StoryboardPresetSpec> = {
  economy: {
    id: 'economy',
    label: '省流档 · 798×450（≈222 Token）',
    shortLabel: '222 Token 省流',
    width: 798,
    height: 450,
    cellWidth: 266,
    cellHeight: 150,
    cols: 3,
    rows: 3,
    estimatedTokens: 222,
  },
  clear: {
    id: 'clear',
    label: '清晰档 · 1050×588（≈384 Token）',
    shortLabel: '384 Token 清晰',
    width: 1050,
    height: 588,
    cellWidth: 350,
    cellHeight: 196,
    cols: 3,
    rows: 3,
    estimatedTokens: 384,
  },
};

/** 2×2 高清板书终态拼图规格（严格 42px 步进对齐：1050×588 ≈384 Token，单格 525×294 面积是旧 9 格的 4 倍）。 */
export const HIGH_RES_BOARD_GRID_SPEC = {
  width: 1050,
  height: 588,
  cellWidth: 525,
  cellHeight: 294,
  cols: 2,
  rows: 2,
  cellsPerGrid: 4,
  estimatedTokens: 384,
  label: '2×2 高清板书终态 · 1050×588（单格 525×294 · ≈384 Token）',
  shortLabel: '2×2 高清板书（≈384 Token）',
} as const;

export interface StoryboardProgressInfo {
  percent: number;
  stage: string;
}

export interface BuildStoryboardOptions {
  videoSrc: string;
  currentTime: number;
  durationHint?: number;
  /** 以当前播放点为中心的单侧窗口秒数（默认 120s，即前后共 4 分钟）。 */
  windowHalfSeconds?: number;
  preset?: StoryboardPreset;
  /** 候选采样点个数（默认 24 个）。 */
  candidateCount?: number;
  onProgress?: (info: StoryboardProgressInfo) => void;
  signal?: AbortSignal;
}

/** 任意时间范围 `[startSec, endSec]` 9 格编号分镜入参（供全篇课程分窗总结流水线使用）。 */
export interface BuildRangeStoryboardOptions {
  videoSrc: string;
  startSec: number;
  endSec: number;
  durationHint?: number;
  preset?: StoryboardPreset;
  /** 候选采样点个数（默认 22 个，兼顾长课多段提速与板书变化捕获）。 */
  candidateCount?: number;
  onProgress?: (info: StoryboardProgressInfo) => void;
  signal?: AbortSignal;
}

/** 全篇课程分窗规划中的单个时间窗。 */
export interface FullVideoWindowSpec {
  windowIndex: number;
  startSec: number;
  endSec: number;
  spanLabel: string;
}

/** 全篇视频总结分窗与视觉 Token 透明预算方案。 */
export interface FullVideoPlan {
  mode: 'video_single' | 'video_chunks';
  rangeStartSec: number;
  rangeEndSec: number;
  spanSecs: number;
  spanLabel: string;
  windows: FullVideoWindowSpec[];
  estimatedVisionTokens: number;
  estimatedSteps: number;
}

/** 全篇视频自定义起止范围（单位：秒）。 */
export interface FullVideoRangeInput {
  startSec?: number;
  endSec?: number;
}

export interface StoryboardBuildResult {
  dataUrl: string;
  width: number;
  height: number;
  preset: StoryboardPreset;
  estimatedTokens: number;
  cells: AiStoryboardCellIn[];
  scannedCount: number;
  uniqueSceneCount: number;
  windowStart: number;
  windowEnd: number;
}

/** 2×2 高清板书终态拼图入参。 */
export interface BuildHighResBoardGridOptions {
  videoSrc: string;
  startSec: number;
  endSec: number;
  durationHint?: number;
  /** 候选采样点个数（默认 18，区间 16~20 帧采样至 96×54 画布评分）。 */
  candidateCount?: number;
  onProgress?: (info: StoryboardProgressInfo) => void;
  signal?: AbortSignal;
}

/** 2×2 高清板书终态拼图输出。 */
export interface HighResBoardGridResult {
  dataUrl: string;
  width: number;
  height: number;
  cellWidth: number;
  cellHeight: number;
  estimatedTokens: number;
  cells: AiStoryboardCellIn[];
  /** 与 `cells` 等价的编号索引清单（便于按契约字段名直接读取）。 */
  cellManifest: AiStoryboardCellIn[];
  scannedCount: number;
  skippedBlankCount: number;
  windowStart: number;
  windowEnd: number;
}

/** 精准听课模式「视觉校准语音」板书终态图抽取入参（≤25 分钟 1 张，>25 分钟前后各 1 张共 2 张）。 */
export interface BuildTranscriptCalibrationGridsOptions {
  videoSrc: string;
  startSec: number;
  endSec: number;
  durationHint?: number;
  onProgress?: (info: StoryboardProgressInfo) => void;
  signal?: AbortSignal;
}

/** 精准听课模式视觉校准图抽取结果。 */
export interface TranscriptCalibrationGridsResult {
  grids: HighResBoardGridResult[];
  images: string[];
  totalFrames: number;
  estimatedVisionTokens: number;
}

interface ScoredCandidate {
  timestamp: number;
  isAnchor: boolean;
  rgbSample: Uint8ClampedArray;
  diffFromPrev: number;
  sharpness: number;
}

interface BoardCandidate {
  timestamp: number;
  rgbSample: Uint8ClampedArray;
  edgeDensity: number;
  meanGrad: number;
  lumaStd: number;
  isBlankOrLowInfo: boolean;
  densityScore: number;
}

const SAMPLE_W = 64;
const SAMPLE_H = 36;
const BOARD_SAMPLE_W = 96;
const BOARD_SAMPLE_H = 54;
const BOARD_TARGET_CELLS = 4;
const BOARD_EDGE_GRAD_THRESHOLD = 22;
const TRANSCRIPT_DUAL_GRID_THRESHOLD_SECS = 25 * 60;
const TARGET_CELLS = 9;
const SEEK_TIMEOUT_MS = 2800;
const METADATA_TIMEOUT_MS = 12000;
/** 小于该 RGB 平均像素差值的帧视为高度相似静止帧，去重阶段优先过滤。 */
const STATIC_DUP_THRESHOLD = 5.5;

// Canvas 2D 分镜图片内部编号角标高对比常量（仅用于导出给视觉模型的图片像素绘制）
const CANVAS_BADGE_BG = 'rgba(15, 23, 42, 0.90)';
const CANVAS_BADGE_BORDER = '#facc15';
const CANVAS_BADGE_TEXT = '#facc15';
const CANVAS_GRID_LINE = 'rgba(15, 23, 42, 0.65)';
const CANVAS_LETTERBOX_BG = '#0f172a';

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('已取消智能分镜生成', 'AbortError');
  }
}

/** 创建离屏隐藏静音视频元素并等待元数据就绪。 */
function loadOffscreenVideo(
  videoSrc: string,
  signal?: AbortSignal,
): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    assertNotAborted(signal);

    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';

    let settled = false;

    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('loadedmetadata', onMeta);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      disposeOffscreenVideo(video);
      reject(err);
    };

    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(video);
    };

    const onReady = () => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        succeed();
      }
    };

    const onMeta = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        succeed();
      }
    };

    const onError = () => {
      fail(new Error('无法解码该视频流以生成分镜，请确认视频格式可正常播放。'));
    };

    const onAbort = () => {
      fail(new DOMException('已取消智能分镜生成', 'AbortError'));
    };

    const timer = window.setTimeout(() => {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        succeed();
      } else {
        fail(new Error('视频分镜解码超时，请稍后重试或改用「拍当前帧」。'));
      }
    }, METADATA_TIMEOUT_MS);

    video.addEventListener('loadeddata', onReady);
    video.addEventListener('loadedmetadata', onMeta);
    video.addEventListener('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });

    video.src = videoSrc;
    video.load();
  });
}

/** 释放离屏视频解码缓冲区，防止内存滞留。 */
function disposeOffscreenVideo(video: HTMLVideoElement): void {
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch {
    // 忽略释放阶段的浏览器兼容差异
  }
}

/** 安全跳转到指定秒数并等待画面帧解码完成（含超时兜底，绝不死锁）。 */
function seekVideoSafe(
  video: HTMLVideoElement,
  targetTime: number,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    assertNotAborted(signal);

    const safeDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const clamped = safeDuration > 0
      ? Math.max(0, Math.min(Math.max(0, safeDuration - 0.08), targetTime))
      : Math.max(0, targetTime);

    if (Math.abs(video.currentTime - clamped) < 0.04 && video.readyState >= 2) {
      resolve();
      return;
    }

    let finished = false;

    const cleanup = () => {
      window.clearTimeout(timer);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };

    const onSeeked = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };

    const onError = () => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    };

    const onAbort = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new DOMException('已取消智能分镜生成', 'AbortError'));
    };

    const timer = window.setTimeout(() => {
      if (finished) return;
      finished = true;
      cleanup();
      resolve();
    }, SEEK_TIMEOUT_MS);

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      video.currentTime = clamped;
    } catch {
      cleanup();
      resolve();
    }
  });
}

/** 计算两帧 64×36 RGBA 像素之间的平均绝对 RGB 差值（0..255）。 */
function computeMeanRgbDiff(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let sum = 0;
  let pixels = 0;
  for (let i = 0; i < len; i += 4) {
    sum +=
      Math.abs(a[i] - b[i]) +
      Math.abs(a[i + 1] - b[i + 1]) +
      Math.abs(a[i + 2] - b[i + 2]);
    pixels += 1;
  }
  return pixels > 0 ? sum / (pixels * 3) : 0;
}

/** 计算 64×36 帧的亮度梯度清晰度指标（抑制黑屏/转场模糊帧，偏好清晰板书与 PPT）。 */
function computeSharpnessMetric(rgba: Uint8ClampedArray, width: number, height: number): number {
  let gradSum = 0;
  let count = 0;
  const luma = (idx: number) => 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];

  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      const i = (y * width + x) * 4;
      const center = luma(i);
      const right = luma(i + 4);
      const down = luma(i + width * 4);
      gradSum += Math.abs(center - right) + Math.abs(center - down);
      count += 1;
    }
  }
  return count > 0 ? gradSum / count : 0;
}

/** 生成覆盖 [winStart, winEnd] 的候选采样时刻列表，确保必含当前暂停点。 */
function buildCandidateTimestamps(
  winStart: number,
  winEnd: number,
  anchorTime: number,
  candidateCount: number,
): Array<{ timestamp: number; isAnchor: boolean }> {
  const span = Math.max(0, winEnd - winStart);
  const clampedAnchor = Math.max(winStart, Math.min(winEnd, anchorTime));

  if (span < 0.5) {
    return [{ timestamp: clampedAnchor, isAnchor: true }];
  }

  const count = Math.max(TARGET_CELLS, Math.min(32, candidateCount));
  const rawList: Array<{ timestamp: number; isAnchor: boolean }> = [];
  for (let i = 0; i < count; i++) {
    const ratio = count > 1 ? i / (count - 1) : 0.5;
    rawList.push({ timestamp: winStart + span * ratio, isAnchor: false });
  }

  // 把距离当前暂停点最近的候选槽位替换为精确暂停时刻
  let nearestIdx = 0;
  let nearestDist = Infinity;
  for (let i = 0; i < rawList.length; i++) {
    const d = Math.abs(rawList[i].timestamp - clampedAnchor);
    if (d < nearestDist) {
      nearestDist = d;
      nearestIdx = i;
    }
  }
  rawList[nearestIdx] = { timestamp: clampedAnchor, isAnchor: true };

  rawList.sort((a, b) => a.timestamp - b.timestamp);
  return rawList;
}

/**
 * 基于帧差变化峰值 + 清晰度方差 + 时间分布均匀性，从候选点中精选 9 个不重复关键时刻。
 */
function selectKeyMoments(
  candidates: ScoredCandidate[],
  targetCount: number,
): { selected: ScoredCandidate[]; uniqueSceneCount: number } {
  if (candidates.length === 0) {
    return { selected: [], uniqueSceneCount: 0 };
  }

  // 1. 过滤极度静止的相邻重复帧，得到“独立视觉场景集合”
  const distinctPool: ScoredCandidate[] = [];
  for (const cand of candidates) {
    if (cand.isAnchor || distinctPool.length === 0) {
      distinctPool.push(cand);
      continue;
    }
    const prev = distinctPool[distinctPool.length - 1];
    const diff = computeMeanRgbDiff(cand.rgbSample, prev.rgbSample);
    if (diff >= STATIC_DUP_THRESHOLD) {
      distinctPool.push(cand);
    } else if (cand.sharpness > prev.sharpness * 1.15 && !prev.isAnchor) {
      // 若同一静止画面后一帧更清晰（刚完成淡入），用更清晰帧替换
      distinctPool[distinctPool.length - 1] = cand;
    }
  }

  const uniqueSceneCount = distinctPool.length;
  const chosen: ScoredCandidate[] = [];
  const chosenSet = new Set<ScoredCandidate>();

  const anchor = candidates.find((c) => c.isAnchor) ?? distinctPool[0];
  if (anchor) {
    chosen.push(anchor);
    chosenSet.add(anchor);
  }

  const minTime = candidates[0].timestamp;
  const maxTime = candidates[candidates.length - 1].timestamp;
  const totalSpan = Math.max(1, maxTime - minTime);

  // 2. 第一阶段：从独立场景池中按「视觉变化峰值 × 清晰度 × 与已选帧差异/时间分散度」贪心挑选
  const pickFromPool = (pool: ScoredCandidate[], enforceVisualDiff: boolean) => {
    while (chosen.length < targetCount) {
      let best: ScoredCandidate | null = null;
      let bestScore = -Infinity;

      for (const cand of pool) {
        if (chosenSet.has(cand)) continue;

        let minTimeDist = Infinity;
        let minVisualDiff = Infinity;
        for (const picked of chosen) {
          minTimeDist = Math.min(minTimeDist, Math.abs(cand.timestamp - picked.timestamp));
          minVisualDiff = Math.min(
            minVisualDiff,
            computeMeanRgbDiff(cand.rgbSample, picked.rgbSample),
          );
        }

        if (enforceVisualDiff && minVisualDiff < STATIC_DUP_THRESHOLD * 0.85) {
          continue;
        }

        const timeSpreadBonus = (minTimeDist / totalSpan) * 28;
        const visualNovelty = Math.min(minVisualDiff, 45) * 0.7;
        const changePeakBonus = Math.min(cand.diffFromPrev, 50) * 0.65;
        const sharpnessBonus = Math.min(cand.sharpness, 40) * 0.35;
        const score = timeSpreadBonus + visualNovelty + changePeakBonus + sharpnessBonus;

        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }

      if (!best) break;
      chosen.push(best);
      chosenSet.add(best);
    }
  };

  pickFromPool(distinctPool, true);
  // 若独立场景不足 9 个（例如纯讲解静态 PPT），放宽视觉去重门槛按最大时间分散度补满 9 格
  if (chosen.length < targetCount) {
    pickFromPool(candidates, false);
  }

  // 极端极短视频不足 9 个候选点时，均匀重复补满 3×3 网格避免出现黑洞
  while (chosen.length < targetCount && candidates.length > 0) {
    const fallback = candidates[Math.min(candidates.length - 1, chosen.length % candidates.length)];
    chosen.push(fallback);
  }

  chosen.sort((a, b) => a.timestamp - b.timestamp);
  return { selected: chosen.slice(0, targetCount), uniqueSceneCount };
}

/** 将视频帧无黑边满铺绘制到分镜单格内，并烧录高对比左上角编号 `#1`~`#9`。 */
function drawCellWithBadge(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  cellW: number,
  cellH: number,
  indexNumber: number,
): void {
  const srcW = video.videoWidth || cellW;
  const srcH = video.videoHeight || cellH;
  const srcRatio = srcW / srcH;
  const dstRatio = cellW / cellH;

  if (srcRatio >= 0.9) {
    // 常规横屏/4:3 课程视频：居中满铺裁切，严格零黑边
    let sx = 0;
    let sy = 0;
    let sw = srcW;
    let sh = srcH;
    if (srcRatio > dstRatio) {
      sw = Math.round(srcH * dstRatio);
      sx = Math.round((srcW - sw) / 2);
    } else if (srcRatio < dstRatio) {
      sh = Math.round(srcW / dstRatio);
      sy = Math.round((srcH - sh) / 2);
    }
    ctx.drawImage(video, sx, sy, sw, sh, dx, dy, cellW, cellH);
  } else {
    // 极端竖屏视频：居中完整保留内容，避免切掉公式或字幕
    ctx.fillStyle = CANVAS_LETTERBOX_BG;
    ctx.fillRect(dx, dy, cellW, cellH);
    const drawW = Math.round(cellH * srcRatio);
    const offsetX = Math.round((cellW - drawW) / 2);
    ctx.drawImage(video, 0, 0, srcW, srcH, dx + offsetX, dy, drawW, cellH);
  }

  // 绘制 1px 分隔边框，防止模型混淆相邻格子边界
  ctx.strokeStyle = CANVAS_GRID_LINE;
  ctx.lineWidth = 1;
  ctx.strokeRect(dx + 0.5, dy + 0.5, cellW - 1, cellH - 1);

  // 左上角高对比编号角标（3×3 保持格高 ~17%，2×2 大格封顶 34px 避免遮挡板书公式）
  const fontSize = Math.min(34, Math.max(18, Math.round(cellH * 0.17)));
  const label = `#${indexNumber}`;
  ctx.font = `800 ${fontSize}px "Segoe UI", "Microsoft YaHei UI", sans-serif`;
  const textWidth = ctx.measureText(label).width;
  const padX = Math.round(fontSize * 0.38);
  const padY = Math.round(fontSize * 0.18);
  const badgeW = Math.ceil(textWidth + padX * 2);
  const badgeH = Math.ceil(fontSize + padY * 2);
  const badgeX = dx + 6;
  const badgeY = dy + 6;
  const radius = Math.min(8, Math.round(badgeH * 0.24));

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(badgeX + radius, badgeY);
  ctx.lineTo(badgeX + badgeW - radius, badgeY);
  ctx.quadraticCurveTo(badgeX + badgeW, badgeY, badgeX + badgeW, badgeY + radius);
  ctx.lineTo(badgeX + badgeW, badgeY + badgeH - radius);
  ctx.quadraticCurveTo(badgeX + badgeW, badgeY + badgeH, badgeX + badgeW - radius, badgeY + badgeH);
  ctx.lineTo(badgeX + radius, badgeY + badgeH);
  ctx.quadraticCurveTo(badgeX, badgeY + badgeH, badgeX, badgeY + badgeH - radius);
  ctx.lineTo(badgeX, badgeY + radius);
  ctx.quadraticCurveTo(badgeX, badgeY, badgeX + radius, badgeY);
  ctx.closePath();

  ctx.fillStyle = CANVAS_BADGE_BG;
  ctx.fill();
  ctx.strokeStyle = CANVAS_BADGE_BORDER;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = CANVAS_BADGE_TEXT;
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillText(label, badgeX + padX, badgeY + badgeH / 2 + 1);
  ctx.restore();
}

/**
 * 内部共享核心：在已就绪的离屏 `<video>` 与合法区间 `[winStart, winEnd]` 内执行
 * 64×36 RGB 帧差去重 + 清晰度筛选 + 42px 对齐 9 格编号拼图绘制。
 */
async function buildStoryboardInWindow(params: {
  video: HTMLVideoElement;
  winStart: number;
  winEnd: number;
  anchorTime: number;
  preset: StoryboardPreset;
  candidateCount: number;
  onProgress?: (info: StoryboardProgressInfo) => void;
  signal?: AbortSignal;
}): Promise<StoryboardBuildResult> {
  const { video, winStart, winEnd, anchorTime, preset, candidateCount, onProgress, signal } =
    params;
  const spec = STORYBOARD_PRESETS[preset];
  const candidateSeeds = buildCandidateTimestamps(winStart, winEnd, anchorTime, candidateCount);

  // 64×36 小画布进行帧差与清晰度扫描
  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = SAMPLE_W;
  probeCanvas.height = SAMPLE_H;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
  if (!probeCtx) {
    throw new Error('浏览器 2D 画布上下文不可用，暂时无法生成分镜。');
  }

  const scoredCandidates: ScoredCandidate[] = [];
  let prevSample: Uint8ClampedArray | null = null;

  for (let i = 0; i < candidateSeeds.length; i++) {
    assertNotAborted(signal);
    const seed = candidateSeeds[i];
    await seekVideoSafe(video, seed.timestamp, signal);
    probeCtx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
    const sample = new Uint8ClampedArray(
      probeCtx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data,
    );
    const diffFromPrev = prevSample ? computeMeanRgbDiff(sample, prevSample) : 24;
    const sharpness = computeSharpnessMetric(sample, SAMPLE_W, SAMPLE_H);

    scoredCandidates.push({
      timestamp: seed.timestamp,
      isAnchor: seed.isAnchor,
      rgbSample: sample,
      diffFromPrev,
      sharpness,
    });
    prevSample = sample;

    const pct = 8 + Math.round(((i + 1) / candidateSeeds.length) * 58);
    onProgress?.({
      percent: pct,
      stage: `正在分析画面变化（${i + 1}/${candidateSeeds.length}）…`,
    });
  }

  assertNotAborted(signal);
  const { selected, uniqueSceneCount } = selectKeyMoments(scoredCandidates, TARGET_CELLS);

  // 合成最终 42px 对齐 3×3 分镜图
  const outCanvas = document.createElement('canvas');
  outCanvas.width = spec.width;
  outCanvas.height = spec.height;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    throw new Error('分镜输出画布创建失败，请重试。');
  }
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.fillStyle = CANVAS_LETTERBOX_BG;
  outCtx.fillRect(0, 0, spec.width, spec.height);

  const cells: AiStoryboardCellIn[] = [];
  for (let idx = 0; idx < selected.length; idx++) {
    assertNotAborted(signal);
    const item = selected[idx];
    await seekVideoSafe(video, item.timestamp, signal);

    const col = idx % spec.cols;
    const row = Math.floor(idx / spec.cols);
    const dx = col * spec.cellWidth;
    const dy = row * spec.cellHeight;
    const cellIndex = idx + 1;

    drawCellWithBadge(outCtx, video, dx, dy, spec.cellWidth, spec.cellHeight, cellIndex);
    cells.push({
      index: cellIndex,
      timestamp: Number(item.timestamp.toFixed(1)),
      label: formatSeconds(item.timestamp),
    });

    const pct = 68 + Math.round(((idx + 1) / selected.length) * 28);
    onProgress?.({
      percent: pct,
      stage: `正在合成编号分镜（${idx + 1}/${selected.length}）…`,
    });
  }

  const dataUrl = exportCanvasAsBoundedJpeg(outCanvas, 0.84);
  onProgress?.({ percent: 100, stage: '分镜拼图已就绪' });

  return {
    dataUrl,
    width: spec.width,
    height: spec.height,
    preset,
    estimatedTokens: spec.estimatedTokens,
    cells,
    scannedCount: scoredCandidates.length,
    uniqueSceneCount,
    windowStart: winStart,
    windowEnd: winEnd,
  };
}

/**
 * 构建场景感知 9 格编号分镜拼图（3×3，42px 像素步进对齐，围绕当前暂停点前后窗口）。
 */
export async function buildSceneAwareStoryboard(
  options: BuildStoryboardOptions,
): Promise<StoryboardBuildResult> {
  const {
    videoSrc,
    currentTime,
    durationHint = 0,
    windowHalfSeconds = 120,
    preset = 'economy',
    candidateCount = 24,
    onProgress,
    signal,
  } = options;

  onProgress?.({ percent: 4, stage: '正在准备离屏解码器…' });

  const video = await loadOffscreenVideo(videoSrc, signal);
  try {
    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : Math.max(1, durationHint);

    // 计算当前播放点前后的智能分析时间窗（短片自动覆盖全片）
    const safeEnd = Math.max(0.1, duration - 0.2);
    let winStart = 0;
    let winEnd = safeEnd;

    if (duration > windowHalfSeconds * 2) {
      winStart = Math.max(0, currentTime - windowHalfSeconds);
      winEnd = Math.min(safeEnd, currentTime + windowHalfSeconds);
      const desiredSpan = Math.min(safeEnd, windowHalfSeconds * 2);
      if (winEnd - winStart < desiredSpan) {
        if (winStart <= 0.1) {
          winEnd = Math.min(safeEnd, desiredSpan);
        } else {
          winStart = Math.max(0, winEnd - desiredSpan);
        }
      }
    }

    return await buildStoryboardInWindow({
      video,
      winStart,
      winEnd,
      anchorTime: currentTime,
      preset,
      candidateCount,
      onProgress,
      signal,
    });
  } finally {
    disposeOffscreenVideo(video);
  }
}

/**
 * 规划轻量全篇（或自定义时间段）视频 `2×2` 高清板书终态分窗方案：
 * - ≤ 10 分钟（600s）：单步 `video_single`（1 张 1050×588 2×2 高清板书终态图直出，单格 525×294）；
 * - > 10 分钟：默认每 10 分钟 1 段，均匀切分为 2~6 段，每段 1 张 1050×588 2×2 高清板书终态图（≈384 Token/段）。
 */
export function planFullVideoWindows(
  durationSecs: number,
  range?: FullVideoRangeInput,
  _preset?: StoryboardPreset,
): FullVideoPlan {
  void _preset;
  const safeTotal = Number.isFinite(durationSecs) && durationSecs > 0 ? durationSecs : 60;
  const rawStart =
    range?.startSec !== undefined && Number.isFinite(range.startSec)
      ? Math.max(0, Math.min(safeTotal, range.startSec))
      : 0;
  const rawEnd =
    range?.endSec !== undefined && Number.isFinite(range.endSec)
      ? Math.max(0, Math.min(safeTotal, range.endSec))
      : safeTotal;

  const rangeStartSec = Math.min(rawStart, rawEnd);
  const rangeEndSec = Math.max(rangeStartSec + 1, Math.min(safeTotal, Math.max(rawStart, rawEnd)));
  const spanSecs = Math.max(1, rangeEndSec - rangeStartSec);
  const spanLabel = `${formatSeconds(rangeStartSec)} ~ ${formatSeconds(rangeEndSec)}`;
  const perWindowTokens = HIGH_RES_BOARD_GRID_SPEC.estimatedTokens;

  // ≤ 10 分钟单窗一步直出，省去二次汇总成本
  if (spanSecs <= 600) {
    return {
      mode: 'video_single',
      rangeStartSec,
      rangeEndSec,
      spanSecs,
      spanLabel,
      windows: [
        {
          windowIndex: 1,
          startSec: Number(rangeStartSec.toFixed(1)),
          endSec: Number(rangeEndSec.toFixed(1)),
          spanLabel,
        },
      ],
      estimatedVisionTokens: perWindowTokens,
      estimatedSteps: 1,
    };
  }

  // > 10 分钟默认每 10 分钟 1 段，均匀切分 2~6 段（严格对齐后端 6 段上限）
  const windowCount = Math.min(6, Math.max(2, Math.ceil(spanSecs / 600)));
  const step = spanSecs / windowCount;
  const windows: FullVideoWindowSpec[] = [];
  for (let i = 0; i < windowCount; i++) {
    const startSec = Number((rangeStartSec + step * i).toFixed(1));
    const endSec = Number(
      (i === windowCount - 1 ? rangeEndSec : rangeStartSec + step * (i + 1)).toFixed(1),
    );
    windows.push({
      windowIndex: i + 1,
      startSec,
      endSec,
      spanLabel: `${formatSeconds(startSec)} ~ ${formatSeconds(endSec)}`,
    });
  }

  return {
    mode: 'video_chunks',
    rangeStartSec,
    rangeEndSec,
    spanSecs,
    spanLabel,
    windows,
    estimatedVisionTokens: perWindowTokens * windowCount,
    estimatedSteps: windowCount + 1,
  };
}

/**
 * 针对任意指定时间区间 `[startSec, endSec]` 生成 64×36 去重 9 格编号分镜（供全篇课程分窗总结调用）。
 */
export async function buildRangeStoryboard(
  options: BuildRangeStoryboardOptions,
): Promise<StoryboardBuildResult> {
  const {
    videoSrc,
    startSec,
    endSec,
    durationHint = 0,
    preset = 'economy',
    candidateCount = 22,
    onProgress,
    signal,
  } = options;

  onProgress?.({ percent: 4, stage: '正在准备该时段离屏解码器…' });

  const video = await loadOffscreenVideo(videoSrc, signal);
  try {
    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : Math.max(1, durationHint, endSec);
    const safeMax = Math.max(0.1, duration - 0.2);
    const winStart = Math.max(0, Math.min(safeMax, startSec));
    const winEnd = Math.max(winStart + 0.2, Math.min(safeMax, endSec));
    const midAnchor = winStart + (winEnd - winStart) / 2;

    return await buildStoryboardInWindow({
      video,
      winStart,
      winEnd,
      anchorTime: midAnchor,
      preset,
      candidateCount,
      onProgress,
      signal,
    });
  } finally {
    disposeOffscreenVideo(video);
  }
}

/**
 * 离屏抽取视频指定时间戳的清晰单帧原画（用于分镜预览卡上的「仅放大此格」一键放大）。
 */
export async function extractSingleFrameAt(
  videoSrc: string,
  timestamp: number,
  maxLongEdge = 1050,
  signal?: AbortSignal,
): Promise<{ dataUrl: string; width: number; height: number }> {
  const video = await loadOffscreenVideo(videoSrc, signal);
  try {
    await seekVideoSafe(video, timestamp, signal);
    const srcW = video.videoWidth || 0;
    const srcH = video.videoHeight || 0;
    if (srcW <= 0 || srcH <= 0) {
      throw new Error('未能解码该时刻的画面，请重试。');
    }
    const longEdge = Math.max(srcW, srcH);
    const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
    const outW = Math.max(2, Math.round(srcW * scale));
    const outH = Math.max(2, Math.round(srcH * scale));

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('画布初始化失败，请重试。');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(video, 0, 0, srcW, srcH, 0, 0, outW, outH);

    return {
      dataUrl: exportCanvasAsBoundedJpeg(canvas, 0.85),
      width: outW,
      height: outH,
    };
  } finally {
    disposeOffscreenVideo(video);
  }
}

// --------------------------------------------------------------------------------------
// Phase 3 · T3.1e 2×2 高清板书终态高密度选帧引擎（1050×588 · 单格 525×294 · 跳过空白白板）
// --------------------------------------------------------------------------------------

/**
 * 在 `96×54` 离屏画布上计算帧的边缘/笔迹密度分与亮度对比度标准差，
 * 主动识别并重罚空白白板、纯色黑屏及极低信息过渡帧。
 */
function analyzeBoardFrameMetrics(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): {
  edgeDensity: number;
  meanGrad: number;
  lumaStd: number;
  isBlankOrLowInfo: boolean;
  densityScore: number;
} {
  const totalPixels = width * height;
  if (totalPixels === 0) {
    return {
      edgeDensity: 0,
      meanGrad: 0,
      lumaStd: 0,
      isBlankOrLowInfo: true,
      densityScore: 0,
    };
  }

  const luma = new Float32Array(totalPixels);
  for (let p = 0; p < totalPixels; p++) {
    const i = p * 4;
    luma[p] = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
  }

  // 忽略最外圈 2px 边界以排除视频黑边/窗口边框的伪梯度
  const xMin = Math.min(2, width - 2);
  const xMax = Math.max(xMin + 1, width - 2);
  const yMin = Math.min(2, height - 2);
  const yMax = Math.max(yMin + 1, height - 2);

  let sumY = 0;
  let sumY2 = 0;
  let gradSum = 0;
  let edgeHits = 0;
  let count = 0;

  for (let y = yMin; y < yMax; y++) {
    const rowOffset = y * width;
    for (let x = xMin; x < xMax; x++) {
      const idx = rowOffset + x;
      const center = luma[idx];
      const gx = Math.abs(center - luma[idx + 1]);
      const gy = Math.abs(center - luma[idx + width]);
      const grad = gx + gy;

      sumY += center;
      sumY2 += center * center;
      gradSum += grad;
      if (grad >= BOARD_EDGE_GRAD_THRESHOLD) {
        edgeHits += 1;
      }
      count += 1;
    }
  }

  if (count <= 0) {
    return {
      edgeDensity: 0,
      meanGrad: 0,
      lumaStd: 0,
      isBlankOrLowInfo: true,
      densityScore: 0,
    };
  }

  const meanY = sumY / count;
  const variance = Math.max(0, sumY2 / count - meanY * meanY);
  const lumaStd = Math.sqrt(variance);
  const edgeDensity = edgeHits / count;
  const meanGrad = gradSum / count;

  // 空白白板 / 纯色幕布 / 黑屏转场特征：笔迹梯度占比极低或对比度方差极小
  const isBlankOrLowInfo =
    (edgeDensity < 0.032 && lumaStd < 16) || edgeDensity < 0.014 || lumaStd < 8.5;

  const rawScore =
    edgeDensity * 100 * 1.6 + Math.min(lumaStd, 75) * 0.45 + Math.min(meanGrad, 45) * 0.35;
  const densityScore = isBlankOrLowInfo ? rawScore * 0.15 : rawScore;

  return {
    edgeDensity,
    meanGrad,
    lumaStd,
    isBlankOrLowInfo,
    densityScore,
  };
}

/**
 * 将候选帧按时间切为 4 个等分子段，每段优先挑选「笔迹密度最高且位置偏后」的板书终态帧，
 * 主动跳过刚擦完的空白白板与半成品板书，保证输出 4 格严格时间递增。
 */
function selectHighDensityBoardEndStates(
  candidates: BoardCandidate[],
  winStart: number,
  winEnd: number,
): BoardCandidate[] {
  if (candidates.length === 0) return [];
  const span = Math.max(0.2, winEnd - winStart);
  const subSpan = span / BOARD_TARGET_CELLS;
  const selected: BoardCandidate[] = [];

  for (let seg = 0; seg < BOARD_TARGET_CELLS; seg++) {
    const subStart = winStart + subSpan * seg;
    const subEnd = seg === BOARD_TARGET_CELLS - 1 ? winEnd + 0.05 : winStart + subSpan * (seg + 1);
    const inSub = candidates.filter(
      (c) => c.timestamp >= subStart - 0.01 && c.timestamp < subEnd,
    );

    const poolBase = inSub.length > 0 ? inSub : candidates;
    const nonBlankPool = poolBase.filter((c) => !c.isBlankOrLowInfo);
    const activePool = nonBlankPool.length > 0 ? nonBlankPool : poolBase;

    const scoreCandidate = (cand: BoardCandidate) => {
      const posInSub = Math.max(0, Math.min(1, (cand.timestamp - subStart) / Math.max(0.1, subSpan)));
      // 位置偏后加成：同一页板书优先取写完的终态，但高密度板书仍压倒刚擦空的白板
      return cand.densityScore * (0.82 + 0.28 * posInSub);
    };

    const sorted = [...activePool].sort((a, b) => scoreCandidate(b) - scoreCandidate(a));
    let picked = sorted[0];

    // 若与上一子段选中帧几乎静止重复，优先在该子段内挑选另一高密度不同画面以提升信息覆盖
    const prevPicked = selected[selected.length - 1];
    if (prevPicked && sorted.length > 1) {
      const diffPrev = computeMeanRgbDiff(picked.rgbSample, prevPicked.rgbSample);
      if (diffPrev < 3.5) {
        const distinctAlt = sorted.find(
          (cand) =>
            computeMeanRgbDiff(cand.rgbSample, prevPicked.rgbSample) >= 3.5 &&
            cand.densityScore >= picked.densityScore * 0.72,
        );
        if (distinctAlt) {
          picked = distinctAlt;
        }
      }
    }

    if (picked) {
      selected.push(picked);
    }
  }

  // 极端情况兜底补齐 4 格并保证时间递增
  while (selected.length < BOARD_TARGET_CELLS && candidates.length > 0) {
    const fallback = candidates[Math.min(candidates.length - 1, selected.length)];
    selected.push(fallback);
  }

  selected.sort((a, b) => a.timestamp - b.timestamp);
  return selected.slice(0, BOARD_TARGET_CELLS);
}

/** 内部共享核心：复用已加载的离屏 `<video>` 在 `[winStart, winEnd]` 构建单张 `1050×588` 2×2 高清板书终态图。 */
async function buildHighResBoardGridWithVideo(params: {
  video: HTMLVideoElement;
  winStart: number;
  winEnd: number;
  candidateCount: number;
  onProgress?: (info: StoryboardProgressInfo) => void;
  signal?: AbortSignal;
}): Promise<HighResBoardGridResult> {
  const { video, winStart, winEnd, candidateCount, onProgress, signal } = params;
  const spec = HIGH_RES_BOARD_GRID_SPEC;
  const span = Math.max(0.2, winEnd - winStart);
  const sampleCount = Math.max(8, Math.min(24, Math.round(candidateCount)));

  const timestamps: number[] = [];
  if (span < 1.2) {
    for (let i = 0; i < BOARD_TARGET_CELLS; i++) {
      timestamps.push(winStart + (span * i) / Math.max(1, BOARD_TARGET_CELLS - 1));
    }
  } else {
    // 轻微避开绝对首尾 2% 边缘淡入黑屏，均匀采样 16~20 候选帧
    const padStart = Math.min(1.5, span * 0.02);
    const padEnd = Math.min(1.5, span * 0.02);
    const innerStart = winStart + padStart;
    const innerEnd = Math.max(innerStart + 0.4, winEnd - padEnd);
    const innerSpan = innerEnd - innerStart;
    for (let i = 0; i < sampleCount; i++) {
      const ratio = sampleCount > 1 ? i / (sampleCount - 1) : 0.5;
      timestamps.push(innerStart + innerSpan * ratio);
    }
  }

  const probeCanvas = document.createElement('canvas');
  probeCanvas.width = BOARD_SAMPLE_W;
  probeCanvas.height = BOARD_SAMPLE_H;
  const probeCtx = probeCanvas.getContext('2d', { willReadFrequently: true });
  if (!probeCtx) {
    throw new Error('浏览器 2D 画布上下文不可用，暂时无法提取高清板书终态图。');
  }

  const candidates: BoardCandidate[] = [];
  let skippedBlankCount = 0;

  for (let i = 0; i < timestamps.length; i++) {
    assertNotAborted(signal);
    const ts = timestamps[i];
    await seekVideoSafe(video, ts, signal);
    probeCtx.drawImage(video, 0, 0, BOARD_SAMPLE_W, BOARD_SAMPLE_H);
    const sample = new Uint8ClampedArray(
      probeCtx.getImageData(0, 0, BOARD_SAMPLE_W, BOARD_SAMPLE_H).data,
    );
    const metrics = analyzeBoardFrameMetrics(sample, BOARD_SAMPLE_W, BOARD_SAMPLE_H);
    if (metrics.isBlankOrLowInfo) {
      skippedBlankCount += 1;
    }
    candidates.push({
      timestamp: ts,
      rgbSample: sample,
      ...metrics,
    });

    const pct = 8 + Math.round(((i + 1) / timestamps.length) * 60);
    onProgress?.({
      percent: pct,
      stage: `正在扫描板书笔迹密度（${i + 1}/${timestamps.length}）…`,
    });
  }

  assertNotAborted(signal);
  const selected = selectHighDensityBoardEndStates(candidates, winStart, winEnd);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = spec.width;
  outCanvas.height = spec.height;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    throw new Error('板书终态输出画布创建失败，请重试。');
  }
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.fillStyle = CANVAS_LETTERBOX_BG;
  outCtx.fillRect(0, 0, spec.width, spec.height);

  const cells: AiStoryboardCellIn[] = [];
  for (let idx = 0; idx < selected.length; idx++) {
    assertNotAborted(signal);
    const item = selected[idx];
    await seekVideoSafe(video, item.timestamp, signal);

    const col = idx % spec.cols;
    const row = Math.floor(idx / spec.cols);
    const dx = col * spec.cellWidth;
    const dy = row * spec.cellHeight;
    const cellIndex = idx + 1;

    drawCellWithBadge(outCtx, video, dx, dy, spec.cellWidth, spec.cellHeight, cellIndex);
    cells.push({
      index: cellIndex,
      timestamp: Number(item.timestamp.toFixed(1)),
      label: formatSeconds(item.timestamp),
    });

    const pct = 70 + Math.round(((idx + 1) / selected.length) * 26);
    onProgress?.({
      percent: pct,
      stage: `正在合成 2×2 高清板书终态图（${idx + 1}/${selected.length}）…`,
    });
  }

  const dataUrl = exportCanvasAsBoundedJpeg(outCanvas, 0.86);
  onProgress?.({ percent: 100, stage: '2×2 高清板书终态图已就绪' });

  return {
    dataUrl,
    width: spec.width,
    height: spec.height,
    cellWidth: spec.cellWidth,
    cellHeight: spec.cellHeight,
    estimatedTokens: spec.estimatedTokens,
    cells,
    cellManifest: cells,
    scannedCount: candidates.length,
    skippedBlankCount,
    windowStart: winStart,
    windowEnd: winEnd,
  };
}

/**
 * 构建 `1050×588`（≈384 Token）`2×2` 高清板书终态拼图（单格 `525×294`，面积为旧 9 格的 4 倍）：
 * 在 `[startSec, endSec]` 采样 16~20 候选帧到 `96×54` 离屏画布，计算笔迹梯度密度与对比度方差，
 * 主动惩罚/跳过空白白板与低信息纯色帧，4 子段各精选偏后高密度终态帧并烧录 `#1`~`#4` 编号角标。
 */
export async function buildHighResBoardGrid(
  options: BuildHighResBoardGridOptions,
): Promise<HighResBoardGridResult> {
  const {
    videoSrc,
    startSec,
    endSec,
    durationHint = 0,
    candidateCount = 18,
    onProgress,
    signal,
  } = options;

  onProgress?.({ percent: 4, stage: '正在准备离屏解码器…' });
  const video = await loadOffscreenVideo(videoSrc, signal);
  try {
    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : Math.max(1, durationHint, endSec);
    const safeMax = Math.max(0.1, duration - 0.2);
    const winStart = Math.max(0, Math.min(safeMax, startSec));
    const winEnd = Math.max(winStart + 0.2, Math.min(safeMax, endSec));

    return await buildHighResBoardGridWithVideo({
      video,
      winStart,
      winEnd,
      candidateCount,
      onProgress,
      signal,
    });
  } finally {
    disposeOffscreenVideo(video);
  }
}

/**
 * 为「精准听课总结」模式抽取视觉校准图（单次打开离屏视频，专门校准公式与同音错别字）：
 * - 选定区间 ≤ 25 分钟：抽取 1 张 `2×2` 高清板书终态图（4 个终态帧）；
 * - 选定区间 > 25 分钟：均分前后两半各抽 1 张（共 2 张、8 个高清板书终态帧）。
 */
export async function buildTranscriptCalibrationGrids(
  options: BuildTranscriptCalibrationGridsOptions,
): Promise<TranscriptCalibrationGridsResult> {
  const { videoSrc, startSec, endSec, durationHint = 0, onProgress, signal } = options;

  onProgress?.({ percent: 4, stage: '正在准备高清板书终态校准解码器…' });
  const video = await loadOffscreenVideo(videoSrc, signal);
  try {
    const duration =
      Number.isFinite(video.duration) && video.duration > 0
        ? video.duration
        : Math.max(1, durationHint, endSec);
    const safeMax = Math.max(0.1, duration - 0.2);
    const winStart = Math.max(0, Math.min(safeMax, startSec));
    const winEnd = Math.max(winStart + 0.2, Math.min(safeMax, endSec));
    const spanSecs = Math.max(0.2, winEnd - winStart);

    const segments: Array<{ start: number; end: number; label: string }> =
      spanSecs > TRANSCRIPT_DUAL_GRID_THRESHOLD_SECS
        ? [
            {
              start: winStart,
              end: winStart + spanSecs / 2,
              label: '前半段（1/2）',
            },
            {
              start: winStart + spanSecs / 2,
              end: winEnd,
              label: '后半段（2/2）',
            },
          ]
        : [{ start: winStart, end: winEnd, label: '全区间（1/1）' }];

    const grids: HighResBoardGridResult[] = [];
    for (let i = 0; i < segments.length; i++) {
      assertNotAborted(signal);
      const seg = segments[i];
      const basePct = Math.round((i / segments.length) * 100);
      const segPctSpan = 100 / segments.length;

      const grid = await buildHighResBoardGridWithVideo({
        video,
        winStart: seg.start,
        winEnd: seg.end,
        candidateCount: 18,
        signal,
        onProgress: (info) => {
          const overall = Math.min(99, Math.max(5, Math.round(basePct + (info.percent / 100) * segPctSpan)));
          onProgress?.({
            percent: overall,
            stage: `抽取板书校准图 ${seg.label} · ${info.stage}`,
          });
        },
      });
      grids.push(grid);
    }

    onProgress?.({
      percent: 100,
      stage: `已完成 ${grids.length} 张 2×2 高清板书校准图抽取`,
    });

    return {
      grids,
      images: grids.map((g) => g.dataUrl),
      totalFrames: grids.length * HIGH_RES_BOARD_GRID_SPEC.cellsPerGrid,
      estimatedVisionTokens: grids.length * HIGH_RES_BOARD_GRID_SPEC.estimatedTokens,
    };
  } finally {
    disposeOffscreenVideo(video);
  }
}
