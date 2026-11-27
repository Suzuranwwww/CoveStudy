/**
 * 学习舱微型低 Token 视觉助教面板（CabinAiPanel）。
 *
 * 核心能力：
 * 1. 顶部透明呈现当前模式与单图附件预览（纯文本 / 单帧原画 / 局部高清框选 / 9 格编号分镜），
 *    分镜模式内联切换 `222 Token 省流` 与 `384 Token 清晰` 两档，并列出 `#1`~`#9` 可点击时间胶囊与「仅放大此格」；
 * 2. 快捷提问芯片一键发问；
 * 3. AI 回复自动把 `[第X格 MM:SS]` / `MM:SS` / `第 N 页` 渲染为可点击跳转胶囊，驱动左侧播放器/PDF 瞬时定位；
 * 4. 回复底部明码展示真实 `total_tokens`、`latency_ms`、透明 `context_used` 与「一键存入笔记」；
 * 5. 离线未配置模型或纯文本模型拒收图片时，给出通俗中文指引与一键去设置/切纯文本重试入口。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  BookmarkPlus,
  Brain,
  Check,
  Clock,
  Cpu,
  Eye,
  FileText,
  Grid3x3,
  Image as ImageIcon,
  Maximize2,
  Send,
  Settings,
  Sparkles,
  Trash2,
  WifiOff,
  X,
  ZoomIn,
} from 'lucide-react';
import { api, ApiError, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import type {
  AiCabinMode,
  AiChatMessageIn,
  AiStoryboardCellIn,
  ReasoningEffortLevel,
  ResourceNoteOut,
  ResourceOut,
  ResourceSummaryCacheOut,
} from '@/types/api';
import {
  formatAnchorLabel,
  parseReplyAnchors,
  type CabinVisualAttachment,
  type StoryboardPreset,
} from '@/components/cabin/cabinUtils';
import {
  STORYBOARD_PRESETS,
  type StoryboardProgressInfo,
} from '@/components/cabin/storyboardEngine';
import { FullSummaryPinnedCard } from '@/components/cabin/FullSummaryModal';

interface CabinMessageItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  mode: AiCabinMode;
  anchorValue: number;
  anchorLabel: string;
  attachmentCaption?: string;
  attachmentThumb?: string;
  cells?: AiStoryboardCellIn[];
  contextUsed?: string;
  totalTokens?: number;
  latencyMs?: number;
  savedToNote?: boolean;
}

export interface CabinAiPanelProps {
  resource: ResourceOut;
  liveAnchor: number;
  attachment: CabinVisualAttachment | null;
  /** 当前附带的图片是否来自右侧配套 PDF 讲义（是则仍使用主视频当前秒作为锚点） */
  attachmentFromHandout?: boolean;
  storyboardPreset: StoryboardPreset;
  storyboardProgress: StoryboardProgressInfo | null;
  zoomingCellIndex: number | null;
  /** 已持久化的本课全篇课程总结缓存 */
  summaryCache: ResourceSummaryCacheOut | null;
  summaryLoading?: boolean;
  summaryRunning?: boolean;
  /** 视频绑定的配套 PDF 讲义及其实时页码 */
  boundHandout: ResourceOut | null;
  handoutPage: number;
  includeHandoutInAsk: boolean;
  onToggleIncludeHandout: (checked: boolean) => void;
  onOpenFullSummary: () => void;
  onOpenSummaryReader: () => void;
  onSaveSummaryToNote: () => Promise<void>;
  onPromoteSummaryToCard: () => Promise<void>;
  onClearSummaryCache: () => Promise<void>;
  onClearAttachment: () => void;
  onSwitchStoryboardPreset: (preset: StoryboardPreset) => void;
  onZoomStoryboardCell: (cell: AiStoryboardCellIn) => void;
  onJumpTo: (anchorValue: number) => void;
  onNoteAppended: (created: ResourceNoteOut) => void;
  onToast: (message: string, variant?: 'info' | 'success' | 'warning' | 'error') => void;
}

const MODE_BADGE_LABELS: Record<AiCabinMode, string> = {
  text: '纯文本模式',
  frame: '单帧原画',
  crop: '局部高清框选',
  storyboard: '9 格编号分镜',
};

