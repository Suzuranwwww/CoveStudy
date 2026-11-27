/**
 * Phase 3 · T3.2d 实时听课下课一键复盘弹层（LiveSummaryModal）。
 *
 * 专为 380px 贴边伴学条窄屏打磨（零横向滚动条，100% CSS Design Tokens，全量 lucide-react 图标）：
 * 1. 配置态：课程标题、听写句数与时长透明展示、关联学习目标（同步提示已激活 V1.6 专属 Skill）、
 *    五档思考强度切换条、可选勾选附带途中抓过的 0~2 张板书校准图、可选简短补充要点（≤ 1500 字）；
 * 2. 纯文本模型自动兜底：带图收到视觉不支持 400 时，自动剥离 extra_images 静默重试 1 次并温和 Toast 提示；
 * 3. 结果阅读态：结构化 Markdown 渲染（清晰呈现四段学霸讲义、3 道自测题与 [MM:SS] 时间标签）、
 *    Token 与耗时透明标注，底部提供「存入资料笔记 / 转存认知卡 / 复制全文 / 清空本节逐字稿」4 个干净动作。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  AlertCircle,
  BookMarked,
  BookOpenText,
  BookmarkPlus,
  Brain,
  Check,
  Clock,
  Copy,
  Cpu,
  Image as ImageIcon,
  Loader2,
  RotateCcw,
  Settings,
  Sparkles,
  Target,
  Trash2,
  WifiOff,
  X,
} from 'lucide-react';
import { api, ApiError, getFriendlyErrorMessage } from '@/api/client';
import { useApp } from '@/context/AppContext';
import { formatSeconds, parseTimecodeToSeconds } from '@/components/cabin/cabinUtils';
import {
  LIVE_SUMMARY_NOTES_MAX,
  type AiLiveSummarizeOut,
  type GoalOut,
  type GoalSkillOut,
  type LiveAsrStatusOut,
  type ReasoningEffortLevel,
  type ResourceNoteOut,
  type ResourceOut,
} from '@/types/api';

/** 上课途中抓左窗留存的板书校准图（内存仅留最近最多 2 张）。 */
export interface CapturedBoardImage {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
  sizeKb: number;
  capturedAtLabel: string;
  sourceTitle: string;
}

export interface LiveSummaryModalProps {
  open: boolean;
  /** 新手引导纯内存演示态：零请求、零落库、退出自动无痕清除 */
  demoMode?: boolean;
  liveStatus: LiveAsrStatusOut;
  /** 默认课程标题（自动带入已绑定外部窗口精简名或“本节实时听课”） */
  defaultTitle: string;
  goals: GoalOut[];
  defaultGoalId: string;
  defaultEffort: ReasoningEffortLevel;
  selectedResource: ResourceOut | null;
  capturedGallery: CapturedBoardImage[];
  cachedResult: AiLiveSummarizeOut | null;
  onResultChange: (result: AiLiveSummarizeOut | null) => void;
  onRemoveCapturedImage: (imageId: string) => void;
  onSavedToNote: (created: ResourceNoteOut) => void;
  onClearTranscript: () => Promise<boolean>;
  onDataChanged?: () => void;
  onClose: () => void;
}

const EFFORT_OPTIONS: ReadonlyArray<{
  value: ReasoningEffortLevel;
  label: string;
  hint: string;
}> = [
  { value: 'auto', label: '智能', hint: '智能省流：绑定专属 Skill 自动深度思考，否则轻度高效' },
  { value: 'none', label: '关闭', hint: '关闭思考链：响应最快、最省 Token' },
  { value: 'low', label: '轻度', hint: '轻度思考：条理清晰且响应敏捷' },
  { value: 'high', label: '深度', hint: '深度思考：适合系统复盘与考点提炼' },
  { value: 'max', label: '极致', hint: '极致思考：最高推理深度（耗时较长）' },
];

/** 判断是否为后端纯文本模型拒收图片的 400 错误。 */
function isVisionUnsupportedError(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 400) return false;
  const detail = error.detail || '';
  return (
    detail.includes('暂不支持看图') ||
    detail.includes('不支持图片') ||
    detail.includes('附带画面') ||
    detail.includes('纯文本')
  );
}

type MdInlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'time'; label: string };

