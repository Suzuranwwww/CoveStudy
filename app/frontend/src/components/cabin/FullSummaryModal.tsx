/**
 * Phase 3 · T3.1e 双模式全篇课程总结三合一组件集（FullSummaryModal.tsx）。
 *
 * 导出三个紧密协作的界面模块：
 * 1. `SummaryMarkdownBody`：结构化课程总结 Markdown 渲染器，清晰呈现四段学霸复盘讲义
 *    （含 3 道自测题与答案要点），自动把所有 `[MM:SS]` / `[HH:MM:SS]` / `第 N 页` 渲染为可点击回跳胶囊；
 * 2. `FullSummaryPinnedCard`：右侧「视觉助教」页签顶部置顶的可折叠全篇总结卡，透明展示
 *    `mode_label` 与 `context_used`（含思考强度），支持一键放大阅读、存笔记、转存认知卡、重算与清空缓存；
 * 3. `FullSummaryModal`：支持两种模态：
 *    - `generate`：视频双模式选择卡（精准听课总结 · 选装 230MB 离线引擎现场安装/语种/卸载 vs
 *      轻量快速总结 · 2×2 高清板书终态选帧）+ 通用单次思考强度五档选择条（联动目标 V1.6 Skill 提示）+
 *      PDF 0 视觉 Token 页码区间 + 实时 3 阶段/分窗进度条与随时取消；
 *    - `reader`：沉浸大屏阅读弹窗，点击任意时间/页码胶囊瞬时驱动主舞台跳转。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertCircle,
  AudioLines,
  BookMarked,
  BookOpenText,
  BookmarkPlus,
  Brain,
  Captions,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  Download,
  FileText,
  Layers,
  LayoutGrid,
  Loader2,
  Maximize2,
  RefreshCw,
  Settings,
  Sparkles,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { api, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import type {
  AsrEngineStatusOut,
  AsrLanguage,
  GoalSkillOut,
  ReasoningEffortLevel,
  ResourceOut,
  ResourceSummaryCacheOut,
  ResourceType,
} from '@/types/api';
import {
  formatSeconds,
  parseTimecodeToSeconds,
} from '@/components/cabin/cabinUtils';
import {
  HIGH_RES_BOARD_GRID_SPEC,
  planFullVideoWindows,
} from '@/components/cabin/storyboardEngine';

// --------------------------------------------------------------------------------------
// 共享类型定义与常量（供 CabinPage 驱动双模式全篇总结流水线）
// --------------------------------------------------------------------------------------

export type VideoSummaryMode = 'transcript' | 'lightweight';

export interface FullSummaryStepItem {
  label: string;
  spanLabel?: string;
  status: 'pending' | 'running' | 'done';
  tokens?: number;
}

export interface FullSummaryProgressState {
  currentStep: number;
  totalSteps: number;
  percent: number;
  stageText: string;
  steps: FullSummaryStepItem[];
}

export interface FullSummaryRunRequest {
  kind: 'video' | 'pdf';
  /** 视频双模式：精准听课总结（离线语音+高清板书校准） vs 轻量快速总结（2×2 高清板书终态） */
  videoMode?: VideoSummaryMode;
  /** 精准听课模式：离线识别语种（默认 auto 自动兼容中英混讲） */
  language?: AsrLanguage;
  /** 精准听课模式：已有字幕时是否强制重新离线转写覆盖旧字幕 */
  forceRetranscribe?: boolean;
  startSec?: number;
  endSec?: number;
  includeHandout?: boolean;
  startPage?: number;
  endPage?: number;
  /** 单次思考强度覆盖档位 */
  thinkingEffort?: ReasoningEffortLevel;
}

const ASR_POLL_MS = 1000;
const DUAL_CALIBRATION_THRESHOLD_SECS = 25 * 60;

const SUMMARY_EFFORT_OPTIONS: ReadonlyArray<{
  value: ReasoningEffortLevel;
  label: string;
  hint: string;
}> = [
  { value: 'auto', label: '智能', hint: '智能省流：分段关闭思考，全篇有 Skill 自动深度思考' },
  { value: 'none', label: '关闭', hint: '显式关闭思考链，速度最快最省 Token' },
  { value: 'low', label: '轻度', hint: '轻度思考，逻辑清晰且响应快速' },
  { value: 'high', label: '深度', hint: '深度思考，适合复杂学科与学霸讲义复盘' },
  { value: 'max', label: '极致', hint: '极致思考，最高推理深度（最长支持 120s）' },
];

const ASR_LANGUAGE_OPTIONS: ReadonlyArray<{
  value: AsrLanguage;
  label: string;
}> = [
  { value: 'auto', label: '自动(中英)' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: '英文' },
  { value: 'yue', label: '粤语' },
];

function formatAsrStageText(status: AsrEngineStatusOut): string {
  switch (status.stage) {
    case 'installing_packages':
      return '阶段 1/2 · 正在安装本地语音组件（av / sherpa-onnx）…';
    case 'downloading_model':
      return '阶段 2/2 · 正在从国内镜像下载 230MB 语音模型…';
    case 'ready':
      return '离线听课引擎已就绪';
    case 'failed':
      return status.error || '安装未完成，请检查网络后重试';
    case 'cancelled':
      return '安装已取消，随时可重新开始';
    default:
      return '准备安装离线听课引擎…';
  }
}

// --------------------------------------------------------------------------------------
// 一、结构化 Markdown + 可点击时间/页码胶囊渲染器
// --------------------------------------------------------------------------------------

type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'anchor'; label: string; anchorValue: number; anchorKind: 'time' | 'page' };

