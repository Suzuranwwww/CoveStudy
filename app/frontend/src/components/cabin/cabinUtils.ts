/**
 * 学习舱通用纯工具函数（cabinUtils）。
 *
 * 职责：
 * 1. 视频时间戳 / PDF 页码格式化与进度百分比计算；
 * 2. 原画截帧与鼠标框选局部高清裁切（严格控长边 ≤ 1050px 与 JPEG 体积 ≤ 1.45MB）；
 * 3. 解析 AI 回复中的 `[第X格 MM:SS]`、`MM:SS`、`第 N 页` 锚点，驱动前端一键点击回跳；
 * 4. 快捷键防输入框误触守卫与共享视觉附件类型定义。
 */

import type { AiStoryboardCellIn, ResourceOut, ResourceType } from '@/types/api';

/** 分镜画质档位：省流档（≈222 Token）与清晰档（≈384 Token）。 */
export type StoryboardPreset = 'economy' | 'clear';

/** 视觉附件模式（不含纯文本模式）。 */
export type CabinAttachmentMode = 'frame' | 'crop' | 'storyboard';

/** 归一化裁切矩形（取值区间 0..1，相对真实视频帧或 PDF 渲染画布）。 */
export interface NormalizedCropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 附带在学习舱助教输入框上方的单图视觉附件。 */
export interface CabinVisualAttachment {
  id: string;
  mode: CabinAttachmentMode;
  dataUrl: string;
  width: number;
  height: number;
  anchorValue: number;
  anchorLabel: string;
  preset?: StoryboardPreset;
  estimatedTokens?: number;
  cells?: AiStoryboardCellIn[];
  caption: string;
}

/** 驱动左侧视频或 PDF 跳转的指令信号（用自增 seq 保证重复点同一锚点也能生效）。 */
export interface CabinSeekSignal {
  value: number;
  seq: number;
}

/** AI 回复行内解析片段：纯文本或可点击跳转的锚点胶囊。 */
export type ParsedAnchorSegment =
  | { type: 'text'; text: string }
  | {
      type: 'anchor';
      label: string;
      anchorValue: number;
      anchorKind: 'time' | 'page';
      cellIndex?: number;
    };

/** 单张 Base64 图片前端软上限（预留安全余量，严格低于后端 1_500_000 硬限）。 */
export const MAX_FRONTEND_IMAGE_CHARS = 1_450_000;

/** 把秒数格式化为 `MM:SS`（满 1 小时自动升为 `HH:MM:SS`）。 */
export function formatSeconds(seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return hrs > 0 ? `${pad(hrs)}:${pad(mins)}:${pad(secs)}` : `${pad(mins)}:${pad(secs)}`;
}

/** 把 `MM:SS` 或 `HH:MM:SS` 文本解析为秒数；格式不合法时返回 null。 */
export function parseTimecodeToSeconds(raw: string): number | null {
  const parts = raw
    .trim()
    .split(':')
    .map((segment) => Number(segment));
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  if (parts.length === 2) {
    const [m, s] = parts;
    if (s >= 60) return null;
    return m * 60 + s;
  }
  if (parts.length === 3) {
    const [h, m, s] = parts;
    if (m >= 60 || s >= 60) return null;
    return h * 3600 + m * 60 + s;
  }
  return null;
}

/** 根据资料类型与当前锚点生成可读标签（如 `14:32` / `第 12 页`）。 */
export function formatAnchorLabel(resourceType: ResourceType, anchorValue: number): string {
  if (resourceType === 'video') {
    return formatSeconds(anchorValue);
  }
  if (resourceType === 'pdf') {
    const page = Math.max(1, Math.round(anchorValue || 1));
    return `第 ${page} 页`;
  }
  return '当前进度';
}

/** 格式化资料卡片上的进度文本（如 `14:32 / 45:00` 或 `第 12 / 180 页`）。 */
export function formatResourceProgress(resource: ResourceOut): string {
  if (resource.resource_type === 'video') {
    const cur = formatSeconds(resource.progress_value);
    if (resource.total_value > 0) {
      return `${cur} / ${formatSeconds(resource.total_value)}`;
    }
    return resource.progress_value > 0 ? `已看到 ${cur}` : '尚未开始播放';
  }
  if (resource.resource_type === 'pdf') {
    const page = Math.max(1, Math.round(resource.progress_value || 1));
    const total = Math.round(resource.total_value || 0);
    return total > 0 ? `第 ${page} / ${total} 页` : `第 ${page} 页`;
  }
  return '网页资料';
}

/** 计算资料进度百分比（0..100）。 */
export function computeResourcePercent(resource: ResourceOut): number {
  if (!Number.isFinite(resource.total_value) || resource.total_value <= 0) {
    return 0;
  }
  const ratio = (resource.progress_value / resource.total_value) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

/** 判断键盘事件是否发生在文本输入控件内，防止播放/翻页快捷键误触。 */
export function isTextInputFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
    return true;
  }
  return target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'));
}

/** 将 Canvas 导出为受体积硬控保护的 JPEG Data URL（确保绝不触发后端 1.5MB 拦截）。 */
export function exportCanvasAsBoundedJpeg(
  canvas: HTMLCanvasElement,
  initialQuality = 0.85,
): string {
  let quality = initialQuality;
  let dataUrl = canvas.toDataURL('image/jpeg', quality);
  while (dataUrl.length > MAX_FRONTEND_IMAGE_CHARS && quality > 0.45) {
    quality = Math.max(0.42, Number((quality - 0.1).toFixed(2)));
    dataUrl = canvas.toDataURL('image/jpeg', quality);
  }
  return dataUrl;
}