/** 解析行内粗体、代码与 `[MM:SS]` / `[HH:MM:SS]` 时间标签。 */
function parseLiveMarkdownInline(line: string): MdInlineToken[] {
  const tokens: MdInlineToken[] = [];
  const timePattern = /(?:\[|【)?(\d{1,2}:\d{2}(?::\d{2})?)(?:\]|】)?/g;

  const pushStyledText = (raw: string) => {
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
  while ((match = timePattern.exec(line)) !== null) {
    const start = match.index;
    const full = match[0];
    const prevChar = start > 0 ? line[start - 1] : '';
    const nextChar = start + full.length < line.length ? line[start + full.length] : '';
    if (/[\d:]/.test(prevChar) || /[\d:]/.test(nextChar)) {
      continue;
    }

    if (start > cursor) {
      pushStyledText(line.slice(cursor, start));
    }

    const sec = parseTimecodeToSeconds(match[1]);
    if (sec !== null) {
      tokens.push({ kind: 'time', label: formatSeconds(sec) });
    } else {
      pushStyledText(full);
    }
    cursor = start + full.length;
  }

  if (cursor < line.length) {
    pushStyledText(line.slice(cursor));
  }
  return tokens;
}

/** 紧凑窄屏结构化 Markdown 渲染器（四段学霸讲义 + 3 道自测题 + `[MM:SS]` 标签）。 */
function LiveSummaryMarkdownBody({ markdown }: { markdown: string }) {
  const renderInline = useCallback((text: string): ReactNode => {
    const tokens = parseLiveMarkdownInline(text);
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
          <code key={idx} className="dock-md-code">
            {tok.text}
          </code>
        );
      }
      return (
        <span key={idx} className="dock-md-time-badge">
          <Clock className="h-2.5 w-2.5 shrink-0" strokeWidth={2} />
          <span>{tok.label}</span>
        </span>
      );
    });
  }, []);

  const lines = useMemo(() => markdown.replace(/\r\n/g, '\n').split('\n'), [markdown]);

  return (
    <div
      data-selectable="true"
      className="dock-md-body flex flex-col gap-1.5 text-[length:var(--font-size-xs)] leading-relaxed"
      style={{ color: 'var(--text-primary)', overflowWrap: 'anywhere' }}
    >
      {lines.map((rawLine, idx) => {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return <div key={idx} className="h-1" />;
        }

        if (/^[-*_]{3,}$/.test(trimmed)) {
          return (
            <hr
              key={idx}
              className="my-1 border-0"
              style={{ borderTop: '1px solid var(--border-subtle)' }}
            />
          );
        }

        const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);
        if (headingMatch) {
          return (
            <h4
              key={idx}
              className="dock-md-heading m-0 mt-1.5 text-[12.5px] font-semibold leading-snug"
            >
              {renderInline(headingMatch[1])}
            </h4>
          );
        }

        const quoteMatch = trimmed.match(/^>\s*(.+)$/);
        if (quoteMatch) {
          return (
            <div key={idx} className="dock-md-quote text-[11.5px]">
              <p className="m-0 break-words">{renderInline(quoteMatch[1])}</p>
            </div>
          );
        }

        const bulletMatch = trimmed.match(/^[-*•]\s+(.+)$/);
        if (bulletMatch) {
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-0.5">
              <span
                className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full"
                style={{ backgroundColor: 'var(--accent)' }}
              />
              <p className="m-0 min-w-0 flex-1 break-words">{renderInline(bulletMatch[1])}</p>
            </div>
          );
        }

        const orderedMatch = trimmed.match(/^(\d{1,2})[.、]\s+(.+)$/);
        if (orderedMatch) {
          return (
            <div key={idx} className="flex items-start gap-1.5 pl-0.5">
              <span
                className="shrink-0 font-mono text-[11px] font-semibold"
                style={{ color: 'var(--accent)', marginTop: '1px' }}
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

/** 安全复制纯文本（优先 Clipboard API，降级 textarea 选区复制）。 */
async function copyTextSafely(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 降级方案兜底
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function LiveSummaryModal({
  open,
  demoMode = false,
  liveStatus,
  defaultTitle,
  goals,
  defaultGoalId,
  defaultEffort,
  selectedResource,
  capturedGallery,
  cachedResult,
  onResultChange,
  onRemoveCapturedImage,
  onSavedToNote,
  onClearTranscript,
  onDataChanged,
  onClose,
}: LiveSummaryModalProps) {
  const { llmHealth, openSettings, refreshLlmHealth, showToast } = useApp();

  // 视图阶段：config 配置态 / result 结果阅读态
  const [viewMode, setViewMode] = useState<'config' | 'result'>('config');

  // 配置表单状态
  const [title, setTitle] = useState<string>('');
  const [goalId, setGoalId] = useState<string>('');
  const [activeSkills, setActiveSkills] = useState<GoalSkillOut[]>([]);
  const [thinkingEffort, setThinkingEffort] = useState<ReasoningEffortLevel>('auto');
  const [selectedImageIds, setSelectedImageIds] = useState<string[]>([]);
  const [extraNotes, setExtraNotes] = useState<string>('');

  // 生成与结果操作状态
  const [generating, setGenerating] = useState<boolean>(false);
  const [generatingHint, setGeneratingHint] = useState<string>('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [savingNote, setSavingNote] = useState<boolean>(false);
  const [savedNote, setSavedNote] = useState<boolean>(false);
  const [promotingCard, setPromotingCard] = useState<boolean>(false);
  const [promotedCard, setPromotedCard] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [clearing, setClearing] = useState<boolean>(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [demoNotice, setDemoNotice] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const skillSeqRef = useRef<number>(0);
  const demoNoticeTimerRef = useRef<number | null>(null);

  const triggerDemoNotice = useCallback(
    (message: string) => {
      showToast(message, 'info');
      setDemoNotice(message);
      if (demoNoticeTimerRef.current !== null) {
        window.clearTimeout(demoNoticeTimerRef.current);
      }
      demoNoticeTimerRef.current = window.setTimeout(() => {
        setDemoNotice(null);
        demoNoticeTimerRef.current = null;
      }, 3200);
    },
    [showToast],
  );

  // 打开弹层或切换演示态时初始化配置与视图
  useEffect(() => {
    if (!open) {
      setDemoNotice(null);
      return;
    }
    setErrorMessage(null);
    setDemoNotice(null);
    setSavedNote(false);
    setPromotedCard(false);
    setCopied(false);
    setPreviewUrl(null);
    if (demoMode || cachedResult) {
      setTitle(demoMode ? defaultTitle || '本节实时听课（演示）' : defaultTitle || '本节实时听课');
      setViewMode('result');
    } else {
      setTitle(defaultTitle || '本节实时听课');
      setExtraNotes('');
      setViewMode('config');
    }
    setGoalId(defaultGoalId);
    setThinkingEffort(defaultEffort);
    setSelectedImageIds(capturedGallery.slice(0, 2).map((item) => item.id));
  }, [open, demoMode]);

  // 途中抓图列表被删除时同步收敛已选列表
  useEffect(() => {
    const validSet = new Set(capturedGallery.map((item) => item.id));
    setSelectedImageIds((prev) => prev.filter((id) => validSet.has(id)).slice(0, 2));
  }, [capturedGallery]);

  // 关联目标变更时探测激活的 V1.6 专属 Skill（演示态严格零请求）
  useEffect(() => {
    if (!open || demoMode) {
      setActiveSkills([]);
      return;
    }
    const seq = ++skillSeqRef.current;
    const gid = goalId ? Number(goalId) : null;
    if (!gid) {
      setActiveSkills([]);
      return;
    }
    void api
      .getGoalSkills(gid)
      .then((list) => {
        if (seq === skillSeqRef.current) {
          setActiveSkills(list.filter((item) => item.enabled));
        }
      })
      .catch(() => {
        if (seq === skillSeqRef.current) {
          setActiveSkills([]);
        }
      });
  }, [open, demoMode, goalId]);

  // ESC 关闭（演示态交由聚光灯引导统一接管 Esc；生成中不误关闭，须点击取消生成）
  useEffect(() => {
    if (!open || demoMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !generating) {
        if (previewUrl) {
          setPreviewUrl(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, demoMode, generating, previewUrl, onClose]);

  // 卸载时中止未完成请求并清理演示提示计时器
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (demoNoticeTimerRef.current !== null) {
        window.clearTimeout(demoNoticeTimerRef.current);
      }
    };
  }, []);

  const toggleImageSelected = useCallback((id: string) => {
    setSelectedImageIds((prev) => {
      if (prev.includes(id)) {
        return prev.filter((item) => item !== id);
      }
      return [...prev, id].slice(-2);
    });
  }, []);

  const handleGenerate = useCallback(async () => {
    if (demoMode) {
      triggerDemoNotice('当前为教程演示样本，不会发起请求或消耗 Token');
      return;
    }
    if (generating) return;
    if (llmHealth?.status === 'off') {
      showToast('当前未配置大模型，请先点击「去配置」设置 API', 'warning');
      return;
    }
    if (liveStatus.segment_count <= 0) {
      setErrorMessage('还没有听写到课程内容，请先开启「实时听课」记录一段时间后再复盘。');
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const cleanTitle = title.trim() || defaultTitle || '本节实时听课';
    const parsedGoalId = goalId ? Number(goalId) : null;
    const chosenImages = capturedGallery
      .filter((img) => selectedImageIds.includes(img.id))
      .slice(0, 2)
      .map((img) => img.dataUrl);
    const cleanNotes = extraNotes.trim().slice(0, LIVE_SUMMARY_NOTES_MAX);

    setGenerating(true);
    setErrorMessage(null);
    setGeneratingHint(
      chosenImages.length > 0
        ? `正在融合 ${liveStatus.segment_count} 句听写逐字稿与 ${chosenImages.length} 张板书校准图…`
        : `正在基于 ${liveStatus.segment_count} 句听写逐字稿生成四段学霸复盘讲义…`,
    );

    const payload = {
      title: cleanTitle,
      goal_id: parsedGoalId,
      extra_images: chosenImages,
      extra_notes: cleanNotes,
      thinking_effort: thinkingEffort,
    };

    try {
      let res: AiLiveSummarizeOut;
      let fellBackToTextOnly = false;
      try {
        res = await api.aiLiveSummarize(payload, controller.signal);
      } catch (err) {
        if (chosenImages.length > 0 && isVisionUnsupportedError(err)) {
          fellBackToTextOnly = true;
          setGeneratingHint('当前模型为纯文本模式，正在自动剥离抓图以完整逐字稿重试…');
          res = await api.aiLiveSummarize(
            { ...payload, extra_images: [] },
            controller.signal,
          );
        } else {
          throw err;
        }
      }

      onResultChange(res);
      setSavedNote(false);
      setPromotedCard(false);
      setCopied(false);
      setViewMode('result');

      if (fellBackToTextOnly) {
        showToast(
          `当前模型不支持看图，已自动改用完整逐字稿生成复盘讲义（${res.total_tokens} Token）`,
          'info',
        );
      } else {
        showToast(`学霸复盘讲义已生成（共 ${res.total_tokens} Token）`, 'success');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        showToast('已取消生成复盘讲义', 'info');
      } else {
        setErrorMessage(getFriendlyErrorMessage(err, '生成实时听课复盘讲义失败，请稍后重试'));
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setGenerating(false);
      setGeneratingHint('');
      void refreshLlmHealth();
    }
  }, [
    capturedGallery,
    defaultTitle,
    demoMode,
    extraNotes,
    generating,
    goalId,
    liveStatus.segment_count,
    llmHealth?.status,
    onResultChange,
    refreshLlmHealth,
    selectedImageIds,
    showToast,
    thinkingEffort,
    title,
    triggerDemoNotice,
  ]);

  const handleSaveToNote = useCallback(async () => {
    if (demoMode) {
      triggerDemoNotice('演示样本不会写入真实资料笔记，正式听课后即可一键存入');
      return;
    }
    if (!cachedResult || savingNote || savedNote) return;
    if (!selectedResource) {
      showToast('请先在「速记」页签选择一份学习舱资料，或展开大窗添加资料', 'warning');
      return;
    }
    setSavingNote(true);
    try {
      const cleanTitle = title.trim() || defaultTitle || '本节实时听课';
      const contentText = `【实时听课复盘 · ${cleanTitle}】\n${cachedResult.summary_markdown}`.slice(
        0,
        2900,
      );
      const created = await api.createResourceNote(selectedResource.id, {
        content: contentText,
        anchor_type: selectedResource.resource_type === 'web' ? 'web' : 'general',
        anchor_value: 0,
        anchor_label: '实时听课复盘',
        quote_text:
          `${cachedResult.segment_count}句 · ${formatSeconds(cachedResult.elapsed_sec)} · ${cachedResult.total_tokens} Token`.slice(
            0,
            950,
          ),
      });
      onSavedToNote(created);
      setSavedNote(true);
      showToast(`已存入「${selectedResource.title}」资料笔记`, 'success');
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '存入资料笔记失败，请稍后重试'), 'error');
    } finally {
      setSavingNote(false);
    }
  }, [
    cachedResult,
    defaultTitle,
    demoMode,
    onSavedToNote,
    savedNote,
    savingNote,
    selectedResource,
    showToast,
    title,
    triggerDemoNotice,
  ]);

  const handlePromoteToCard = useCallback(async () => {
    if (demoMode) {
      triggerDemoNotice('演示样本不会写入真实认知卡，正式听课后即可一键转存');
      return;
    }
    if (!cachedResult || promotingCard || promotedCard) return;
    setPromotingCard(true);
    try {
      const cleanTitle = title.trim() || defaultTitle || '本节实时听课';
      const header = `【实时听课复盘 · ${cleanTitle}（${formatSeconds(cachedResult.elapsed_sec)}）】`;
      const parsedGoalId = goalId
        ? Number(goalId)
        : selectedResource?.goal_id != null
          ? selectedResource.goal_id
          : null;
      await api.createReflection({
        goal_id: parsedGoalId,
        user_note: `${header} 听写 ${cachedResult.segment_count} 句并完成学霸讲义复盘。`.slice(
          0,
          1950,
        ),
        knowledge_card: `${header}\n${cachedResult.summary_markdown}`.slice(0, 1950),
        mastery_level: 2,
      });
      setPromotedCard(true);
      onDataChanged?.();
      showToast('已转存为今日学习认知卡，可在首页日历时光机回看', 'success');
    } catch (err) {
      showToast(getFriendlyErrorMessage(err, '转存认知卡失败，请稍后重试'), 'error');
    } finally {
      setPromotingCard(false);
    }
  }, [
    cachedResult,
    defaultTitle,
    demoMode,
    goalId,
    onDataChanged,
    promotedCard,
    promotingCard,
    selectedResource?.goal_id,
    showToast,
    title,
    triggerDemoNotice,
  ]);

  const handleCopyFull = useCallback(async () => {
    if (!cachedResult) return;
    const ok = await copyTextSafely(cachedResult.summary_markdown);
    if (ok) {
      setCopied(true);
      showToast('已复制复盘讲义 Markdown 全文', 'success');
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      showToast('无法自动访问剪贴板，请手动选中讲义内容复制', 'info');
    }
  }, [cachedResult, showToast]);

  const handleClearCurrentTranscript = useCallback(async () => {
    if (demoMode) {
      triggerDemoNotice('演示样本退出引导后自动清除，不会改动真实逐字稿');
      return;
    }
    if (clearing || liveStatus.recording) return;
    setClearing(true);
    try {
      const ok = await onClearTranscript();
      if (ok) {
        setTitle('');
        setExtraNotes('');
        onClose();
      }
    } finally {
      setClearing(false);
    }
  }, [clearing, demoMode, liveStatus.recording, onClearTranscript, onClose, triggerDemoNotice]);

  if (!open) return null;

  const isLlmOff = llmHealth?.status === 'off';
  const showResult = viewMode === 'result' && cachedResult !== null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="实时听课收工复盘"
      className={`fixed inset-0 z-50 flex justify-center p-2.5 ${
        demoMode ? 'items-center max-[440px]:items-start max-[440px]:pt-2.5' : 'items-center'
      }`}
      style={{ backgroundColor: demoMode ? 'transparent' : 'var(--bg-overlay)' }}
      onClick={() => {
        if (!generating && !demoMode) onClose();
      }}
    >
      <div
        data-tour="dock-live-summary-modal"
        className={`dock-live-modal animate-modal-enter flex w-full max-w-[440px] flex-col overflow-hidden ${
          demoMode
            ? 'max-h-[82vh] max-[440px]:max-h-[calc(100vh-248px)] max-[440px]:min-h-[240px]'
            : 'max-h-[92vh]'
        }`}
        style={{
          borderRadius: 'var(--radius-md)',
          backgroundColor: 'var(--bg-surface-elevated)',
          border: '1px solid var(--border-default)',
          boxShadow: 'var(--shadow-lg)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* ==================== 弹层头部 ==================== */}
        <div
          className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2.5"
          style={{ borderBottom: '1px solid var(--border-subtle)' }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-7 w-7 shrink-0 items-center justify-center"
              style={{
                borderRadius: 'var(--radius-xs)',
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
              }}
            >
              <BookOpenText className="h-3.5 w-3.5" strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[13px] font-semibold leading-tight">
                {showResult ? '学霸复盘讲义' : '收工复盘 · 实时听课总结'}
              </h2>
              <p
                className="m-0 truncate font-mono text-[10.5px]"
                style={{ color: 'var(--text-muted)' }}
              >
                {showResult && cachedResult
                  ? `${cachedResult.segment_count} 句 · ${formatSeconds(cachedResult.elapsed_sec)} · ${cachedResult.total_tokens} Token`
                  : `已听写 ${liveStatus.segment_count} 句 · ${formatSeconds(liveStatus.elapsed_sec)}`}
              </p>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {showResult && (
              <button
                type="button"
                onClick={() => {
                  if (demoMode) {
                    triggerDemoNotice('当前为教程演示样本，不会消耗 Token 重新生成');
                    return;
                  }
                  setErrorMessage(null);
                  setViewMode('config');
                }}
                title="调整参数重新生成复盘讲义"
                className="dock-link-btn px-2 text-[10.5px]"
              >
                <RotateCcw className="h-3 w-3 shrink-0" strokeWidth={2} />
                <span>重算</span>
              </button>
            )}
            {!generating && (
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭复盘弹层"
                className="dock-icon-btn"
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            )}
          </div>
        </div>

        {/* 纯内存演示态顶部温和标识条 */}
        {demoMode && (
          <div
            className="flex shrink-0 items-center gap-1.5 px-3.5 py-1.5 text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--accent-soft)',
              borderBottom: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
            <span className="truncate">教程演示样本 · 不扣 Token · 退出自动清除</span>
          </div>
        )}

        {/* ==================== A. 配置态 ==================== */}
        {!showResult ? (
          <>
            <div className="dock-scroll-area flex flex-col gap-3 p-3.5">
              {isLlmOff && (
                <div
                  className="flex items-center justify-between gap-2 px-2.5 py-2 text-[11px]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-off-soft)',
                    border: '1px solid var(--status-off-border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <WifiOff
                      className="h-3.5 w-3.5 shrink-0"
                      style={{ color: 'var(--status-off)' }}
                      strokeWidth={2}
                    />
                    <span className="truncate">未配置大模型，配置后即可生成讲义</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => openSettings('llm')}
                    className="dock-pill-btn dock-pill-btn--primary px-2 py-0.5 text-[10.5px]"
                  >
                    <Settings className="h-3 w-3" strokeWidth={2} />
                    <span>去配置</span>
                  </button>
                </div>
              )}

              {/* 听写概览透明卡片 */}
              <div
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2.5 py-2 text-[11px]"
                style={{
                  borderRadius: 'var(--radius-sm)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <span className="inline-flex items-center gap-1 font-mono font-semibold">
                  <Clock className="h-3 w-3" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                  <span>时长 {formatSeconds(liveStatus.elapsed_sec)}</span>
                </span>
                <span className="font-mono">
                  {liveStatus.segment_count} 句 · 约 {liveStatus.transcript_chars} 字
                </span>
              </div>

              {/* 课程标题 */}
              <div className="flex flex-col gap-1">
                <label
                  htmlFor="live-summary-title"
                  className="text-[11px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  课程标题
                </label>
                <input
                  id="live-summary-title"
                  type="text"
                  maxLength={120}
                  disabled={generating}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如：资料分析直播课 · 增长率速算"
                  className="dock-control px-2.5 py-1.5 text-[length:var(--font-size-xs)]"
                />
              </div>

              {/* 关联学习目标 + V1.6 专属 Skill */}
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="live-summary-goal"
                  className="inline-flex items-center gap-1 text-[11px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Target className="h-3 w-3" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                  <span>关联学习目标（自动注入 V1.6 专属 Skill）</span>
                </label>
                <select
                  id="live-summary-goal"
                  disabled={generating}
                  value={goalId}
                  onChange={(e) => setGoalId(e.target.value)}
                  className="dock-control px-2 py-1.5 text-[length:var(--font-size-xs)]"
                >
                  <option value="">不绑定特定目标（通用学霸复盘模板）</option>
                  {goals.map((g) => (
                    <option key={g.id} value={String(g.id)}>
                      {g.title}
                    </option>
                  ))}
                </select>
                {activeSkills.length > 0 && (
                  <div
                    className="flex items-center gap-1.5 px-2 py-1 text-[10.5px]"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }}
                  >
                    <Sparkles className="h-3 w-3 shrink-0" strokeWidth={2} />
                    <span className="truncate font-medium">
                      已激活 Skill：{activeSkills.map((item) => item.skill.name).join('、')}
                    </span>
                  </div>
                )}
              </div>

              {/* 五档思考强度 */}
              <div className="flex flex-col gap-1">
                <div
                  className="flex items-center justify-between text-[11px]"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <span className="inline-flex items-center gap-1 font-semibold">
                    <Brain className="h-3 w-3" style={{ color: 'var(--accent)' }} strokeWidth={2} />
                    <span>思考强度</span>
                  </span>
                  <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    1 次请求完成复盘
                  </span>
                </div>
                <div role="radiogroup" aria-label="复盘思考强度" className="dock-effort-grid">
                  {EFFORT_OPTIONS.map((opt) => {
                    const active = thinkingEffort === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={generating}
                        title={opt.hint}
                        onClick={() => setThinkingEffort(opt.value)}
                        className={`dock-effort-btn ${active ? 'dock-effort-btn--active' : ''}`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 可选附带途中抓左窗板书图（0~2 张） */}
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span
                    className="inline-flex items-center gap-1 font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <ImageIcon
                      className="h-3 w-3"
                      style={{ color: 'var(--accent)' }}
                      strokeWidth={2}
                    />
                    <span>附带板书校准图（{selectedImageIds.length}/{capturedGallery.length}）</span>
                  </span>
                  <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    纯文本模型将自动降级
                  </span>
                </div>

                {capturedGallery.length === 0 ? (
                  <p
                    className="m-0 px-2.5 py-2 text-[10.5px] leading-relaxed"
                    style={{
                      borderRadius: 'var(--radius-xs)',
                      backgroundColor: 'var(--bg-surface-subtle)',
                      border: '1px dashed var(--border-default)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    本节未抓取左窗画面，将直接基于完整离线语音逐字稿生成学霸讲义。
                  </p>
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    {capturedGallery.slice(0, 2).map((img) => {
                      const checked = selectedImageIds.includes(img.id);
                      return (
                        <div
                          key={img.id}
                          className="flex flex-col gap-1 p-1.5"
                          style={{
                            borderRadius: 'var(--radius-sm)',
                            backgroundColor: checked
                              ? 'var(--accent-soft)'
                              : 'var(--bg-surface-subtle)',
                            border: `1px solid ${
                              checked ? 'var(--accent-border)' : 'var(--border-subtle)'
                            }`,
                          }}
                        >
                          <div className="relative h-16 w-full overflow-hidden rounded">
                            <button
                              type="button"
                              onClick={() => setPreviewUrl(img.dataUrl)}
                              className="block h-full w-full cursor-zoom-in p-0"
                              title="点击放大查看板书图"
                            >
                              <img
                                src={img.dataUrl}
                                alt={`板书抓图 ${img.capturedAtLabel}`}
                                className="h-full w-full object-cover"
                              />
                            </button>
                            <button
                              type="button"
                              disabled={generating}
                              onClick={() => onRemoveCapturedImage(img.id)}
                              aria-label="移除该张板书图"
                              title="从本节校准图库移除"
                              className="absolute right-1 top-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full"
                              style={{
                                backgroundColor: 'var(--bg-overlay)',
                                color: 'var(--text-on-accent)',
                              }}
                            >
                              <X className="h-3 w-3" strokeWidth={2.2} />
                            </button>
                          </div>

                          <label className="flex cursor-pointer items-center justify-between gap-1 text-[10.5px]">
                            <span className="inline-flex min-w-0 items-center gap-1">
                              <input
                                type="checkbox"
                                disabled={generating}
                                checked={checked}
                                onChange={() => toggleImageSelected(img.id)}
                                className="h-3 w-3 shrink-0 accent-[var(--accent)]"
                              />
                              <span
                                className="truncate font-mono"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                {img.capturedAtLabel}
                              </span>
                            </span>
                            <span
                              className="shrink-0 font-mono text-[10px]"
                              style={{ color: 'var(--text-muted)' }}
                            >
                              {img.sizeKb}KB
                            </span>
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 可选补充要点（≤ 1500 字） */}
              <div className="flex flex-col gap-1">
                <div className="flex items-center justify-between text-[11px]">
                  <label
                    htmlFor="live-summary-notes"
                    className="font-semibold"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    补充要点（可选）
                  </label>
                  <span className="font-mono text-[10px]" style={{ color: 'var(--text-muted)' }}>
                    {extraNotes.length}/{LIVE_SUMMARY_NOTES_MAX}
                  </span>
                </div>
                <textarea
                  id="live-summary-notes"
                  rows={2}
                  maxLength={LIVE_SUMMARY_NOTES_MAX}
                  disabled={generating}
                  value={extraNotes}
                  onChange={(e) => setExtraNotes(e.target.value)}
                  placeholder="补充重点公式、易错提醒或希望 AI 重点拆解的环节…"
                  className="dock-control dock-input-area resize-none px-2.5 py-1.5 text-[length:var(--font-size-xs)] leading-relaxed"
                />
              </div>

              {/* 生成中进度提示 */}
              {generating && (
                <div
                  className="dock-reveal flex items-center gap-2 px-2.5 py-2 text-[11px]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" strokeWidth={2} />
                  <span className="min-w-0 flex-1 break-words leading-snug">
                    {generatingHint || '正在生成学霸复盘讲义…'}
                  </span>
                </div>
              )}

              {/* 错误提示 */}
              {errorMessage && (
                <div
                  role="alert"
                  className="dock-reveal flex items-start gap-1.5 px-2.5 py-2 text-[11px]"
                  style={{
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--status-bad-soft)',
                    border: '1px solid var(--status-bad-border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <AlertCircle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    style={{ color: 'var(--status-bad)' }}
                    strokeWidth={2}
                  />
                  <span className="min-w-0 flex-1 break-words leading-relaxed">{errorMessage}</span>
                </div>
              )}
            </div>

            {/* 配置态底部操作栏 */}
            <div
              className="flex shrink-0 items-center justify-end gap-2 px-3.5 py-2.5"
              style={{
                borderTop: '1px solid var(--border-subtle)',
                backgroundColor: 'var(--bg-surface-subtle)',
              }}
            >
              {generating ? (
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="dock-pill-btn dock-link-btn--danger-soft px-3 py-1"
                >
                  <X className="h-3 w-3" strokeWidth={2} />
                  <span>取消生成</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    className="dock-pill-btn px-3 py-1"
                  >
                    <span>稍后</span>
                  </button>
                  <button
                    type="button"
                    disabled={isLlmOff || liveStatus.segment_count <= 0}
                    onClick={() => void handleGenerate()}
                    className="dock-pill-btn dock-pill-btn--primary px-3 py-1"
                  >
                    <Sparkles className="h-3 w-3" strokeWidth={2} />
                    <span>生成学霸复盘讲义</span>
                  </button>
                </>
              )}
            </div>
          </>
        ) : (
          /* ==================== B. 结果阅读态 ==================== */
          cachedResult && (
            <>
              {/* 透明元信息条 */}
              <div
                className="flex shrink-0 flex-col gap-1 px-3.5 py-2 text-[10.5px]"
                style={{
                  borderBottom: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                  color: 'var(--text-muted)',
                }}
              >
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono">
                  <span className="inline-flex items-center gap-1">
                    <Cpu className="h-3 w-3" strokeWidth={2} />
                    <span>{cachedResult.total_tokens} Token</span>
                  </span>
                  <span>
                    {cachedResult.latency_ms >= 1000
                      ? `${(cachedResult.latency_ms / 1000).toFixed(1)}s`
                      : `${cachedResult.latency_ms}ms`}
                  </span>
                  <span>
                    {cachedResult.segment_count} 句 · {formatSeconds(cachedResult.elapsed_sec)}
                  </span>
                </div>
                {cachedResult.context_used && (
                  <div
                    className="truncate"
                    title={cachedResult.context_used}
                    style={{ color: 'var(--text-secondary)' }}
                  >
                    {cachedResult.context_used}
                  </div>
                )}
              </div>

              {/* 讲义正文滚动区 */}
              <div className="dock-scroll-area px-3.5 py-3">
                <LiveSummaryMarkdownBody markdown={cachedResult.summary_markdown} />
              </div>

              {/* 演示态拦截操作友好轻提示（在聚光灯挖空内清晰可读） */}
              {demoMode && demoNotice && (
                <div
                  role="status"
                  className="dock-reveal shrink-0 px-3.5 py-1.5 text-[11px] font-medium"
                  style={{
                    borderTop: '1px solid var(--status-idle-border)',
                    backgroundColor: 'var(--status-idle-soft)',
                    color: 'var(--status-idle)',
                  }}
                >
                  {demoNotice}
                </div>
              )}

              {/* 底部 4 个干净动作（2×2 均衡网格，380px 零横向滚动） */}
              <div
                className="grid shrink-0 grid-cols-2 gap-1.5 px-3 py-2.5"
                style={{
                  borderTop: '1px solid var(--border-subtle)',
                  backgroundColor: 'var(--bg-surface-subtle)',
                }}
              >
                <button
                  type="button"
                  disabled={savingNote || savedNote}
                  onClick={() => void handleSaveToNote()}
                  className={`dock-pill-btn w-full py-1.5 ${
                    savedNote ? 'dock-pill-btn--success' : 'dock-pill-btn--accent-soft'
                  }`}
                  title={
                    selectedResource
                      ? `写入「${selectedResource.title}」的资料笔记`
                      : '请先在速记页签选择一份学习资料'
                  }
                >
                  {savedNote ? (
                    <Check className="h-3 w-3 shrink-0" strokeWidth={2} />
                  ) : (
                    <BookmarkPlus className="h-3 w-3 shrink-0" strokeWidth={2} />
                  )}
                  <span className="truncate">
                    {savingNote ? '保存中…' : savedNote ? '已存资料笔记' : '存入资料笔记'}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={promotingCard || promotedCard}
                  onClick={() => void handlePromoteToCard()}
                  className={`dock-pill-btn w-full py-1.5 ${
                    promotedCard ? 'dock-pill-btn--success' : ''
                  }`}
                >
                  {promotedCard ? (
                    <Check className="h-3 w-3 shrink-0" strokeWidth={2} />
                  ) : (
                    <BookMarked className="h-3 w-3 shrink-0" strokeWidth={2} />
                  )}
                  <span className="truncate">
                    {promotingCard ? '转存中…' : promotedCard ? '已存认知卡' : '转存认知卡'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => void handleCopyFull()}
                  className="dock-pill-btn w-full py-1.5"
                >
                  {copied ? (
                    <Check className="h-3 w-3 shrink-0" strokeWidth={2} />
                  ) : (
                    <Copy className="h-3 w-3 shrink-0" strokeWidth={2} />
                  )}
                  <span className="truncate">{copied ? '已复制全文' : '复制全文'}</span>
                </button>

                <button
                  type="button"
                  disabled={clearing || liveStatus.recording}
                  onClick={() => void handleClearCurrentTranscript()}
                  title={
                    liveStatus.recording
                      ? '实时听课录制中无法清空，请先停止录制'
                      : '清空本节听写逐字稿与临时抓图，干净开启下一节课'
                  }
                  className="dock-pill-btn w-full py-1.5"
                >
                  <Trash2 className="h-3 w-3 shrink-0" strokeWidth={2} />
                  <span className="truncate">
                    {clearing ? '清空中…' : '清空本节逐字稿'}
                  </span>
                </button>
              </div>
            </>
          )
        )}
      </div>

      {/* 板书校准图放大预览 */}
      {previewUrl && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3"
          style={{ backgroundColor: 'var(--bg-overlay)' }}
          onClick={() => setPreviewUrl(null)}
        >
          <div
            className="animate-modal-enter flex max-h-[85vh] max-w-full flex-col gap-1.5 p-2"
            style={{
              borderRadius: 'var(--radius-md)',
              backgroundColor: 'var(--bg-surface-elevated)',
              border: '1px solid var(--border-default)',
              boxShadow: 'var(--shadow-lg)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold">板书校准图预览</span>
              <button
                type="button"
                onClick={() => setPreviewUrl(null)}
                aria-label="关闭大图预览"
                className="dock-icon-btn"
              >
                <X className="h-3.5 w-3.5" strokeWidth={2} />
              </button>
            </div>
            <img
              src={previewUrl}
              alt="板书校准图"
              className="max-h-[72vh] max-w-full object-contain"
              style={{ borderRadius: 'var(--radius-xs)' }}
            />
          </div>
        </div>
      )}
    </div>
  );
}