/** 把单行文本解析为锚点胶囊、粗体、行内代码与纯文本片段（视频自动剥离 `[MM:SS]` 外层方括号）。 */
function parseInlineSummaryTokens(
  line: string,
  resourceType: ResourceType,
): InlineToken[] {
  const tokens: InlineToken[] = [];
  const anchorPattern =
    resourceType === 'pdf'
      ? /(?:\[|【)?第\s*(\d{1,5})\s*页(?:\]|】)?/g
      : /(?:\[|【)?(\d{1,2}:\d{2}(?::\d{2})?)(?:\]|】)?/g;

  const pushFormattedText = (raw: string) => {
    if (!raw) return;
    const styleRe = /\*\*([^*]+)\*\*|`([^`]+)`/g;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = styleRe.exec(raw)) !== null) {
      if (m.index > last) {
        tokens.push({ kind: 'text', text: raw.slice(last, m.index) });
      }
      if (m[1] !== undefined) {
        tokens.push({ kind: 'bold', text: m[1] });
      } else if (m[2] !== undefined) {
        tokens.push({ kind: 'code', text: m[2] });
      }
      last = m.index + m[0].length;
    }
    if (last < raw.length) {
      tokens.push({ kind: 'text', text: raw.slice(last) });
    }
  };

  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = anchorPattern.exec(line)) !== null) {
    const start = match.index;
    const full = match[0];

    // 避免误匹配时间数字紧邻其他数字或冒号（如比例或代码）
    if (resourceType !== 'pdf') {
      const prevChar = start > 0 ? line[start - 1] : '';
      const nextChar = start + full.length < line.length ? line[start + full.length] : '';
      if (/[\d:]/.test(prevChar) || /[\d:]/.test(nextChar)) {
        continue;
      }
    }

    if (start > cursor) {
      pushFormattedText(line.slice(cursor, start));
    }

    if (resourceType === 'pdf') {
      const pageNum = Math.max(1, Number(match[1]));
      tokens.push({
        kind: 'anchor',
        label: `第 ${pageNum} 页`,
        anchorValue: pageNum,
        anchorKind: 'page',
      });
    } else {
      const sec = parseTimecodeToSeconds(match[1]);
      if (sec !== null) {
        tokens.push({
          kind: 'anchor',
          label: formatSeconds(sec),
          anchorValue: sec,
          anchorKind: 'time',
        });
      } else {
        pushFormattedText(full);
      }
    }
    cursor = start + full.length;
  }

  if (cursor < line.length) {
    pushFormattedText(line.slice(cursor));
  }
  return tokens;
}

export interface SummaryMarkdownBodyProps {
  markdown: string;
  resourceType: ResourceType;
  onJumpTo: (anchorValue: number) => void;
  /** 放大阅读弹窗模式下启用更舒展的排版字号与行距 */
  relaxed?: boolean;
}

export function SummaryMarkdownBody({
  markdown,
  resourceType,
  onJumpTo,
  relaxed = false,
}: SummaryMarkdownBodyProps) {
  const renderInline = useCallback(
    (text: string): ReactNode => {
      const tokens = parseInlineSummaryTokens(text, resourceType);
      return tokens.map((tok, idx) => {
        if (tok.kind === 'text') return <span key={idx}>{tok.text}</span>;
        if (tok.kind === 'bold') {
          return (
            <strong key={idx} className="font-semibold" style={{ color: 'var(--text-primary)' }}>
              {tok.text}
            </strong>
          );
        }
        if (tok.kind === 'code') {
          return (
            <code
              key={idx}
              className="mx-0.5 px-1 py-0.2 font-mono text-[0.92em]"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-primary)',
              }}
            >
              {tok.text}
            </code>
          );
        }
        return (
          <button
            key={idx}
            type="button"
            onClick={() => onJumpTo(tok.anchorValue)}
            title={`点击立即跳转到 ${tok.label}`}
            className="cabin-anchor-pill mx-0.5"
          >
            {tok.anchorKind === 'page' ? (
              <FileText className="h-3 w-3 shrink-0" strokeWidth={2} />
            ) : (
              <Clock className="h-3 w-3 shrink-0" strokeWidth={2} />
            )}
            <span>{tok.label}</span>
          </button>
        );
      });
    },
    [onJumpTo, resourceType],
  );

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');

  return (
    <div
      data-selectable="true"
      className={`flex flex-col ${relaxed ? 'gap-2.5 text-[length:var(--font-size-base)] leading-7' : 'cabin-readable-body gap-1.5 text-[length:var(--font-size-sm)] leading-relaxed'}`}
      style={{ color: 'var(--text-primary)' }}
    >
      {lines.map((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return <div key={idx} className={relaxed ? 'h-1.5' : 'h-0.5'} />;
        }

        // 分隔线（--- / ***）
        if (/^[-*_]{3,}$/.test(trimmed)) {
          return (
            <hr
              key={idx}
              className="my-1 border-0"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            />
          );
        }

        // Markdown 标题（#### / ### / ## / #）
        const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
        if (headingMatch) {
          return (
            <h4
              key={idx}
              className={`cabin-summary-heading m-0 font-semibold ${
                relaxed
                  ? 'mt-2 text-[length:var(--font-size-base)]'
                  : 'mt-1.5 text-[length:var(--font-size-sm)]'
              }`}
            >
              {renderInline(headingMatch[1])}
            </h4>
          );
        }

        // 引用块（常用于答案要点、口诀或复盘提醒）
        const quoteMatch = trimmed.match(/^>\s*(.+)$/);
        if (quoteMatch) {
          return (
            <div key={idx} className="cabin-summary-quote text-[0.95em]">
              <p className="m-0 break-words">{renderInline(quoteMatch[1])}</p>
            </div>
          );
        }

        // 无序列表项（- / * / •）
        const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
        if (bulletMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span
                className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: 'var(--accent)' }}
              />
              <p className="m-0 min-w-0 flex-1 break-words">{renderInline(bulletMatch[1])}</p>
            </div>
          );
        }

        // 有序列表项（1. / 1、）
        const orderedMatch = trimmed.match(/^(\d{1,2})[.、]\s+(.+)$/);
        if (orderedMatch) {
          return (
            <div key={idx} className="flex items-start gap-2 pl-1">
              <span
                className="shrink-0 font-mono text-[length:var(--font-size-xs)] font-semibold"
                style={{ color: 'var(--accent)', marginTop: '2px' }}
              >
                {orderedMatch[1]}.
              </span>
              <p className="m-0 min-w-0 flex-1 break-words">{renderInline(orderedMatch[2])}</p>
            </div>
          );
        }

        return (
          <p key={idx} className="m-0 break-words">
            {renderInline(trimmed)}
          </p>
        );
      })}
    </div>
  );
}

// --------------------------------------------------------------------------------------
// 二、右侧「视觉助教」页签顶置可折叠全篇总结卡
// --------------------------------------------------------------------------------------

export interface FullSummaryPinnedCardProps {
  resource: ResourceOut;
  summary: ResourceSummaryCacheOut | null;
  loading?: boolean;
  running?: boolean;
  onJumpTo: (anchorValue: number) => void;
  onOpenGenerate: () => void;
  onOpenReader: () => void;
  onSaveToNote: () => Promise<void>;
  onPromoteToCard: () => Promise<void>;
  onClearCache: () => Promise<void>;
}

export function FullSummaryPinnedCard({
  resource,
  summary,
  loading = false,
  running = false,
  onJumpTo,
  onOpenGenerate,
  onOpenReader,
  onSaveToNote,
  onPromoteToCard,
  onClearCache,
}: FullSummaryPinnedCardProps) {
  const [expanded, setExpanded] = useState<boolean>(true);
  const [savingNote, setSavingNote] = useState<boolean>(false);
  const [savedNote, setSavedNote] = useState<boolean>(false);
  const [promotingCard, setPromotingCard] = useState<boolean>(false);
  const [promotedCard, setPromotedCard] = useState<boolean>(false);
  const [confirmClear, setConfirmClear] = useState<boolean>(false);
  const [clearing, setClearing] = useState<boolean>(false);

  // 总结内容刷新或切换资料时重置一次状态标记并默认展开
  useEffect(() => {
    setExpanded(true);
    setSavedNote(false);
    setPromotedCard(false);
    setConfirmClear(false);
  }, [resource.id, summary?.updated_at]);

  if (loading) {
    return (
      <div
        className="mx-3 mt-3 flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
          color: 'var(--text-muted)',
        }}
      >
        <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
        <span>正在读取本课全篇总结缓存…</span>
      </div>
    );
  }

  // 尚未生成总结时的轻巧一键入口条
  if (!summary) {
    return (
      <div
        className="mx-3 mt-3 flex items-center justify-between gap-2 px-3 py-2"
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface-subtle)',
          border: '1px solid var(--border-subtle)',
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          <BookOpenText
            className="h-4 w-4 shrink-0"
            style={{ color: 'var(--accent)' }}
            strokeWidth={2}
          />
          <span
            className="truncate text-[length:var(--font-size-xs)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {resource.resource_type === 'pdf'
              ? '可一键 0 视觉 Token 生成本章节结构化总结'
              : '可一键分窗提炼整课时间轴与核心考点'}
          </span>
        </div>
        <button
          type="button"
          disabled={running}
          onClick={onOpenGenerate}
          className="cabin-tool-btn cabin-summary-btn shrink-0 px-2.5 py-1 text-[11px]"
        >
          <Sparkles className="h-3 w-3" strokeWidth={2} />
          <span>{running ? '生成中…' : '全篇总结'}</span>
        </button>
      </div>
    );
  }

  return (
    <section className="cabin-summary-card cabin-reveal mx-3 mt-3" aria-label="本课全篇课程总结">
      {/* 卡片头部 */}
      <div
        className="flex items-center justify-between gap-2 px-3 py-2"
        style={{
          borderBottom: expanded ? '1px solid var(--border-subtle)' : 'none',
          backgroundColor: 'var(--accent-soft)',
        }}
      >
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left"
        >
          <BookOpenText
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: 'var(--accent)' }}
            strokeWidth={2}
          />
          <span
            className="truncate text-[length:var(--font-size-xs)] font-semibold"
            style={{ color: 'var(--text-primary)' }}
          >
            全篇课程总结
          </span>
          {summary.span_label && (
            <span
              className="hidden shrink-0 px-1.5 py-0.2 font-mono text-[10.5px] sm:inline"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--bg-surface-elevated)',
                border: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)',
              }}
            >
              {summary.span_label}
            </span>
          )}
        </button>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={onOpenReader}
            title="在宽屏弹窗中舒适阅读全篇总结"
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-surface-elevated)]"
            style={{
              borderRadius: 'var(--radius-xs)',
              color: 'var(--accent)',
            }}
          >
            <Maximize2 className="h-3 w-3" strokeWidth={2} />
            <span>放大阅读</span>
          </button>

          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-label={expanded ? '折叠全篇总结' : '展开全篇总结'}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-surface-elevated)]"
            style={{ color: 'var(--text-secondary)' }}
          >
            {expanded ? (
              <ChevronUp className="h-3.5 w-3.5" strokeWidth={2} />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={2} />
            )}
          </button>
        </div>
      </div>

      {/* 展开主体与动作底栏 */}
      {expanded && (
        <div className="flex flex-col">
          <div className="max-h-[250px] overflow-y-auto px-3 py-2.5">
            <SummaryMarkdownBody
              markdown={summary.summary_markdown}
              resourceType={resource.resource_type}
              onJumpTo={onJumpTo}
            />
          </div>

          {/* 元信息透明栏（展示模式、Token 与上下文含思考强度） */}
          <div
            className="flex flex-col gap-1 px-3 py-1.5 text-[10.5px]"
            style={{
              borderTop: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--bg-surface-subtle)',
              color: 'var(--text-muted)',
            }}
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex items-center gap-1 font-mono">
                <Cpu className="h-3 w-3" strokeWidth={2} />
                <span>总计 {summary.total_tokens} Token</span>
              </span>
              {summary.mode_label && (
                <span
                  className="px-1.5 py-0.2 font-medium"
                  style={{
                    borderRadius: 'var(--radius-pill)',
                    backgroundColor: 'var(--bg-surface-elevated)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {summary.mode_label}
                </span>
              )}
              {summary.updated_at && (
                <span className="font-mono">· {summary.updated_at.slice(5, 16)}</span>
              )}
            </div>
            {summary.context_used && (
              <div
                className="truncate text-[10.5px]"
                title={summary.context_used}
                style={{ color: 'var(--text-secondary)' }}
              >
                {summary.context_used}
              </div>
            )}
          </div>

          {/* 快捷动作栏：存笔记 / 转存认知卡 / 重新生成 / 清空缓存 */}
          <div
            className="flex flex-wrap items-center justify-between gap-1.5 px-3 py-2"
            style={{
              borderTop: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--bg-surface)',
            }}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={savingNote || savedNote}
                onClick={async () => {
                  setSavingNote(true);
                  try {
                    await onSaveToNote();
                    setSavedNote(true);
                  } finally {
                    setSavingNote(false);
                  }
                }}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-70"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  border: `1px solid ${savedNote ? 'var(--status-on-border)' : 'var(--accent-border)'}`,
                  backgroundColor: savedNote ? 'var(--status-on-soft)' : 'transparent',
                  color: savedNote ? 'var(--status-on)' : 'var(--accent)',
                }}
              >
                {savedNote ? (
                  <Check className="h-3 w-3 shrink-0" strokeWidth={2} />
                ) : (
                  <BookmarkPlus className="h-3 w-3 shrink-0" strokeWidth={2} />
                )}
                <span>{savedNote ? '已存本课笔记' : '存入本课笔记'}</span>
              </button>

              <button
                type="button"
                disabled={promotingCard || promotedCard}
                onClick={async () => {
                  setPromotingCard(true);
                  try {
                    await onPromoteToCard();
                    setPromotedCard(true);
                  } finally {
                    setPromotingCard(false);
                  }
                }}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:opacity-70"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  border: `1px solid ${promotedCard ? 'var(--status-on-border)' : 'var(--border-default)'}`,
                  backgroundColor: promotedCard ? 'var(--status-on-soft)' : 'var(--bg-surface-elevated)',
                  color: promotedCard ? 'var(--status-on)' : 'var(--text-secondary)',
                }}
              >
                {promotedCard ? (
                  <Check className="h-3 w-3 shrink-0" strokeWidth={2} />
                ) : (
                  <BookMarked className="h-3 w-3 shrink-0" strokeWidth={2} />
                )}
                <span>{promotedCard ? '已存认知卡' : '转存认知卡'}</span>
              </button>
            </div>

            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                disabled={running}
                onClick={onOpenGenerate}
                title="调整区间或重新生成本课全篇总结"
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-1.5 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  color: 'var(--text-secondary)',
                }}
              >
                <RefreshCw className="h-3 w-3 shrink-0" strokeWidth={2} />
                <span>重算</span>
              </button>

              {confirmClear ? (
                <div className="inline-flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={clearing}
                    onClick={async () => {
                      setClearing(true);
                      try {
                        await onClearCache();
                        setConfirmClear(false);
                      } finally {
                        setClearing(false);
                      }
                    }}
                    className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 text-[11px] font-semibold"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      backgroundColor: 'var(--status-bad)',
                      color: 'var(--text-on-accent)',
                    }}
                  >
                    确认清空
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="shrink-0 cursor-pointer whitespace-nowrap px-1 py-0.5 text-[11px]"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  title="清空本课的全篇总结本地缓存"
                  className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-hover)]"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <Trash2 className="h-3 w-3" strokeWidth={2} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

// --------------------------------------------------------------------------------------
// 三、全篇总结配置确认 / 实时进度 / 放大阅读统一弹窗
// --------------------------------------------------------------------------------------

export interface FullSummaryModalProps {
  mode: 'closed' | 'generate' | 'reader';
  resource: ResourceOut | null;
  /** 视频最新实测总时长（秒） */
  videoDuration: number;
  /** 已绑定的配套 PDF 讲义（仅视频有效） */
  boundHandout: ResourceOut | null;
  /** 配套讲义当前页码 */
  handoutPage: number;
  /** 当前课程关联目标下已激活的 V1.6 专属 Skill 列表 */
  activeGoalSkills?: GoalSkillOut[];
  /** 已持久化的全篇总结缓存 */
  summaryCache: ResourceSummaryCacheOut | null;
  /** 运行中进度状态（非空时切换为实时进度视图） */
  progress: FullSummaryProgressState | null;
  /** 运行中或接口返回的中文错误信息 */
  errorMessage: string | null;
  onClose: () => void;
  onStartGenerate: (req: FullSummaryRunRequest) => void;
  onCancelGenerate: () => void;
  onSwitchToGenerate: () => void;
  onJumpTo: (anchorValue: number) => void;
  onSaveToNote: () => Promise<void>;
  onPromoteToCard: () => Promise<void>;
  onClearCache: () => Promise<void>;
}

export function FullSummaryModal({
  mode,
  resource,
  videoDuration,
  boundHandout,
  handoutPage,
  activeGoalSkills = [],
  summaryCache,
  progress,
  errorMessage,
  onClose,
  onStartGenerate,
  onCancelGenerate,
  onSwitchToGenerate,
  onJumpTo,
  onSaveToNote,
  onPromoteToCard,
  onClearCache,
}: FullSummaryModalProps) {
  const { llmHealth, openSettings, showToast } = useApp();

  // 视频双模式与参数表单状态
  const [videoMode, setVideoMode] = useState<VideoSummaryMode>('transcript');
  const [asrLanguage, setAsrLanguage] = useState<AsrLanguage>('auto');
  const [forceRetranscribe, setForceRetranscribe] = useState<boolean>(false);
  const [startTimeText, setStartTimeText] = useState<string>('00:00');
  const [endTimeText, setEndTimeText] = useState<string>('00:00');
  const [includeHandout, setIncludeHandout] = useState<boolean>(true);
  const [thinkingEffort, setThinkingEffort] = useState<ReasoningEffortLevel>('auto');

  // 离线听课引擎现场安装 / 状态探测 / 卸载
  const [asrStatus, setAsrStatus] = useState<AsrEngineStatusOut | null>(null);
  const [asrLoading, setAsrLoading] = useState<boolean>(false);
  const [asrBusy, setAsrBusy] = useState<boolean>(false);
  const [asrInlineError, setAsrInlineError] = useState<string | null>(null);
  const [showAsrLogs, setShowAsrLogs] = useState<boolean>(false);
  const [confirmUninstallModel, setConfirmUninstallModel] = useState<boolean>(false);
  const wasAsrInstallingRef = useRef<boolean>(false);

  // PDF 页码区间表单状态
  const [startPageInput, setStartPageInput] = useState<string>('1');
  const [endPageInput, setEndPageInput] = useState<string>('30');

  // 阅读模式内的局部保存反馈态
  const [readerSavingNote, setReaderSavingNote] = useState<boolean>(false);
  const [readerSavedNote, setReaderSavedNote] = useState<boolean>(false);
  const [readerPromoting, setReaderPromoting] = useState<boolean>(false);
  const [readerPromoted, setReaderPromoted] = useState<boolean>(false);

  const effectiveVideoDuration = useMemo(() => {
    const d = videoDuration > 0 ? videoDuration : resource?.total_value || 0;
    return d > 0 ? Math.round(d) : 600;
  }, [resource?.total_value, videoDuration]);

  const effectivePdfPages = useMemo(() => {
    const total = Math.round(resource?.total_value || 0);
    return total > 0 ? total : 30;
  }, [resource?.total_value]);

  const fetchAsrStatus = useCallback(
    async (silent = false) => {
      if (!silent) setAsrLoading(true);
      try {
        const next = await api.getAsrStatus();
        setAsrStatus(next);
        setAsrInlineError(null);
        if (wasAsrInstallingRef.current && !next.installing) {
          if (next.ready) {
            showToast('离线听课引擎已安装就绪，可以开始精准听课总结', 'success');
          } else if (next.stage === 'cancelled') {
            showToast('已取消离线听课引擎安装', 'info');
          } else if (next.stage === 'failed' && next.error) {
            showToast(next.error, 'error');
          }
        }
        wasAsrInstallingRef.current = next.installing;
      } catch (err) {
        if (!silent) {
          setAsrInlineError(getFriendlyErrorMessage(err, '检测离线听课引擎状态失败'));
        }
      } finally {
        if (!silent) setAsrLoading(false);
      }
    },
    [showToast],
  );

  // 每次打开弹窗或切换资料时初始化默认范围并探测 ASR 引擎状态
  useEffect(() => {
    if (mode === 'closed' || !resource) return;
    setReaderSavedNote(false);
    setReaderPromoted(false);
    setConfirmUninstallModel(false);
    setAsrInlineError(null);

    if (resource.resource_type === 'video') {
      setStartTimeText('00:00');
      setEndTimeText(formatSeconds(effectiveVideoDuration));
      setIncludeHandout(Boolean(boundHandout));
      setForceRetranscribe(false);
      if (mode === 'generate') {
        void fetchAsrStatus(false);
      }
    } else if (resource.resource_type === 'pdf') {
      setStartPageInput('1');
      setEndPageInput(String(Math.min(effectivePdfPages, 30)));
    }
  }, [mode, resource?.id, resource?.resource_type, effectiveVideoDuration, effectivePdfPages, boundHandout, fetchAsrStatus]);

  // 安装进行中每 1 秒轮询 `/api/asr/status`
  useEffect(() => {
    if (mode !== 'generate' || resource?.resource_type !== 'video' || !asrStatus?.installing) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchAsrStatus(true);
    }, ASR_POLL_MS);
    return () => window.clearInterval(timer);
  }, [asrStatus?.installing, fetchAsrStatus, mode, resource?.resource_type]);

  const handleInstallAsr = useCallback(async () => {
    if (asrBusy) return;
    setAsrBusy(true);
    setAsrInlineError(null);
    setConfirmUninstallModel(false);
    try {
      const next = await api.installAsr({ model_name: 'sensevoice-small' });
      wasAsrInstallingRef.current = next.installing;
      setAsrStatus(next);
      if (next.ready) {
        showToast('离线听课引擎已就绪', 'success');
      }
    } catch (err) {
      const msg = getFriendlyErrorMessage(err, '启动离线听课引擎安装失败，请稍后重试');
      setAsrInlineError(msg);
      showToast(msg, 'error');
    } finally {
      setAsrBusy(false);
    }
  }, [asrBusy, showToast]);

  const handleCancelAsrInstall = useCallback(async () => {
    if (asrBusy) return;
    setAsrBusy(true);
    try {
      const next = await api.cancelAsrInstall();
      wasAsrInstallingRef.current = next.installing;
      setAsrStatus(next);
      showToast('已请求取消安装，正在清理临时文件', 'info');
    } catch (err) {
      const msg = getFriendlyErrorMessage(err, '取消安装失败，请稍后重试');
      setAsrInlineError(msg);
      showToast(msg, 'error');
    } finally {
      setAsrBusy(false);
    }
  }, [asrBusy, showToast]);

  const handleDeleteAsrModel = useCallback(async () => {
    if (asrBusy) return;
    setAsrBusy(true);
    setAsrInlineError(null);
    try {
      const res = await api.deleteAsrModel();
      setConfirmUninstallModel(false);
      await fetchAsrStatus(true);
      showToast(`已卸载本地语音模型，释放 ${res.freed_mb.toFixed(1)} MB 磁盘空间`, 'success');
    } catch (err) {
      const msg = getFriendlyErrorMessage(err, '卸载本地语音模型失败，请稍后重试');
      setAsrInlineError(msg);
      showToast(msg, 'error');
    } finally {
      setAsrBusy(false);
    }
  }, [asrBusy, fetchAsrStatus, showToast]);

  // ESC 关闭（运行中不误关闭，须点明确取消按钮）
  useEffect(() => {
    if (mode === 'closed') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !progress) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, progress, onClose]);

  const parsedVideoRange = useMemo(() => {
    const s = parseTimecodeToSeconds(startTimeText);
    const e = parseTimecodeToSeconds(endTimeText);
    if (s === null || e === null) {
      return { valid: false, startSec: 0, endSec: effectiveVideoDuration, reason: '时间格式请按 MM:SS 或 HH:MM:SS 填写（如 00:00、30:00）' };
    }
    if (e <= s) {
      return { valid: false, startSec: s, endSec: e, reason: '结束时间必须晚于开始时间' };
    }
    const clampedEnd = Math.min(e, effectiveVideoDuration);
    const clampedStart = Math.max(0, Math.min(s, clampedEnd - 1));
    return { valid: true, startSec: clampedStart, endSec: Math.max(clampedStart + 1, clampedEnd), reason: '' };
  }, [endTimeText, effectiveVideoDuration, startTimeText]);

  const videoPlan = useMemo(
    () =>
      planFullVideoWindows(effectiveVideoDuration, {
        startSec: parsedVideoRange.startSec,
        endSec: parsedVideoRange.endSec,
      }),
    [effectiveVideoDuration, parsedVideoRange.endSec, parsedVideoRange.startSec],
  );

  const calibrationGridCount = videoPlan.spanSecs > DUAL_CALIBRATION_THRESHOLD_SECS ? 2 : 1;

  const parsedPdfRange = useMemo(() => {
    const rawStart = Number(startPageInput);
    const rawEnd = Number(endPageInput);
    if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd) || rawStart < 1 || rawEnd < 1) {
      return { valid: false, startPage: 1, endPage: 1, count: 0, reason: '页码请填写正整数' };
    }
    if (rawEnd < rawStart) {
      return { valid: false, startPage: rawStart, endPage: rawEnd, count: 0, reason: '结束页不能小于起始页' };
    }
    const clampedStart = Math.min(rawStart, effectivePdfPages);
    const clampedEnd = Math.min(rawEnd, effectivePdfPages);
    const span = clampedEnd - clampedStart + 1;
    if (span > 30) {
      return {
        valid: false,
        startPage: clampedStart,
        endPage: clampedEnd,
        count: span,
        reason: `单次最多总结 30 页（当前选中 ${span} 页），建议按章节分段总结`,
      };
    }
    return { valid: true, startPage: clampedStart, endPage: clampedEnd, count: span, reason: '' };
  }, [effectivePdfPages, endPageInput, startPageInput]);

  if (mode === 'closed' || !resource) return null;

  const isLlmOff = llmHealth?.status === 'off';
  const isPdf = resource.resource_type === 'pdf';
  const durationMinutes = Math.max(1, Math.round(videoPlan.spanSecs / 60));
  const needsAsrTranscribe = !resource.has_subtitle || forceRetranscribe;
  const transcriptReadyToRun = !needsAsrTranscribe || Boolean(asrStatus?.ready);
  const activeSkillNames = activeGoalSkills
    .filter((item) => item.enabled)
    .map((item) => item.skill.name)
    .filter(Boolean);
  const currentEffortLabel =
    SUMMARY_EFFORT_OPTIONS.find((item) => item.value === thinkingEffort)?.label ?? '智能';

  const submitDisabled =
    isLlmOff ||
    (isPdf
      ? !parsedPdfRange.valid
      : !parsedVideoRange.valid ||
        (videoMode === 'transcript' && (!transcriptReadyToRun || Boolean(asrStatus?.installing))));

  const submitLabel = isPdf
    ? '开始生成章节总结'
    : videoMode === 'transcript'
      ? asrStatus?.installing
        ? '离线引擎安装中…'
        : !transcriptReadyToRun
          ? '请先安装离线听课引擎'
          : resource.has_subtitle && !forceRetranscribe
            ? '复用字幕 · 生成精准复盘'
            : '开始离线听课与精准复盘'
      : '开始生成轻量全篇总结';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={mode === 'reader' ? '全篇课程总结阅读视图' : '全篇课程总结设置与预算确认'}
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
      style={{ backgroundColor: 'var(--bg-overlay)' }}
      onClick={() => {
        if (!progress) onClose();
      }}
    >
      <div
        className={`animate-modal-enter flex max-h-[90vh] w-full flex-col overflow-hidden ${
          mode === 'reader' ? 'max-w-3xl' : 'max-w-2xl'
        }`}
        style={{
          borderRadius: 'var(--radius-lg)',
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* ==================== 弹窗头部 ==================== */}
        <div
          className="flex items-center justify-between gap-3 px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className="flex h-8 w-8 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <BookOpenText className="h-4 w-4" strokeWidth={2} />
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[length:var(--font-size-base)] font-semibold">
                {mode === 'reader'
                  ? `全篇课程总结 · ${resource.title}`
                  : isPdf
                    ? 'PDF 章节 / 全篇总结（0 视觉 Token）'
                    : '一键全篇课程总结'}
              </h2>
              <p
                className="m-0 truncate text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                {mode === 'reader' && summaryCache
                  ? `${summaryCache.mode_label} · ${summaryCache.span_label} · 共 ${summaryCache.total_tokens} Token`
                  : resource.title}
              </p>
            </div>
          </div>

          {!progress && (
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭弹窗"
              className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--bg-hover)]"
              style={{ color: 'var(--text-secondary)' }}
            >
              <X className="h-4 w-4" strokeWidth={2} />
            </button>
          )}
        </div>

        {/* ==================== 模式 A：宽屏放大阅读 ==================== */}
        {mode === 'reader' && summaryCache ? (
          <>
            <div className="flex-1 overflow-y-auto px-6 py-5">
              <SummaryMarkdownBody
                markdown={summaryCache.summary_markdown}
                resourceType={resource.resource_type}
                relaxed
                onJumpTo={(anchorVal) => {
                  onJumpTo(anchorVal);
                  onClose();
                }}
              />
            </div>

            <div
              className="flex flex-wrap items-center justify-between gap-2 px-5 py-3"
              style={{
                borderTop: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--bg-surface-subtle)',
              }}
            >
              <div
                className="flex flex-wrap items-center gap-2 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="inline-flex items-center gap-1 font-mono">
                  <Cpu className="h-3 w-3" strokeWidth={2} />
                  <span>{summaryCache.total_tokens} Token</span>
                </span>
                {summaryCache.context_used && <span>· {summaryCache.context_used}</span>}
                {summaryCache.updated_at && <span className="font-mono">· {summaryCache.updated_at}</span>}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={readerSavingNote || readerSavedNote}
                  onClick={async () => {
                    setReaderSavingNote(true);
                    try {
                      await onSaveToNote();
                      setReaderSavedNote(true);
                    } finally {
                      setReaderSavingNote(false);
                    }
                  }}
                  className="cabin-tool-btn"
                >
                  {readerSavedNote ? (
                    <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-on)' }} />
                  ) : (
                    <BookmarkPlus className="h-3.5 w-3.5" />
                  )}
                  <span>{readerSavedNote ? '已存入本课笔记' : '存入本课笔记'}</span>
                </button>

                <button
                  type="button"
                  disabled={readerPromoting || readerPromoted}
                  onClick={async () => {
                    setReaderPromoting(true);
                    try {
                      await onPromoteToCard();
                      setReaderPromoted(true);
                    } finally {
                      setReaderPromoting(false);
                    }
                  }}
                  className="cabin-tool-btn"
                >
                  {readerPromoted ? (
                    <Check className="h-3.5 w-3.5" style={{ color: 'var(--status-on)' }} />
                  ) : (
                    <BookMarked className="h-3.5 w-3.5" />
                  )}
                  <span>{readerPromoted ? '已存认知卡' : '转存认知卡'}</span>
                </button>

                <button
                  type="button"
                  onClick={onSwitchToGenerate}
                  className="cabin-tool-btn"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>重新生成</span>
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    await onClearCache();
                    onClose();
                  }}
                  className="cabin-tool-btn"
                  style={{ color: 'var(--status-bad)' }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>清空缓存</span>
                </button>
              </div>
            </div>
          </>
        ) : progress ? (
          /* ==================== 模式 B1：运行中实时分窗进度 ==================== */
          <div className="flex flex-col gap-4 p-5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" style={{ color: 'var(--accent)' }} />
                <span className="text-[length:var(--font-size-sm)] font-semibold">
                  步骤 {progress.currentStep} / {progress.totalSteps}
                </span>
              </div>
              <span className="font-mono text-[length:var(--font-size-sm)] font-bold" style={{ color: 'var(--accent)' }}>
                {progress.percent}%
              </span>
            </div>

            <div
              className="h-2 w-full overflow-hidden"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--bg-surface-subtle)',
              }}
            >
              <div
                className="h-full transition-all duration-200"
                style={{
                  width: `${Math.max(4, Math.min(100, progress.percent))}%`,
                  backgroundColor: 'var(--accent)',
                }}
              />
            </div>

            <p className="m-0 text-[length:var(--font-size-xs)]" style={{ color: 'var(--text-secondary)' }}>
              {progress.stageText}
            </p>

            {/* 分段步骤清单 */}
            <div
              className="flex max-h-56 flex-col gap-1.5 overflow-y-auto p-3"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              {progress.steps.map((step, idx) => (
                <div
                  key={idx}
                  className="flex items-center justify-between gap-2 text-[length:var(--font-size-xs)]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {step.status === 'done' ? (
                      <CheckCircle2
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: 'var(--status-on)' }}
                        strokeWidth={2}
                      />
                    ) : step.status === 'running' ? (
                      <Loader2
                        className="h-3.5 w-3.5 shrink-0 animate-spin"
                        style={{ color: 'var(--accent)' }}
                        strokeWidth={2}
                      />
                    ) : (
                      <span
                        className="mx-0.5 h-2.5 w-2.5 shrink-0 rounded-full"
                        style={{ border: '1.5px solid var(--border-strong)' }}
                      />
                    )}
                    <span
                      className="truncate"
                      style={{
                        color:
                          step.status === 'pending'
                            ? 'var(--text-muted)'
                            : 'var(--text-primary)',
                        fontWeight: step.status === 'running' ? 600 : 400,
                      }}
                    >
                      {step.label}
                      {step.spanLabel ? `（${step.spanLabel}）` : ''}
                    </span>
                  </div>

                  {step.status === 'done' && typeof step.tokens === 'number' && (
                    <span className="shrink-0 font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                      {step.tokens} Token
                    </span>
                  )}
                </div>
              ))}
            </div>

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                完成后自动写入本地持久化缓存，下次重开直接秒显
              </span>
              <button
                type="button"
                onClick={onCancelGenerate}
                className="cabin-tool-btn"
                style={{ color: 'var(--status-bad)' }}
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} />
                <span>取消生成</span>
              </button>
            </div>
          </div>
        ) : (
          /* ==================== 模式 B2：预算透明展示与范围确认 ==================== */
          <div className="flex flex-col gap-4 overflow-y-auto p-5">
            {/* 离线未配置模型提醒 */}
            {isLlmOff && (
              <div
                className="flex items-center justify-between gap-3 px-3 py-2.5 text-[length:var(--font-size-xs)]"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--status-off-soft)',
                  border: '1px solid var(--status-off-border)',
                  color: 'var(--text-primary)',
                }}
              >
                <span className="inline-flex items-center gap-2">
                  <WifiOff className="h-4 w-4 shrink-0" style={{ color: 'var(--status-off)' }} />
                  <span>当前处于离线模式，请先配置并启用大模型后再生成全篇总结。</span>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    openSettings('llm');
                  }}
                  className="cabin-tool-btn cabin-tool-btn-primary shrink-0"
                >
                  <Settings className="h-3.5 w-3.5" />
                  <span>去配置</span>
                </button>
              </div>
            )}

            {isPdf ? (
              /* ---------- PDF 区间设置与 0 视觉 Token 预算 ---------- */
              <>
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[length:var(--font-size-xs)] font-semibold">
                      选择总结页码范围（文档共 {effectivePdfPages} 页 · 单次上限 30 页）
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setStartPageInput('1');
                        setEndPageInput(String(Math.min(effectivePdfPages, 30)));
                      }}
                      className="shrink-0 cursor-pointer whitespace-nowrap text-[11px] font-medium hover:underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      重置默认区间
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      <span>起始页码</span>
                      <input
                        type="number"
                        min={1}
                        max={effectivePdfPages}
                        value={startPageInput}
                        onChange={(e) => setStartPageInput(e.target.value)}
                        className="cabin-focus-ring px-3 py-2 font-mono text-[length:var(--font-size-sm)] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      <span>结束页码</span>
                      <input
                        type="number"
                        min={1}
                        max={effectivePdfPages}
                        value={endPageInput}
                        onChange={(e) => setEndPageInput(e.target.value)}
                        className="cabin-focus-ring px-3 py-2 font-mono text-[length:var(--font-size-sm)] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                  </div>

                  {!parsedPdfRange.valid && (
                    <p className="m-0 text-[11.5px]" style={{ color: 'var(--status-bad)' }}>
                      {parsedPdfRange.reason}
                    </p>
                  )}
                </div>

                {/* 0 视觉 Token 预算卡片 */}
                <div
                  className="flex flex-col gap-1.5 p-3.5"
                  style={{
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                      style={{ color: 'var(--accent)' }}
                    >
                      <Layers className="h-3.5 w-3.5" strokeWidth={2} />
                      <span>预算规划 · 0 视觉 Token（本地纯文本抽取）</span>
                    </span>
                    <span className="font-mono text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
                      1 步直出
                    </span>
                  </div>
                  <p className="m-0 text-[length:var(--font-size-xs)] leading-relaxed" style={{ color: 'var(--text-primary)' }}>
                    本次将本地抽取第 {parsedPdfRange.startPage} ~ {parsedPdfRange.endPage} 页正文（共{' '}
                    {Math.max(1, parsedPdfRange.count)} 页，硬控 ≤ 6000 字），由大模型一次提炼出带「第 N 页」可回跳锚点的结构化章节总结。
                  </p>
                </div>

                <p className="m-0 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  提示：如果选定页多为纯图片扫描版（无可提取文字），系统将 0 Token 自动拦截并提示在阅读器中逐页拍图或框选公式精读。
                </p>
              </>
            ) : (
              /* ---------- 视频双模式选择卡 + 离线引擎现场安装/配置 + 区间与预算 ---------- */
              <>
                {/* 顶部双模式选择卡 */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2" role="radiogroup" aria-label="全篇总结模式选择">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={videoMode === 'transcript'}
                    onClick={() => setVideoMode('transcript')}
                    className={`cabin-mode-card ${videoMode === 'transcript' ? 'cabin-mode-card-active' : ''}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
                        <AudioLines
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--accent)' }}
                          strokeWidth={2}
                        />
                        <span>精准听课总结</span>
                      </span>
                      <span
                        className="shrink-0 whitespace-nowrap px-1.5 py-0.5 text-[10px] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor:
                            videoMode === 'transcript' ? 'var(--accent)' : 'var(--accent-soft)',
                          color:
                            videoMode === 'transcript' ? 'var(--text-on-accent)' : 'var(--accent)',
                        }}
                      >
                        推荐 · 选装 230MB
                      </span>
                    </div>
                    <p
                      className="m-0 text-[11px] leading-relaxed"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      本机 0 元听清老师全部口播 + 1~2 张 2×2 高清板书校准公式，生成含 3 道自测题的学霸复盘讲义 · 全模型通用
                    </p>
                  </button>

                  <button
                    type="button"
                    role="radio"
                    aria-checked={videoMode === 'lightweight'}
                    onClick={() => setVideoMode('lightweight')}
                    className={`cabin-mode-card ${videoMode === 'lightweight' ? 'cabin-mode-card-active' : ''}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
                        <LayoutGrid
                          className="h-4 w-4 shrink-0"
                          style={{ color: 'var(--accent)' }}
                          strokeWidth={2}
                        />
                        <span>轻量快速总结</span>
                      </span>
                      <span
                        className="shrink-0 whitespace-nowrap px-1.5 py-0.5 text-[10px] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--bg-surface-subtle)',
                          border: '1px solid var(--border-subtle)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        免安装
                      </span>
                    </div>
                    <p
                      className="m-0 text-[11px] leading-relaxed"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      不装本地引擎 · 2×2 高清板书终态选帧（单格面积放大 4 倍，自动跳过空白白板）· 适合 PPT/板书快扫
                    </p>
                  </button>
                </div>

                {/* ===== 精准听课模式：字幕复用 / 现场安装 / 就绪语种与卸载 ===== */}
                {videoMode === 'transcript' && (
                  <div className="flex flex-col gap-2.5">
                    {/* 1. 已有字幕感知与可选重跑开关 */}
                    {resource.has_subtitle && (
                      <div
                        className="flex flex-col gap-2 px-3 py-2.5"
                        style={{
                          borderRadius: 'var(--radius-md)',
                          backgroundColor: 'var(--status-on-soft)',
                          border: '1px solid var(--status-on-border)',
                        }}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                            style={{ color: 'var(--status-on)' }}
                          >
                            <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={2} />
                            <span>已检测到本课字幕，直接 0 秒复用</span>
                          </span>
                          <span
                            className="text-[11px]"
                            style={{ color: 'var(--text-secondary)' }}
                          >
                            另附 {calibrationGridCount} 张 2×2 板书校准
                          </span>
                        </div>
                        <label className="inline-flex cursor-pointer items-center gap-2 text-[11.5px] select-none" style={{ color: 'var(--text-primary)' }}>
                          <input
                            type="checkbox"
                            checked={forceRetranscribe}
                            onChange={(e) => setForceRetranscribe(e.target.checked)}
                            className="h-3.5 w-3.5 cursor-pointer accent-[var(--accent)]"
                          />
                          <span>重新离线转写（覆盖旧字幕）</span>
                        </label>
                      </div>
                    )}

                    {/* 2. 需要本地引擎时：未就绪则展示轻巧现场安装卡，已就绪则展示语种与成本 */}
                    {needsAsrTranscribe && (
                      asrLoading && !asrStatus ? (
                        <div className="cabin-asr-card flex-row items-center gap-2 text-[length:var(--font-size-xs)]" style={{ color: 'var(--text-muted)' }}>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
                          <span>正在检测本地离线听课引擎状态…</span>
                        </div>
                      ) : !asrStatus?.ready ? (
                        <div className="cabin-asr-card">
                          <div className="flex flex-wrap items-start justify-between gap-2.5">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
                                <AudioLines className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                                <span>选装离线听课引擎（首次按需下载）</span>
                              </div>
                              <p className="m-0 text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                                阿里 SenseVoice-Small int8 + Silero VAD · 仅约 230MB · 国内镜像免翻墙 · 无需 ffmpeg · 随时可卸载
                              </p>
                            </div>

                            {!asrStatus?.installing ? (
                              <button
                                type="button"
                                disabled={asrBusy}
                                onClick={() => void handleInstallAsr()}
                                className="cabin-tool-btn cabin-tool-btn-primary shrink-0"
                              >
                                {asrBusy ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" strokeWidth={2} />
                                ) : (
                                  <Download className="h-3.5 w-3.5" strokeWidth={2} />
                                )}
                                <span>一键安装精准听课引擎</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={asrBusy}
                                onClick={() => void handleCancelAsrInstall()}
                                className="cabin-tool-btn shrink-0"
                                style={{ color: 'var(--status-bad)' }}
                              >
                                <X className="h-3.5 w-3.5" strokeWidth={2} />
                                <span>取消安装</span>
                              </button>
                            )}
                          </div>

                          {/* 安装中实时字节级进度与可折叠日志尾行 */}
                          {asrStatus?.installing && (
                            <div className="space-y-1.5 pt-1">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                                <span className="font-medium" style={{ color: 'var(--text-primary)' }}>
                                  {formatAsrStageText(asrStatus)}
                                </span>
                                <span className="font-mono font-semibold" style={{ color: 'var(--accent)' }}>
                                  {asrStatus.downloaded_mb.toFixed(1)} / {asrStatus.total_mb.toFixed(1)} MB · {asrStatus.progress_pct}%
                                </span>
                              </div>
                              <div
                                className="h-1.5 w-full overflow-hidden"
                                style={{
                                  borderRadius: 'var(--radius-pill)',
                                  backgroundColor: 'var(--bg-surface)',
                                }}
                              >
                                <div
                                  className="h-full transition-all duration-200"
                                  style={{
                                    width: `${Math.max(4, Math.min(100, asrStatus.progress_pct))}%`,
                                    backgroundColor: 'var(--accent)',
                                  }}
                                />
                              </div>
                              {asrStatus.log_tail.length > 0 && (
                                <div>
                                  <button
                                    type="button"
                                    onClick={() => setShowAsrLogs((prev) => !prev)}
                                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium hover:underline"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    {showAsrLogs ? (
                                      <ChevronUp className="h-3 w-3" strokeWidth={2} />
                                    ) : (
                                      <ChevronDown className="h-3 w-3" strokeWidth={2} />
                                    )}
                                    <span>{showAsrLogs ? '收起日志尾行' : '展开安装日志'}</span>
                                  </button>
                                  {showAsrLogs && (
                                    <pre
                                      className="mt-1 mb-0 max-h-24 overflow-y-auto p-2 font-mono text-[10.5px] leading-relaxed whitespace-pre-wrap"
                                      style={{
                                        borderRadius: 'var(--radius-xs)',
                                        backgroundColor: 'var(--bg-surface)',
                                        border: '1px solid var(--border-subtle)',
                                        color: 'var(--text-secondary)',
                                      }}
                                    >
                                      {asrStatus.log_tail.slice(-10).join('\n')}
                                    </pre>
                                  )}
                                </div>
                              )}
                            </div>
                          )}

                          {asrStatus?.stage === 'cancelled' && !asrStatus.installing && (
                            <p className="m-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                              上次安装已取消，点击上方按钮可重新开始。
                            </p>
                          )}

                          {(asrInlineError || (asrStatus?.stage === 'failed' && asrStatus.error)) && (
                            <div
                              className="flex items-start gap-1.5 px-2.5 py-1.5 text-[11px]"
                              style={{
                                borderRadius: 'var(--radius-xs)',
                                backgroundColor: 'var(--status-bad-soft)',
                                border: '1px solid var(--status-bad-border)',
                                color: 'var(--status-bad)',
                              }}
                            >
                              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={2} />
                              <span>{asrInlineError || asrStatus?.error}</span>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="cabin-asr-card cabin-asr-card-ready">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                              style={{ color: 'var(--status-on)' }}
                            >
                              <CheckCircle2 className="h-4 w-4 shrink-0" strokeWidth={2} />
                              <span>
                                离线听课引擎已就绪（SenseVoice-Small int8 ·{' '}
                                {asrStatus.model_size_mb > 0
                                  ? `${asrStatus.model_size_mb.toFixed(0)} MB`
                                  : '约 230 MB'}
                                ）
                              </span>
                            </span>

                            {/* 角落轻按钮支持一键卸载模型 */}
                            {confirmUninstallModel ? (
                              <div className="inline-flex shrink-0 items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={asrBusy}
                                  onClick={() => void handleDeleteAsrModel()}
                                  className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold"
                                  style={{
                                    borderRadius: 'var(--radius-xs)',
                                    backgroundColor: 'var(--status-bad)',
                                    color: 'var(--text-on-accent)',
                                  }}
                                >
                                  确认卸载
                                </button>
                                <button
                                  type="button"
                                  disabled={asrBusy}
                                  onClick={() => setConfirmUninstallModel(false)}
                                  className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 text-[11px]"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  取消
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={asrBusy}
                                onClick={() => setConfirmUninstallModel(true)}
                                className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-1.5 py-0.5 text-[11px] font-medium transition-colors hover:underline"
                                style={{ color: 'var(--text-secondary)' }}
                                title="卸载本地语音模型释放磁盘空间"
                              >
                                <Trash2 className="h-3 w-3 shrink-0" strokeWidth={2} />
                                <span>卸载模型</span>
                              </button>
                            )}
                          </div>

                          {/* 识别语种小胶囊 */}
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="shrink-0 whitespace-nowrap text-[11px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                              识别语种：
                            </span>
                            <div className="flex flex-wrap items-center gap-1">
                              {ASR_LANGUAGE_OPTIONS.map((lang) => {
                                const active = asrLanguage === lang.value;
                                return (
                                  <button
                                    key={lang.value}
                                    type="button"
                                    onClick={() => setAsrLanguage(lang.value)}
                                    className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors"
                                    style={{
                                      borderRadius: 'var(--radius-pill)',
                                      backgroundColor: active
                                        ? 'var(--accent)'
                                        : 'var(--bg-surface-elevated)',
                                      border: `1px solid ${active ? 'var(--accent)' : 'var(--border-subtle)'}`,
                                      color: active
                                        ? 'var(--text-on-accent)'
                                        : 'var(--text-secondary)',
                                    }}
                                  >
                                    {lang.label}
                                  </button>
                                );
                              })}
                            </div>
                          </div>

                          {/* 透明成本提示 */}
                          <p className="m-0 text-[11px] leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                            本机转写 0 元，自动挂入播放器字幕；再附 {calibrationGridCount} 张 2×2 高清板书校准（共{' '}
                            {calibrationGridCount * 4} 个终态帧），1 小时课通常仅 ¥0.03~0.08（纯文本模型自动剥离图片无感兼容）。
                          </p>

                          {asrInlineError && (
                            <p className="m-0 text-[11px]" style={{ color: 'var(--status-bad)' }}>
                              {asrInlineError}
                            </p>
                          )}
                        </div>
                      )
                    )}
                  </div>
                )}

                {/* 总结时间范围（精准/轻量两模式共用） */}
                <div className="flex flex-col gap-2">
                  <div className="flex items-center justify-between">
                    <span className="text-[length:var(--font-size-xs)] font-semibold">
                      总结时间范围（视频总长 {formatSeconds(effectiveVideoDuration)}）
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setStartTimeText('00:00');
                        setEndTimeText(formatSeconds(effectiveVideoDuration));
                      }}
                      className="shrink-0 cursor-pointer whitespace-nowrap text-[11px] font-medium hover:underline"
                      style={{ color: 'var(--accent)' }}
                    >
                      恢复全片
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <label className="flex flex-col gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      <span>开始时间（MM:SS）</span>
                      <input
                        type="text"
                        value={startTimeText}
                        onChange={(e) => setStartTimeText(e.target.value)}
                        placeholder="00:00"
                        className="cabin-focus-ring px-3 py-1.5 font-mono text-[length:var(--font-size-sm)] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                    <label className="flex flex-col gap-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                      <span>结束时间（MM:SS）</span>
                      <input
                        type="text"
                        value={endTimeText}
                        onChange={(e) => setEndTimeText(e.target.value)}
                        placeholder={formatSeconds(effectiveVideoDuration)}
                        className="cabin-focus-ring px-3 py-1.5 font-mono text-[length:var(--font-size-sm)] font-semibold"
                        style={{
                          borderRadius: 'var(--radius-sm)',
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border-default)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </label>
                  </div>

                  {!parsedVideoRange.valid && (
                    <p className="m-0 text-[11.5px]" style={{ color: 'var(--status-bad)' }}>
                      {parsedVideoRange.reason}
                    </p>
                  )}
                </div>

                {/* 轻量模式专属：2×2 高清板书终态分窗与透明视觉 Token 预算卡片 */}
                {videoMode === 'lightweight' && (
                  <>
                    <div
                      className="flex flex-col gap-2 p-3.5"
                      style={{
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold"
                          style={{ color: 'var(--accent)' }}
                        >
                          <Layers className="h-3.5 w-3.5" strokeWidth={2} />
                          <span>2×2 高清板书终态分窗预算</span>
                        </span>
                        <span
                          className="px-2 py-0.5 font-mono text-[10.5px] font-semibold"
                          style={{
                            borderRadius: 'var(--radius-pill)',
                            backgroundColor: 'var(--bg-surface-elevated)',
                            border: '1px solid var(--border-subtle)',
                            color: 'var(--accent)',
                          }}
                        >
                          1050×588 · 单格 525×294
                        </span>
                      </div>

                      <p
                        className="m-0 text-[length:var(--font-size-xs)] font-medium leading-relaxed"
                        style={{ color: 'var(--text-primary)' }}
                      >
                        {videoPlan.mode === 'video_single'
                          ? `选定 ${durationMinutes} 分钟 → 1 步直出（1 张 2×2 高清板书终态图，视觉约 ${videoPlan.estimatedVisionTokens} Token）`
                          : `选定 ${durationMinutes} 分钟 → 每 10 分钟 1 段共分 ${videoPlan.windows.length} 段（${videoPlan.windows.length} 张 2×2 高清板书终态图 × ${HIGH_RES_BOARD_GRID_SPEC.estimatedTokens} Token + 1 次纯文本汇总，视觉约 ${videoPlan.estimatedVisionTokens} Token）`}
                      </p>

                      <div className="flex flex-wrap gap-1.5">
                        {videoPlan.windows.map((win) => (
                          <span
                            key={win.windowIndex}
                            className="px-2 py-0.5 font-mono text-[10.5px]"
                            style={{
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: 'var(--bg-surface-elevated)',
                              border: '1px solid var(--border-subtle)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            第{win.windowIndex}段 {win.spanLabel}
                          </span>
                        ))}
                      </div>
                    </div>

                    {/* 字幕状态提示 */}
                    <div
                      className="flex items-start gap-2 px-3 py-2 text-[11.5px] leading-relaxed"
                      style={{
                        borderRadius: 'var(--radius-sm)',
                        backgroundColor: resource.has_subtitle
                          ? 'var(--status-on-soft)'
                          : 'var(--warm-wood-soft)',
                        border: `1px solid ${resource.has_subtitle ? 'var(--status-on-border)' : 'var(--border-subtle)'}`,
                        color: 'var(--text-primary)',
                      }}
                    >
                      <Captions
                        className="mt-0.5 h-3.5 w-3.5 shrink-0"
                        style={{
                          color: resource.has_subtitle ? 'var(--status-on)' : 'var(--warm-wood)',
                        }}
                        strokeWidth={2}
                      />
                      <span>
                        {resource.has_subtitle
                          ? '已挂载外挂字幕：每段将融合对应时间窗台词与 2×2 高清板书终态画面。'
                          : '当前无外挂字幕：将依据 2×2 高清板书终态与 PPT 画面提取要点；若本课口播密集，推荐切回左侧「精准听课总结」。'}
                      </span>
                    </div>
                  </>
                )}

                {/* 可选配套讲义联动开关（两模式共用） */}
                {boundHandout && (
                  <label
                    className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2"
                    style={{
                      borderRadius: 'var(--radius-sm)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: `1px solid ${includeHandout ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={includeHandout}
                        onChange={(e) => setIncludeHandout(e.target.checked)}
                        className="h-3.5 w-3.5 accent-[var(--accent)]"
                      />
                      <span className="truncate text-[length:var(--font-size-xs)] font-medium">
                        同时参考配套讲义《{boundHandout.title}》（第 {handoutPage} 页 · 0 额外视觉 Token）
                      </span>
                    </div>
                  </label>
                )}
              </>
            )}

            {/* 单次思考强度选择条（视频双模式 & PDF 共用，紧凑一行 5 档胶囊） */}
            <div
              className="flex flex-col gap-1.5 px-3 py-2.5"
              style={{
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--bg-surface-subtle)',
                border: '1px solid var(--border-subtle)',
              }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--font-size-xs)] font-semibold">
                  <Brain className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                  <span>本次思考强度</span>
                </span>
                <div
                  role="radiogroup"
                  aria-label="本次全篇总结思考强度"
                  className="cabin-effort-bar"
                >
                  {SUMMARY_EFFORT_OPTIONS.map((opt) => {
                    const active = thinkingEffort === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        title={opt.hint}
                        onClick={() => setThinkingEffort(opt.value)}
                        className={`cabin-effort-pill ${active ? 'cabin-effort-pill-active' : ''}`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {activeSkillNames.length > 0 && (
                <p
                  className="m-0 flex items-center gap-1.5 text-[11px] leading-snug"
                  style={{ color: 'var(--accent)' }}
                >
                  <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span className="truncate">
                    {thinkingEffort === 'auto'
                      ? `目标已启用专属 Skill（${activeSkillNames.join('、')}），智能模式将自动使用深度思考`
                      : `目标已启用专属 Skill（${activeSkillNames.join('、')}），当前已手动选择「${currentEffortLabel}」强度`}
                  </span>
                </p>
              )}
            </div>

            {/* 错误展示区 */}
            {errorMessage && (
              <div
                role="alert"
                className="flex items-start gap-2 px-3 py-2.5 text-[length:var(--font-size-xs)]"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--status-bad-soft)',
                  border: '1px solid var(--status-bad-border)',
                  color: 'var(--status-bad)',
                }}
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" strokeWidth={2} />
                <span className="leading-relaxed">{errorMessage}</span>
              </div>
            )}

            {/* 底部确认按钮 */}
            <div className="flex items-center justify-end gap-2 pt-1">
              <button type="button" onClick={onClose} className="cabin-tool-btn">
                取消
              </button>
              <button
                type="button"
                disabled={submitDisabled}
                onClick={() => {
                  if (isPdf) {
                    onStartGenerate({
                      kind: 'pdf',
                      startPage: parsedPdfRange.startPage,
                      endPage: parsedPdfRange.endPage,
                      thinkingEffort,
                    });
                  } else {
                    onStartGenerate({
                      kind: 'video',
                      videoMode,
                      language: asrLanguage,
                      forceRetranscribe,
                      startSec: parsedVideoRange.startSec,
                      endSec: parsedVideoRange.endSec,
                      includeHandout: Boolean(boundHandout && includeHandout),
                      thinkingEffort,
                    });
                  }
                }}
                className="cabin-tool-btn cabin-tool-btn-primary px-4"
              >
                <Sparkles className="h-3.5 w-3.5" strokeWidth={2} />
                <span>{submitLabel}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