/** 获取视频或画布的原生像素尺寸。 */
function getSourceIntrinsicSize(source: HTMLVideoElement | HTMLCanvasElement): {
  width: number;
  height: number;
} {
  if (source instanceof HTMLVideoElement) {
    return {
      width: source.videoWidth || 0,
      height: source.videoHeight || 0,
    };
  }
  return {
    width: source.width || 0,
    height: source.height || 0,
  };
}

/** 从原生视频或高清 PDF 画布截取完整清晰画面（长边上限默认 1050px，JPEG 0.85）。 */
export function captureFullFrame(
  source: HTMLVideoElement | HTMLCanvasElement,
  maxLongEdge = 1050,
  quality = 0.85,
): { dataUrl: string; width: number; height: number } {
  const { width: srcW, height: srcH } = getSourceIntrinsicSize(source);
  if (srcW <= 0 || srcH <= 0) {
    throw new Error('当前画面尚未就绪，请等待加载完成后再尝试拍图。');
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
    throw new Error('浏览器画布初始化失败，请重试。');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, srcW, srcH, 0, 0, outW, outH);

  return {
    dataUrl: exportCanvasAsBoundedJpeg(canvas, quality),
    width: outW,
    height: outH,
  };
}

/** 按归一化选区直接从原生清晰度视频源或高分 PDF 画布裁切局部放大图（长边上限 1050px）。 */
export function cropSourceRegion(
  source: HTMLVideoElement | HTMLCanvasElement,
  rect: NormalizedCropRect,
  maxLongEdge = 1050,
  quality = 0.85,
): { dataUrl: string; width: number; height: number } {
  const { width: srcW, height: srcH } = getSourceIntrinsicSize(source);
  if (srcW <= 0 || srcH <= 0) {
    throw new Error('当前画面尚未就绪，请等待加载完成后再框选放大。');
  }

  const sx = Math.max(0, Math.min(srcW - 2, Math.round(rect.x * srcW)));
  const sy = Math.max(0, Math.min(srcH - 2, Math.round(rect.y * srcH)));
  const sw = Math.max(8, Math.min(srcW - sx, Math.round(rect.w * srcW)));
  const sh = Math.max(8, Math.min(srcH - sy, Math.round(rect.h * srcH)));

  const longEdge = Math.max(sw, sh);
  const scale = longEdge > maxLongEdge ? maxLongEdge / longEdge : 1;
  const outW = Math.max(8, Math.round(sw * scale));
  const outH = Math.max(8, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('浏览器画布初始化失败，请重试。');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, outW, outH);

  return {
    dataUrl: exportCanvasAsBoundedJpeg(canvas, quality),
    width: outW,
    height: outH,
  };
}

/**
 * 解析 AI 回复单行中的可点击时间/页码引用：
 * - 视频支持 `[第3格 14:22]`、`[第3格 01:14:22]`、`（第3格 14:22）`、以及独立 `14:22` / `01:14:22`；
 * - PDF 支持 `第 12 页`、`第12页`、`[第 12 页]`。
 */
export function parseReplyAnchors(
  text: string,
  resourceType: ResourceType,
  cellManifest?: AiStoryboardCellIn[],
): ParsedAnchorSegment[] {
  if (!text) return [];

  const cellMap = new Map<number, AiStoryboardCellIn>();
  if (cellManifest) {
    for (const cell of cellManifest) {
      cellMap.set(cell.index, cell);
    }
  }

  const segments: ParsedAnchorSegment[] = [];
  const pattern =
    resourceType === 'pdf'
      ? /\[?第\s*(\d{1,5})\s*页\]?/g
      : /(?:\[|【)?(?:第\s*(\d{1,2})\s*格|#(\d{1,2}))\s*[:：\-—]?\s*(\d{1,2}:\d{2}(?::\d{2})?)(?:\]|】)?|(?<![\d:])(\d{1,2}:\d{2}(?::\d{2})?)(?![\d:])/g;

  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    const start = match.index;
    const fullMatch = match[0];

    if (start > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, start) });
    }

    if (resourceType === 'pdf') {
      const pageNum = Math.max(1, Number(match[1]));
      segments.push({
        type: 'anchor',
        label: `第 ${pageNum} 页`,
        anchorValue: pageNum,
        anchorKind: 'page',
      });
    } else {
      const cellIdxRaw = match[1] || match[2];
      const cellTimeRaw = match[3];
      const standaloneTimeRaw = match[4];

      if (cellIdxRaw && cellTimeRaw) {
        const cellIndex = Number(cellIdxRaw);
        const parsedSec = parseTimecodeToSeconds(cellTimeRaw);
        const mappedCell = cellMap.get(cellIndex);
        const targetSec = mappedCell ? mappedCell.timestamp : parsedSec;

        if (targetSec !== null) {
          segments.push({
            type: 'anchor',
            label: `第${cellIndex}格 ${formatSeconds(targetSec)}`,
            anchorValue: targetSec,
            anchorKind: 'time',
            cellIndex,
          });
        } else {
          segments.push({ type: 'text', text: fullMatch });
        }
      } else if (standaloneTimeRaw) {
        const parsedSec = parseTimecodeToSeconds(standaloneTimeRaw);
        if (parsedSec !== null) {
          segments.push({
            type: 'anchor',
            label: formatSeconds(parsedSec),
            anchorValue: parsedSec,
            anchorKind: 'time',
          });
        } else {
          segments.push({ type: 'text', text: fullMatch });
        }
      } else {
        segments.push({ type: 'text', text: fullMatch });
      }
    }

    cursor = start + fullMatch.length;
  }

  if (cursor < text.length) {
    segments.push({ type: 'text', text: text.slice(cursor) });
  }

  return segments;
}

/** 构造带时间戳的唯一附件 ID。 */
export function createAttachmentId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}