const CABIN_EFFORT_OPTIONS: ReadonlyArray<{
  value: ReasoningEffortLevel;
  label: string;
  hint: string;
}> = [
  { value: 'auto', label: '智能', hint: '智能省流：按当前模型默认配置与任务自动选档' },
  { value: 'none', label: '关闭', hint: '关闭思考链：响应最快、最省 Token' },
  { value: 'low', label: '轻度', hint: '轻度思考：速度与条理均衡' },
  { value: 'high', label: '深度', hint: '深度思考：适合复杂公式与概念拆解' },
  { value: 'max', label: '极致', hint: '极致思考：最高推理深度（耗时较长）' },
];

export function CabinAiPanel({
  resource,
  liveAnchor,
  attachment,
  attachmentFromHandout = false,
  storyboardPreset,
  storyboardProgress,
  zoomingCellIndex,
  summaryCache,
  summaryLoading = false,
  summaryRunning = false,
  boundHandout,
  handoutPage,
  includeHandoutInAsk,
  onToggleIncludeHandout,
  onOpenFullSummary,
  onOpenSummaryReader,
  onSaveSummaryToNote,
  onPromoteSummaryToCard,
  onClearSummaryCache,
  onClearAttachment,
  onSwitchStoryboardPreset,
  onZoomStoryboardCell,
  onJumpTo,
  onNoteAppended,
  onToast,
}: CabinAiPanelProps) {
  const { llmHealth, openSettings, refreshLlmHealth } = useApp();
  const listEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const [messages, setMessages] = useState<CabinMessageItem[]>([]);
  const [question, setQuestion] = useState<string>('');
  const [thinkingEffort, setThinkingEffort] = useState<ReasoningEffortLevel>('auto');
  const [sending, setSending] = useState<boolean>(false);
  const [errorBanner, setErrorBanner] = useState<{
    message: string;
    isVisionError: boolean;
    lastQuestion: string;
  } | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{
    url: string;
    caption: string;
  } | null>(null);
  const [savingNoteMsgId, setSavingNoteMsgId] = useState<string | null>(null);

  // 切换学习资料时清空上份资料的临时会话，防止跨资料串味
  useEffect(() => {
    setMessages([]);
    setQuestion('');
    setErrorBanner(null);
    setLightboxImage(null);
  }, [resource.id]);

  // 有新回复时自动滚动至底部
  useEffect(() => {
    listEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, sending]);

  const isLlmOff = llmHealth?.status === 'off';
  const currentMode: AiCabinMode = attachment ? attachment.mode : 'text';

  /** 根据当前模式与资料类型动态给出最顺手的 3 个一键快捷提问按钮。 */
  const quickPrompts = useMemo(() => {
    if (attachment?.mode === 'storyboard') {
      return [
        '按时间顺序提炼本段课程核心重点',
        '梳理这 9 格中的板书与逻辑转折',
        '基于本段内容给我出 2 道检验题',
      ];
    }
    if (attachment?.mode === 'crop') {
      return [
        '详细解释我框选的这段公式/图表',
        '帮我拆解框选区域的关键步骤与易错点',
        '用大白话讲透这个局部细节',
      ];
    }
    if (attachment?.mode === 'frame') {
      return [
        '解释当前画面里的核心概念与公式',
        '总结这一页/这一帧最值得记的要点',
        '给我出 2 道检验题确认是否真懂',
      ];
    }
    return resource.resource_type === 'pdf'
      ? ['提炼当前页核心重点', '用大白话解释本页难点', '基于本页出 2 道自测题']
      : ['提炼当前片段核心重点', '用通俗类比讲透这段内容', '给我出 2 道检验题'];
  }, [attachment?.mode, resource.resource_type]);

  /** 发起多模态低 Token 学习舱问答请求。 */
  const sendQuestion = useCallback(
    async (rawText: string, forceTextOnly = false) => {
      const trimmed = rawText.trim();
      if (!trimmed || sending) return;

      if (isLlmOff) {
        onToast('当前处于离线模式，请先前往「偏好设置 → 大模型连接」配置模型', 'warning');
        return;
      }

      const activeAttachment = forceTextOnly ? null : attachment;
      const mode: AiCabinMode = activeAttachment ? activeAttachment.mode : 'text';
      // 拍/框选配套 PDF 讲义图时，仍以主视频当前播放秒作为锚点，同时透传讲义 ID 与页码实现双融合
      const anchorVal =
        activeAttachment && !attachmentFromHandout ? activeAttachment.anchorValue : liveAnchor;
      const anchorLbl = formatAnchorLabel(resource.resource_type, anchorVal);
      const shouldSendHandout =
        resource.resource_type === 'video' &&
        Boolean(boundHandout) &&
        (includeHandoutInAsk || Boolean(activeAttachment && attachmentFromHandout));

      // 构造最近 4 条纯文本历史（后端也会二次硬裁剪 ≤ 4 条、单条 ≤ 500 字）
      const historyPayload: AiChatMessageIn[] = messages.slice(-4).map((m) => ({
        role: m.role,
        content: m.content.slice(0, 500),
      }));

      const userMsg: CabinMessageItem = {
        id: `u-${Date.now()}`,
        role: 'user',
        content: trimmed,
        mode,
        anchorValue: anchorVal,
        anchorLabel: anchorLbl,
        attachmentCaption: activeAttachment?.caption,
        attachmentThumb: activeAttachment?.dataUrl,
        cells: activeAttachment?.cells,
      };

      setMessages((prev) => [...prev, userMsg]);
      setQuestion('');
      setErrorBanner(null);
      setSending(true);

      try {
        const res = await api.aiCabinAsk({
          resource_id: resource.id,
          question: trimmed,
          mode,
          anchor_value: anchorVal,
          image_data_url: activeAttachment ? activeAttachment.dataUrl : null,
          cell_manifest:
            activeAttachment?.mode === 'storyboard' ? (activeAttachment.cells ?? []) : [],
          history: historyPayload,
          thinking_effort: thinkingEffort,
          ...(shouldSendHandout && boundHandout
            ? {
                handout_resource_id: boundHandout.id,
                handout_page: handoutPage,
              }
            : {}),
        });

        const assistantMsg: CabinMessageItem = {
          id: `a-${Date.now()}`,
          role: 'assistant',
          content: res.reply,
          mode: res.mode,
          anchorValue: anchorVal,
          anchorLabel: anchorLbl,
          cells: activeAttachment?.cells,
          contextUsed: res.context_used,
          totalTokens: res.total_tokens,
          latencyMs: res.latency_ms,
        };
        setMessages((prev) => [...prev, assistantMsg]);
      } catch (error) {
        const detail = getFriendlyErrorMessage(error, '助教暂时未能响应，请稍后重试');
        const isVisionError =
          error instanceof ApiError &&
          error.status === 400 &&
          (detail.includes('暂不支持看图') ||
            detail.includes('不支持图片') ||
            detail.includes('附带画面') ||
            detail.includes('纯文本'));
        setErrorBanner({
          message: detail,
          isVisionError,
          lastQuestion: trimmed,
        });
      } finally {
        setSending(false);
        void refreshLlmHealth();
      }
    },
    [
      attachment,
      attachmentFromHandout,
      boundHandout,
      handoutPage,
      includeHandoutInAsk,
      isLlmOff,
      liveAnchor,
      messages,
      onToast,
      refreshLlmHealth,
      resource.id,
      resource.resource_type,
      sending,
      thinkingEffort,
    ],
  );

  /** 一键把 AI 助教回复存入当前资料的时间戳/页码笔记。 */
  const handleSaveReplyToNote = useCallback(
    async (msg: CabinMessageItem) => {
      if (savingNoteMsgId) return;
      setSavingNoteMsgId(msg.id);
      try {
        const created = await api.createResourceNote(resource.id, {
          content: msg.content.slice(0, 2900),
          anchor_type: resource.resource_type === 'pdf' ? 'page' : 'time',
          anchor_value: msg.anchorValue,
          anchor_label: msg.anchorLabel,
          quote_text: msg.contextUsed ? `AI 视觉助教提炼（${msg.contextUsed}）` : 'AI 视觉助教提炼',
        });
        setMessages((prev) =>
          prev.map((item) => (item.id === msg.id ? { ...item, savedToNote: true } : item)),
        );
        onNoteAppended(created);
        onToast(`已存入 ${created.anchor_label} 处笔记`, 'success');
      } catch (error) {
        onToast(getFriendlyErrorMessage(error, '存入笔记失败'), 'error');
      } finally {
        setSavingNoteMsgId(null);
      }
    },
    [onNoteAppended, onToast, resource.id, resource.resource_type, savingNoteMsgId],
  );

  /** 渲染 AI 回复文本，把 `[第X格 MM:SS]`、`MM:SS`、`第 N 页` 自动变成可点击跳转胶囊。 */
  const renderRichReply = useCallback(
    (content: string, cells?: AiStoryboardCellIn[]) => {
      const lines = content.split('\n');
      return (
        <div data-selectable="true" className="flex flex-col gap-1.5 text-[length:var(--font-size-sm)] leading-relaxed">
          {lines.map((line, lineIdx) => {
            if (!line.trim()) {
              return <div key={lineIdx} className="h-1" />;
            }
            const segments = parseReplyAnchors(line, resource.resource_type, cells);
            return (
              <p key={lineIdx} className="m-0 break-words">
                {segments.map((seg, segIdx) => {
                  if (seg.type === 'text') {
                    return <span key={segIdx}>{seg.text}</span>;
                  }
                  return (
                    <button
                      key={segIdx}
                      type="button"
                      onClick={() => onJumpTo(seg.anchorValue)}
                      title={`点击立即跳转到 ${seg.label}`}
                      className="cabin-anchor-pill mx-0.5"
                    >
                      {seg.anchorKind === 'page' ? (
                        <FileText className="h-3 w-3 shrink-0" strokeWidth={2} />
                      ) : (
                        <Clock className="h-3 w-3 shrink-0" strokeWidth={2} />
                      )}
                      <span>{seg.label}</span>
                    </button>
                  );
                })}
              </p>
            );
          })}
        </div>
      );
    },
    [onJumpTo, resource.resource_type],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* ==================== 离线模式温和提示（绝不影响离线看课记笔记） ==================== */}
      {isLlmOff && (
        <div
          className="m-3 mb-0 flex items-center justify-between gap-2 px-3 py-2.5 text-[length:var(--font-size-xs)]"
          style={{
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--status-off-soft)',
            border: '1px solid var(--status-off-border)',
            color: 'var(--text-primary)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <WifiOff
              className="h-4 w-4 shrink-0"
              style={{ color: 'var(--status-off)' }}
              strokeWidth={2}
            />
            <span className="leading-snug">
              当前离线 · 看视频/PDF 与记笔记 100% 可用；配置大模型后开启低 Token 视觉助教
            </span>
          </div>
          <button
            type="button"
            onClick={() => openSettings('llm')}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 px-2.5 py-1 text-[11px] font-semibold"
            style={{
              borderRadius: 'var(--radius-xs)',
              backgroundColor: 'var(--accent)',
              color: 'var(--text-on-accent)',
            }}
          >
            <Settings className="h-3 w-3" strokeWidth={2} />
            <span>去配置</span>
          </button>
        </div>
      )}

      {/* ==================== 顶置可折叠「全篇课程总结」持久化卡片 ==================== */}
      <FullSummaryPinnedCard
        resource={resource}
        summary={summaryCache}
        loading={summaryLoading}
        running={summaryRunning}
        onJumpTo={onJumpTo}
        onOpenGenerate={onOpenFullSummary}
        onOpenReader={onOpenSummaryReader}
        onSaveToNote={onSaveSummaryToNote}
        onPromoteToCard={onPromoteSummaryToCard}
        onClearCache={onClearSummaryCache}
      />

      {/* ==================== 顶部视觉模式与单图附件预览卡 ==================== */}
      <div
        className="mt-2 flex flex-col gap-2 p-3"
        style={{
          borderTop: '1px solid var(--border-subtle)',
          borderBottom: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--bg-surface-subtle)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-semibold"
              style={{
                borderRadius: 'var(--radius-pill)',
                backgroundColor: attachment ? 'var(--accent-soft)' : 'var(--bg-surface-elevated)',
                border: `1px solid ${attachment ? 'var(--accent-border)' : 'var(--border-subtle)'}`,
                color: attachment ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              {attachment?.mode === 'storyboard' ? (
                <Grid3x3 className="h-3 w-3" strokeWidth={2} />
              ) : attachment ? (
                <ImageIcon className="h-3 w-3" strokeWidth={2} />
              ) : (
                <Sparkles className="h-3 w-3" strokeWidth={2} />
              )}
              <span>{MODE_BADGE_LABELS[currentMode]}</span>
            </span>

            {attachment && (
              <span className="font-mono text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {attachment.width}×{attachment.height}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {attachment && (
              <button
                type="button"
                onClick={onClearAttachment}
                className="inline-flex cursor-pointer items-center gap-1 px-2 py-0.5 text-[11px] font-medium hover:bg-[var(--bg-hover)]"
                style={{
                  borderRadius: 'var(--radius-xs)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
                title="移除附带图片，切回 0 视觉 Token 的纯文本模式"
              >
                <X className="h-3 w-3" strokeWidth={2} />
                <span>纯文本</span>
              </button>
            )}

            {messages.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMessages([]);
                  setErrorBanner(null);
                }}
                title="清空本次助教对话记录"
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded hover:bg-[var(--bg-hover)]"
                style={{ color: 'var(--text-muted)' }}
              >
                <Trash2 className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            )}
          </div>
        </div>

        {/* 附带图片预览卡（单帧 / 框选 / 9 格分镜） */}
        {attachment ? (
          <div
            className="flex flex-col gap-2 p-2"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-default)',
            }}
          >
            <div className="group relative overflow-hidden" style={{ borderRadius: 'var(--radius-sm)' }}>
              <img
                src={attachment.dataUrl}
                alt={attachment.caption}
                className="max-h-40 w-full cursor-zoom-in object-contain"
                style={{ backgroundColor: 'var(--bg-surface-subtle)' }}
                onClick={() =>
                  setLightboxImage({ url: attachment.dataUrl, caption: attachment.caption })
                }
              />
              <button
                type="button"
                onClick={() =>
                  setLightboxImage({ url: attachment.dataUrl, caption: attachment.caption })
                }
                className="absolute right-2 top-2 inline-flex cursor-pointer items-center gap-1 px-2 py-0.5 text-[11px] font-medium opacity-85 transition-opacity hover:opacity-100"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--bg-surface-elevated)',
                  border: '1px solid var(--border-default)',
                  color: 'var(--text-primary)',
                  boxShadow: 'var(--shadow-xs)',
                }}
              >
                <Maximize2 className="h-3 w-3" strokeWidth={2} />
                <span>看大图</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
              <span className="truncate font-medium" style={{ color: 'var(--text-secondary)' }}>
                {attachment.caption}
              </span>

              {/* 分镜模式专属：两档 Token 清晰度一键切换 */}
              {attachment.mode === 'storyboard' && (
                <div
                  className="inline-flex items-center gap-0.5 p-0.5"
                  style={{
                    borderRadius: 'var(--radius-xs)',
                    backgroundColor: 'var(--bg-surface-subtle)',
                    border: '1px solid var(--border-subtle)',
                  }}
                >
                  {(['economy', 'clear'] as const).map((presetKey) => {
                    const spec = STORYBOARD_PRESETS[presetKey];
                    const active = (attachment.preset ?? storyboardPreset) === presetKey;
                    return (
                      <button
                        key={presetKey}
                        type="button"
                        disabled={Boolean(storyboardProgress)}
                        onClick={() => onSwitchStoryboardPreset(presetKey)}
                        className="shrink-0 cursor-pointer whitespace-nowrap px-1.5 py-0.5 text-[10.5px] font-semibold transition-colors disabled:opacity-50"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: active ? 'var(--accent)' : 'transparent',
                          color: active ? 'var(--text-on-accent)' : 'var(--text-secondary)',
                        }}
                      >
                        {spec.shortLabel}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 分镜模式专属：#1 ~ #9 编号时间胶囊 + 仅放大此格按钮 */}
            {attachment.mode === 'storyboard' && attachment.cells && attachment.cells.length > 0 && (
              <div className="flex flex-col gap-1.5 pt-1" style={{ borderTop: '1px solid var(--border-subtle)' }}>
                <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  点击编号即刻跳回对应秒核对；点放大镜单独提取该格清晰原画：
                </span>
                <div className="grid grid-cols-3 gap-1">
                  {attachment.cells.map((cell) => {
                    const zooming = zoomingCellIndex === cell.index;
                    return (
                      <div
                        key={cell.index}
                        className="flex items-center justify-between overflow-hidden"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          backgroundColor: 'var(--bg-surface-subtle)',
                          border: '1px solid var(--border-subtle)',
                        }}
                      >
                        <button
                          type="button"
                          onClick={() => onJumpTo(cell.timestamp)}
                          title={`跳至第 ${cell.index} 格（${cell.label}）`}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 px-1.5 py-1 font-mono text-[11px] font-semibold transition-colors hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          <span style={{ color: 'var(--accent)' }}>#{cell.index}</span>
                          <span className="truncate">{cell.label}</span>
                        </button>
                        <button
                          type="button"
                          disabled={zoomingCellIndex !== null}
                          onClick={() => onZoomStoryboardCell(cell)}
                          title={`仅放大第 ${cell.index} 格为单帧原画`}
                          className="inline-flex h-full cursor-pointer items-center justify-center px-1.5 transition-colors hover:bg-[var(--accent-soft)] disabled:opacity-40"
                          style={{
                            borderLeft: '1px solid var(--border-subtle)',
                            color: zooming ? 'var(--accent)' : 'var(--text-muted)',
                          }}
                        >
                          <ZoomIn className="h-3 w-3" strokeWidth={2} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        ) : (
          <p className="m-0 text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
            当前使用 0 视觉 Token 的纯文本上下文（自动附带外挂字幕 / PDF 当前页正文与目标专属 Skill）；需要看公式或板书时，点左侧「拍当前帧」「框选放大」或「本段智能分镜」。
          </p>
        )}
      </div>

      {/* ==================== 对话流区域 ==================== */}
      <div className="flex-1 overflow-y-auto p-3">
        {messages.length === 0 ? (
          <div className="flex flex-col gap-3 py-4">
            <div className="text-center">
              <p className="text-[length:var(--font-size-sm)] font-semibold">
                随时围绕当前画面或片段发问
              </p>
              <p
                className="mt-1 text-[length:var(--font-size-xs)]"
                style={{ color: 'var(--text-muted)' }}
              >
                点击下方快捷问题，或在底部直接输入你的疑问
              </p>
            </div>
            <div className="flex flex-col gap-1.5">
              {quickPrompts.map((promptText) => (
                <button
                  key={promptText}
                  type="button"
                  disabled={sending}
                  onClick={() => void sendQuestion(promptText)}
                  className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-[length:var(--font-size-xs)] font-medium transition-all hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] disabled:opacity-50"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--bg-surface-elevated)',
                    border: '1px solid var(--border-subtle)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <span>{promptText}</span>
                  <Send className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} />
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {messages.map((msg) => (
              <div
                key={msg.id}
                className={`cabin-reveal flex flex-col gap-1.5 ${
                  msg.role === 'user' ? 'items-end' : 'items-start'
                }`}
              >
                {msg.role === 'user' ? (
                  <div
                    className="max-w-[92%] px-3 py-2 text-[length:var(--font-size-sm)]"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--accent)',
                      color: 'var(--text-on-accent)',
                    }}
                  >
                    {msg.attachmentThumb && (
                      <div className="mb-1.5 flex items-center gap-1.5 text-[11px] opacity-90">
                        <Eye className="h-3 w-3 shrink-0" strokeWidth={2} />
                        <span className="truncate">{msg.attachmentCaption || MODE_BADGE_LABELS[msg.mode]}</span>
                      </div>
                    )}
                    <p className="m-0 whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                  </div>
                ) : (
                  <div
                    className="w-full p-3"
                    style={{
                      borderRadius: 'var(--radius-md)',
                      backgroundColor: 'var(--bg-surface-elevated)',
                      border: '1px solid var(--border-subtle)',
                      boxShadow: 'var(--shadow-xs)',
                    }}
                  >
                    {renderRichReply(msg.content, msg.cells)}

                    {/* 透明 Token / 耗时 / 上下文 与 一键存笔记底栏 */}
                    <div
                      className="mt-2.5 flex flex-wrap items-center justify-between gap-2 pt-2 text-[11px]"
                      style={{
                        borderTop: '1px solid var(--border-subtle)',
                        color: 'var(--text-muted)',
                      }}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="inline-flex items-center gap-1 font-mono">
                          <Cpu className="h-3 w-3" strokeWidth={2} />
                          <span>{msg.totalTokens ?? 0} Token</span>
                        </span>
                        <span className="font-mono">
                          {msg.latencyMs !== undefined && msg.latencyMs >= 1000
                            ? `${(msg.latencyMs / 1000).toFixed(1)}s`
                            : `${msg.latencyMs ?? 0}ms`}
                        </span>
                        {msg.contextUsed && (
                          <span className="truncate" title={msg.contextUsed}>
                            · {msg.contextUsed}
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        disabled={msg.savedToNote || savingNoteMsgId === msg.id}
                        onClick={() => void handleSaveReplyToNote(msg)}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap px-2 py-0.5 text-[11px] font-semibold transition-colors hover:bg-[var(--bg-hover)] disabled:cursor-default disabled:opacity-75"
                        style={{
                          borderRadius: 'var(--radius-xs)',
                          border: `1px solid ${msg.savedToNote ? 'var(--status-on-border)' : 'var(--accent-border)'}`,
                          color: msg.savedToNote ? 'var(--status-on)' : 'var(--accent)',
                          backgroundColor: msg.savedToNote ? 'var(--status-on-soft)' : 'transparent',
                        }}
                      >
                        <BookmarkPlus className="h-3 w-3" strokeWidth={2} />
                        <span>{msg.savedToNote ? '已存入笔记' : '一键存入笔记'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            ))}

            {sending && (
              <div
                className="inline-flex items-center gap-2 px-3 py-2 text-[length:var(--font-size-xs)]"
                style={{
                  borderRadius: 'var(--radius-md)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Sparkles className="h-3.5 w-3.5 animate-pulse" style={{ color: 'var(--accent)' }} />
                <span>视觉助教正在结合上下文分析中…</span>
              </div>
            )}

            <div ref={listEndRef} />
          </div>
        )}

        {/* 错误降级卡片（含纯文本模型不支持看图时的温柔双按钮引导） */}
        {errorBanner && (
          <div
            role="alert"
            className="mt-3 flex flex-col gap-2 p-3 text-[length:var(--font-size-xs)]"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--status-bad-soft)',
              border: '1px solid var(--status-bad-border)',
              color: 'var(--text-primary)',
            }}
          >
            <div className="flex items-start gap-2">
              <AlertCircle
                className="mt-0.5 h-4 w-4 shrink-0"
                style={{ color: 'var(--status-bad)' }}
                strokeWidth={2}
              />
              <p className="m-0 leading-relaxed">{errorBanner.message}</p>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {errorBanner.isVisionError && (
                <>
                  <button
                    type="button"
                    onClick={() => openSettings('llm')}
                    className="cabin-tool-btn"
                  >
                    <Settings className="h-3.5 w-3.5" strokeWidth={2} />
                    <span>切换视觉模型</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const retryQ = errorBanner.lastQuestion;
                      onClearAttachment();
                      setErrorBanner(null);
                      void sendQuestion(retryQ, true);
                    }}
                    className="cabin-tool-btn cabin-tool-btn-primary"
                  >
                    <span>关闭画面 · 纯文本重试</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                className="shrink-0 cursor-pointer whitespace-nowrap px-2 py-1 text-[11px]"
                style={{ color: 'var(--text-secondary)' }}
              >
                知道了
              </button>
            </div>
          </div>
        )}
      </div>

      {/* ==================== 底部讲义联动芯片 + 快捷芯片 + 提问输入框 ==================== */}
      <div
        className="flex flex-col gap-2 p-3"
        style={{
          borderTop: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--bg-surface)',
        }}
      >
        {/* 视频已绑配套 PDF 讲义时的 0 额外视觉 Token 双融合开关 */}
        {resource.resource_type === 'video' && boundHandout && (
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              role="checkbox"
              aria-checked={includeHandoutInAsk}
              onClick={() => onToggleIncludeHandout(!includeHandoutInAsk)}
              className={`cabin-handout-chip ${includeHandoutInAsk ? 'cabin-handout-chip-active' : ''}`}
              title={`勾选后提问时自动抽取《${boundHandout.title}》第 ${handoutPage} 页正文（0 额外视觉 Token）`}
            >
              <span
                className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded"
                style={{
                  backgroundColor: includeHandoutInAsk ? 'var(--accent)' : 'transparent',
                  border: `1.5px solid ${includeHandoutInAsk ? 'var(--accent)' : 'var(--border-strong)'}`,
                  color: 'var(--text-on-accent)',
                }}
              >
                {includeHandoutInAsk && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
              </span>
              <BookOpen className="h-3 w-3 shrink-0" strokeWidth={2} />
              <span className="truncate">结合配套讲义（第 {handoutPage} 页）</span>
            </button>
          </div>
        )}

        {messages.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {quickPrompts.slice(0, 2).map((chip) => (
              <button
                key={chip}
                type="button"
                disabled={sending}
                onClick={() => void sendQuestion(chip)}
                className="cursor-pointer px-2 py-0.5 text-[11px] transition-colors hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-50"
                style={{
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        <div className="flex items-end gap-2">
          <textarea
            ref={inputRef}
            rows={2}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void sendQuestion(question);
              }
            }}
            placeholder={
              attachment
                ? `围绕当前「${MODE_BADGE_LABELS[attachment.mode]}」提问…（Enter 发送）`
                : '结合当前字幕/PDF 提问…（Enter 发送，Shift+Enter 换行）'
            }
            className="cabin-focus-ring min-h-[54px] flex-1 resize-none px-3 py-2 text-[length:var(--font-size-sm)] leading-relaxed"
            style={{
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-default)',
              color: 'var(--text-primary)',
            }}
          />

          <button
            type="button"
            disabled={sending || !question.trim()}
            onClick={() => void sendQuestion(question)}
            className="cabin-tool-btn cabin-tool-btn-primary h-[42px] px-3.5"
            title="发送提问"
          >
            <Send className="h-4 w-4" strokeWidth={2} />
          </button>
        </div>

        {/* 底部克制单次思考强度选择器 */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <Brain className="h-3 w-3 shrink-0" style={{ color: 'var(--accent)' }} strokeWidth={2} />
            <span>思考强度</span>
          </div>
          <div
            role="radiogroup"
            aria-label="本次提问思考强度"
            className="cabin-effort-bar"
          >
            {CABIN_EFFORT_OPTIONS.map((opt) => {
              const active = thinkingEffort === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={sending}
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
      </div>

      {/* ==================== 图片大图预览 Lightbox ==================== */}
      {lightboxImage && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="预览附带图片"
          className="fixed inset-0 z-50 flex items-center justify-center p-6"
          style={{ backgroundColor: 'var(--bg-overlay)' }}
          onClick={() => setLightboxImage(null)}
        >
          <div
            className="animate-modal-enter relative flex max-h-[90vh] max-w-[90vw] flex-col gap-2 p-3"
            style={{
              borderRadius: 'var(--radius-lg)',
              backgroundColor: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-default)',
              boxShadow: 'var(--shadow-lg)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-4 px-1">
              <span className="text-[length:var(--font-size-sm)] font-semibold">
                {lightboxImage.caption}
              </span>
              <button
                type="button"
                onClick={() => setLightboxImage(null)}
                className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-md hover:bg-[var(--bg-hover)]"
              >
                <X className="h-4 w-4" strokeWidth={2} />
              </button>
            </div>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.caption}
              className="max-h-[78vh] max-w-[84vw] object-contain"
              style={{ borderRadius: 'var(--radius-sm)' }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
